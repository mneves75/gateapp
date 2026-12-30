import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createLocalAccessIssuer, type LocalAccessIssuer } from "../packages/gate/src/testing.js";

const ROOT = resolve(import.meta.dirname, "..");
const WRANGLER = join(ROOT, "node_modules", ".bin", "wrangler");
const GATE_DIST = join(ROOT, "packages", "gate", "dist", "index.js");

async function waitForServer(url: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1_500) });
      if (res.status > 0) return;
    } catch {
      // Wait for workerd boot.
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for workerd at ${url}`);
}

async function startWranglerFixture(options: {
  teamUrl: string;
  aud: string;
  port: number;
}): Promise<{ proc: ChildProcess; dir: string; baseUrl: string }> {
  const dir = mkdtempSync(join(tmpdir(), "appsgate-workerd-"));
  mkdirSync(join(dir, "public"), { recursive: true });
  writeFileSync(join(dir, "public", "index.html"), "<!doctype html><h1>Secret App</h1>\n", "utf8");
  writeFileSync(join(dir, "public", "app.js"), "console.log('protected-asset');\n", "utf8");
  writeFileSync(
    join(dir, "worker.ts"),
    `import { createStaticGateHandler } from ${JSON.stringify(GATE_DIST)};
export default createStaticGateHandler({
  allowlist: {
    allowlistDomains: ["acme.example.com"],
  },
  allowedServiceCommonNames: ["ci-bot.acme.example.com"],
});
`,
    "utf8",
  );
  writeFileSync(
    join(dir, "wrangler.jsonc"),
    JSON.stringify(
      {
        name: "appsgate-workerd-test",
        main: "worker.ts",
        compatibility_date: "2026-12-01",
        preview_urls: false,
        assets: {
          directory: "./public",
          binding: "ASSETS",
          run_worker_first: true,
        },
        vars: {
          ACCESS_TEAM_URL: options.teamUrl,
          ACCESS_AUD: options.aud,
        },
      },
      null,
      2,
    ),
    "utf8",
  );

  const proc = spawn(WRANGLER, ["dev", "--ip", "127.0.0.1", "--port", String(options.port), "--local"], {
    cwd: dir,
    env: {
      ...process.env,
      WRANGLER_SEND_METRICS: "false",
      NO_COLOR: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const baseUrl = `http://127.0.0.1:${options.port}`;
  await waitForServer(`${baseUrl}/`);
  return { proc, dir, baseUrl };
}

async function stopFixture(fixture?: { proc: ChildProcess; dir: string }): Promise<void> {
  if (!fixture) return;
  fixture.proc.kill("SIGTERM");
  await new Promise<void>((r) => {
    const timer = setTimeout(() => {
      fixture.proc.kill("SIGKILL");
      r();
    }, 3_000);
    fixture.proc.once("exit", () => {
      clearTimeout(timer);
      r();
    });
  });
  rmSync(fixture.dir, { recursive: true, force: true });
}

describe("real workerd static-gate integration", () => {
  let issuer: LocalAccessIssuer;
  let validFixture: { proc: ChildProcess; dir: string; baseUrl: string };
  let badCfgFixture: { proc: ChildProcess; dir: string; baseUrl: string };

  beforeAll(async () => {
    issuer = await createLocalAccessIssuer();
    validFixture = await startWranglerFixture({
      teamUrl: issuer.teamUrl,
      aud: issuer.defaultAud,
      port: 18781,
    });
    badCfgFixture = await startWranglerFixture({
      teamUrl: "http://evil.example.com",
      aud: "",
      port: 18782,
    });
  }, 45_000);

  afterAll(async () => {
    await Promise.all([stopFixture(validFixture), stopFixture(badCfgFixture)]);
    await issuer.close();
  });

  it("returns 401 on missing JWT for both / and /app.js", async () => {
    const rootRes = await fetch(`${validFixture.baseUrl}/`);
    const assetRes = await fetch(`${validFixture.baseUrl}/app.js`);
    expect(rootRes.status).toBe(401);
    expect(assetRes.status).toBe(401);
  });

  it("rejects wrong AUD, alg: none, expired, and Kelvin-sign emails", async () => {
    const badTokens = [
      await issuer.signWrongAudienceJwt("admin@acme.example.com"),
      issuer.signNoneAlgJwt("admin@acme.example.com"),
      await issuer.signExpiredJwt("admin@acme.example.com"),
      await issuer.signUnicodeEmailJwt("\u212Aelvin", "acme.example.com"),
    ];
    for (const token of badTokens) {
      const res = await fetch(`${validFixture.baseUrl}/`, {
        headers: { "cf-access-jwt-assertion": token },
      });
      expect([401, 403]).toContain(res.status);
    }
  });

  it("allows valid human JWT with defensive security headers and rejects non-allowlisted human with 403", async () => {
    const okToken = await issuer.signHumanJwt({ email: "operator@acme.example.com" });
    const okRes = await fetch(`${validFixture.baseUrl}/`, {
      headers: { "cf-access-jwt-assertion": okToken },
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.text()).toContain("Secret App");
    expect(okRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(okRes.headers.get("X-Frame-Options")).toBe("DENY");
    expect(okRes.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(okRes.headers.get("Cross-Origin-Opener-Policy")).toBe("same-origin");
    expect(okRes.headers.get("Cache-Control")).toBe("private, no-store");
    expect(okRes.headers.get("Content-Security-Policy")).toContain("default-src 'self'");

    const deniedToken = await issuer.signHumanJwt({ email: "outsider@other.example.org" });
    const deniedRes = await fetch(`${validFixture.baseUrl}/`, {
      headers: { "cf-access-jwt-assertion": deniedToken },
    });
    expect(deniedRes.status).toBe(403);
  });

  it("allows valid service token with allowlisted CN and returns 403 for invalid CN", async () => {
    const allowedSvc = await issuer.signServiceJwt({ commonName: "ci-bot.acme.example.com" });
    const okRes = await fetch(`${validFixture.baseUrl}/app.js`, {
      headers: { "cf-access-jwt-assertion": allowedSvc },
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.text()).toContain("protected-asset");

    const badSvc = await issuer.signServiceJwt({ commonName: "rogue.acme.example.com" });
    const deniedRes = await fetch(`${validFixture.baseUrl}/app.js`, {
      headers: { "cf-access-jwt-assertion": badSvc },
    });
    expect(deniedRes.status).toBe(403);
  });

  it("fails closed with 500 when Access config is invalid or missing", async () => {
    const token = await issuer.signHumanJwt({ email: "operator@acme.example.com" });
    const res = await fetch(`${badCfgFixture.baseUrl}/`, {
      headers: { "cf-access-jwt-assertion": token },
    });
    expect(res.status).toBe(500);
  });
});
