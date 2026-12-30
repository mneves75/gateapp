import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  assertKnownFlags,
  buildHub,
  getBoolFlag,
  HUB_CSP,
  parseArgs,
  type ScaffoldOptions,
  scaffoldApp,
} from "../packages/cli/src/index.js";
import { makeFleet } from "./helpers/fleet.js";

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "gateapp-cli-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("argument parsing", () => {
  it("never lets a boolean flag swallow the manifest or accept a stray value", () => {
    const args = parseArgs(["--dry-run", "fleet.json", "--app", "portal"]);
    expect(args.positionals).toEqual(["fleet.json"]);
    expect(getBoolFlag(args, "dry-run")).toBe(true);
    expect(getBoolFlag(parseArgs(["--dry-run=false"]), "dry-run")).toBe(false);
    expect(() => getBoolFlag(parseArgs(["--dry-run=yes"]), "dry-run")).toThrow(/does not take the value/);
  });

  it("rejects unknown flags", () => {
    expect(() => assertKnownFlags(parseArgs(["--dryrun"]), ["dry-run"])).toThrow(/--dryrun/);
    expect(() => assertKnownFlags(parseArgs(["--dry-run", "--output", "json"]), ["dry-run"])).not.toThrow();
  });
});

describe("new scaffolding & hub build", () => {
  const scaffold = (options: Partial<ScaffoldOptions>) => {
    const outDir = tempDir();
    const result = scaffoldApp({
      kind: "gated-static",
      id: "docs-app",
      name: "Docs",
      hostname: "docs.acme.example.com",
      outDir,
      ...options,
    });
    return { result, read: (path: string) => readFileSync(join(outDir, path), "utf8") };
  };

  it("scaffolds ejectable gated-static and worker apps with unique namespace IDs", () => {
    const a = scaffold({});
    const b = scaffold({ kind: "worker", id: "api-app", name: "API", hostname: "api.acme.example.com" });
    expect(a.result.rateLimitNamespaceId).not.toBe(b.result.rateLimitNamespaceId);
    const wranglerA = JSON.parse(a.read("wrangler.jsonc"));
    expect(wranglerA.preview_urls).toBe(false);
    expect(wranglerA.assets.run_worker_first).toBe(true);
    expect(wranglerA.vars.SERVICE_TOKEN_COMMON_NAMES).toBe("");
    const pkgA = JSON.parse(a.read("package.json"));
    const pkgB = JSON.parse(b.read("package.json"));
    expect(pkgA.dependencies["@gateapp/gate"]).toBe("workspace:*");
    expect(pkgB.dependencies["@gateapp/gate"]).toBe("workspace:*");
    expect(pkgA.dependencies["@gateapp/gate"]).not.toBe("^0.1.0");
    expect(pkgB.dependencies["@gateapp/gate"]).not.toBe("^0.1.0");
    expect(b.read("src/index.ts")).toContain("Hono");
    expect(b.read("src/index.ts")).toContain("verifyServiceTokenIdentity");
    expect(b.read("src/index.ts")).toContain('app.get("/healthz"');
    expect(() =>
      scaffoldApp({
        kind: "gated-static",
        id: "docs-app",
        name: "Docs",
        hostname: "docs.acme.example.com",
        outDir: a.result.outDir,
      }),
    ).toThrow(/Refusing to overwrite/);
  });

  it("refuses to overwrite any planned scaffold file without creating partial output", () => {
    const workerDir = tempDir();
    writeFileSync(join(workerDir, "package.json"), '{"keep":"worker"}\n', "utf8");
    expect(() =>
      scaffoldApp({
        kind: "worker",
        id: "api-app",
        name: "API",
        hostname: "api.acme.example.com",
        outDir: workerDir,
      }),
    ).toThrow(/Refusing to overwrite/);
    expect(readFileSync(join(workerDir, "package.json"), "utf8")).toBe('{"keep":"worker"}\n');
    expect(existsSync(join(workerDir, "src"))).toBe(false);
    expect(existsSync(join(workerDir, "wrangler.jsonc"))).toBe(false);

    const staticPkgDir = tempDir();
    writeFileSync(join(staticPkgDir, "package.json"), '{"keep":"static"}\n', "utf8");
    expect(() =>
      scaffoldApp({
        kind: "gated-static",
        id: "docs-app",
        name: "Docs",
        hostname: "docs.acme.example.com",
        outDir: staticPkgDir,
      }),
    ).toThrow(/Refusing to overwrite/);
    expect(readFileSync(join(staticPkgDir, "package.json"), "utf8")).toBe('{"keep":"static"}\n');
    expect(existsSync(join(staticPkgDir, "src"))).toBe(false);
    expect(existsSync(join(staticPkgDir, "public"))).toBe(false);

    const staticHtmlDir = tempDir();
    mkdirSync(join(staticHtmlDir, "public"), { recursive: true });
    writeFileSync(join(staticHtmlDir, "public", "index.html"), "<h1>keep</h1>\n", "utf8");
    expect(() =>
      scaffoldApp({
        kind: "gated-static",
        id: "docs-app",
        name: "Docs",
        hostname: "docs.acme.example.com",
        outDir: staticHtmlDir,
      }),
    ).toThrow(/Refusing to overwrite/);
    expect(readFileSync(join(staticHtmlDir, "public", "index.html"), "utf8")).toBe("<h1>keep</h1>\n");
    expect(existsSync(join(staticHtmlDir, "src"))).toBe(false);
    expect(existsSync(join(staticHtmlDir, "package.json"))).toBe(false);
    expect(existsSync(join(staticHtmlDir, "wrangler.jsonc"))).toBe(false);
  });

  it("keeps the allowlist only in the Wrangler vars the gate reads", () => {
    const { read } = scaffold({ allowlistDomains: ["team.acme.example.com"] });
    expect(JSON.parse(read("wrangler.jsonc")).vars.ALLOWLIST_DOMAINS).toBe("team.acme.example.com");
    expect(read("src/index.ts")).toContain("createStaticGateHandler()");
    expect(read("src/index.ts")).not.toContain("team.acme.example.com");
  });

  it("escapes the app name in generated HTML", () => {
    const html = scaffold({ name: `<script>alert("1")</script>` }).read("public/index.html");
    expect(html).not.toContain("<script>");
    expect(html.match(/&lt;script&gt;alert\(&quot;1&quot;\)&lt;\/script&gt;/g)).toHaveLength(2);
  });

  it("builds static Hub with strict CSP, HTML escaping, zero external assets, and run_worker_first", () => {
    const tmp = tempDir();
    const fleet = makeFleet();
    fleet.apps.push({
      id: "xss-test",
      name: "<script>alert(1)</script>",
      description: "External link",
      kind: "external-link",
      hostname: "vendor.example.org",
    });
    const res = buildHub(fleet, {
      outDir: tmp,
      lang: "pt-BR",
      hostname: "hub.acme.example.com",
      accessAud: "custom-hub-aud",
    });
    expect(res.csp).toBe(HUB_CSP);
    const enHtml = readFileSync(join(tmp, "public", "en.html"), "utf8");
    const ptHtml = readFileSync(join(tmp, "public", "pt-br.html"), "utf8");
    expect(enHtml).toContain("default-src 'self'");
    expect(enHtml).not.toContain("<script>alert(1)</script>");
    expect(enHtml).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(ptHtml).toContain("Diretório de Aplicações");
    const wrangler = JSON.parse(readFileSync(join(tmp, "wrangler.jsonc"), "utf8"));
    expect(wrangler.assets.run_worker_first).toBe(true);
    expect(wrangler.preview_urls).toBe(false);
    expect(wrangler.routes).toEqual([{ pattern: "hub.acme.example.com", custom_domain: true }]);
    expect(wrangler.vars.ACCESS_AUD).toBe("custom-hub-aud");
    const hubPkg = JSON.parse(readFileSync(join(tmp, "package.json"), "utf8"));
    expect(hubPkg.dependencies["@gateapp/gate"]).toBe("workspace:*");
    expect(hubPkg.dependencies["@gateapp/gate"]).not.toBe("^0.1.0");
    writeFileSync(join(tmp, "package.json"), '{"keep":"hub"}\n', "utf8");

    const rebuilt = buildHub(fleet, { outDir: tmp, lang: "en-US", accessAud: "should-not-overwrite" });
    expect(rebuilt.files.some((f) => f.endsWith("wrangler.jsonc"))).toBe(false);
    expect(rebuilt.files.some((f) => f.endsWith("package.json"))).toBe(false);
    expect(readFileSync(join(tmp, "package.json"), "utf8")).toBe('{"keep":"hub"}\n');
    expect(JSON.parse(readFileSync(join(tmp, "wrangler.jsonc"), "utf8")).vars.ACCESS_AUD).toBe(
      "custom-hub-aud",
    );
  });
});
