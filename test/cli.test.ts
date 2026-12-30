import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildHub,
  classifyMigrations,
  computePlanDigest,
  evaluateAppDrift,
  executeApply,
  type FleetManifest,
  HUB_CSP,
  type LiveAccessApp,
  scaffoldApp,
  validateManifest,
  verifyAccessPolicy,
  verifyRollbackAllowed,
  verifySingleAccountToken,
} from "../packages/cli/src/index.js";

const ROOT = resolve(import.meta.dirname, "..");

function makeFleet(overrides: Partial<FleetManifest> = {}): FleetManifest {
  return {
    schemaVersion: 1,
    client: "Acme",
    accountId: "00000000000000000000000000000000",
    mode: "custom-domain",
    accessTeamUrl: "https://acme.cloudflareaccess.com",
    admins: ["admin@acme.example.com"],
    allowlistDomains: ["acme.example.com"],
    allowlistEmails: ["partner@acme-partner.example.org"],
    minGateVersion: "0.1.0",
    apps: [
      {
        id: "portal",
        name: "Acme Portal",
        description: "Main portal",
        kind: "worker",
        hostname: "portal.acme.example.com",
        workerName: "acme-portal",
        dir: "./apps/portal",
        accessAppId: "00000000-0000-0000-0000-000000000001",
        accessAud: "0000000000000000000000000000000000000000000000000000000000000001",
        rateLimitNamespaceId: 200100,
        hasD1: true,
        d1DatabaseName: "acme-portal-db",
        kitVersion: "0.1.0",
      },
    ],
    ...overrides,
  };
}

function firstApp(fleet: FleetManifest) {
  const app = fleet.apps[0];
  if (!app) throw new Error("Expected at least one app in test fleet");
  return app;
}

function makeValidLiveAccessApp(fleet: FleetManifest, hostname?: string): LiveAccessApp {
  const app = firstApp(fleet);
  return {
    id: app.accessAppId,
    type: "self_hosted",
    domain: hostname ?? app.hostname,
    aud: app.accessAud,
    policies: [
      {
        id: "pol-allow-1",
        name: "Acme allowlist",
        decision: "allow",
        include: [
          { email_domain: { domain: "acme.example.com" } },
          { email: { email: "admin@acme.example.com" } },
          { email: { email: "partner@acme-partner.example.org" } },
        ],
      },
    ],
  };
}

describe("validateManifest", () => {
  it("validates the checked-in Acme example manifest covering all 5 app shapes", () => {
    const raw = JSON.parse(readFileSync(join(ROOT, "examples/acme-client/appsgate.fleet.json"), "utf8"));
    const res = validateManifest(raw);
    expect(res.ok).toBe(true);
    expect(res.manifest?.apps).toHaveLength(5);
  });

  it("rejects duplicate ids, hostnames, workers, namespaces, and reserved 1001/1002", () => {
    const fleet = makeFleet();
    fleet.apps.push({
      ...firstApp(fleet),
      rateLimitNamespaceId: 1001,
    });
    const res = validateManifest(fleet);
    const codes = res.issues.map((i) => i.code);
    expect(res.ok).toBe(false);
    expect(codes).toContain("duplicate_id");
    expect(codes).toContain("duplicate_hostname");
    expect(codes).toContain("duplicate_worker_name");
    expect(codes).toContain("reserved_namespace_id");
  });

  it("rejects missing Access metadata on gated apps and missing publicReason on public-static", () => {
    const fleet = makeFleet({
      apps: [
        {
          id: "doc",
          name: "Docs",
          description: "Gated docs",
          kind: "gated-static",
          hostname: "docs.acme.example.com",
        },
        {
          id: "pub",
          name: "Pub",
          description: "Public page",
          kind: "public-static",
          hostname: "pub.acme.example.com",
        },
      ],
    });
    const res = validateManifest(fleet);
    const codes = res.issues.map((i) => i.code);
    expect(codes).toContain("missing_access_app_id");
    expect(codes).toContain("missing_access_aud");
    expect(codes).toContain("missing_public_reason");
  });

  it("enforces hostname mode boundaries for custom-domain and workers-dev", () => {
    const badCustom = makeFleet({
      mode: "custom-domain",
      apps: [{ ...firstApp(makeFleet()), hostname: "portal.acme.workers.dev" }],
    });
    expect(validateManifest(badCustom).issues.map((i) => i.code)).toContain(
      "workers_dev_in_custom_domain_mode",
    );

    const badWorkersDev = makeFleet({
      mode: "workers-dev",
      apps: [{ ...firstApp(makeFleet()), hostname: "portal.acme.example.com" }],
    });
    expect(validateManifest(badWorkersDev).issues.map((i) => i.code)).toContain(
      "custom_domain_in_workers_dev_mode",
    );
  });
});

describe("guard: verifySingleAccountToken, verifyAccessPolicy, computePlanDigest, classifyMigrations", () => {
  it("accepts strictly single matching account token and rejects 0, 2, or wrong accounts", async () => {
    const mockFetch =
      (payload: unknown, status = 200) =>
      async () =>
        new Response(JSON.stringify(payload), { status });

    expect(
      (
        await verifySingleAccountToken(
          "tok",
          "00000000000000000000000000000000",
          mockFetch({ success: true, result: [{ id: "00000000000000000000000000000000" }] }),
        )
      ).ok,
    ).toBe(true);

    expect(
      (
        await verifySingleAccountToken(
          "tok",
          "00000000000000000000000000000000",
          mockFetch({
            success: true,
            result: [{ id: "00000000000000000000000000000000" }, { id: "11111111111111111111111111111111" }],
          }),
        )
      ).ok,
    ).toBe(false);

    expect(
      (
        await verifySingleAccountToken(
          "tok",
          "00000000000000000000000000000000",
          mockFetch({ success: true, result: [{ id: "11111111111111111111111111111111" }] }),
        )
      ).ok,
    ).toBe(false);

    expect(
      (
        await verifySingleAccountToken(
          "tok",
          "00000000000000000000000000000000",
          mockFetch({ success: true, result: [] }),
        )
      ).ok,
    ).toBe(false);
  });

  it("verifies Access policy identically for custom-domain and workers.dev and blocks bypasses", () => {
    const fleet = makeFleet();
    const app = firstApp(fleet);
    expect(verifyAccessPolicy(app, fleet, makeValidLiveAccessApp(fleet)).ok).toBe(true);

    const workersDevFleet = makeFleet({
      mode: "workers-dev",
      apps: [{ ...app, hostname: "acme-portal.example.workers.dev" }],
    });
    const workersDevApp = firstApp(workersDevFleet);
    const workersDevLive: LiveAccessApp = {
      ...makeValidLiveAccessApp(workersDevFleet, "acme-portal.example.workers.dev"),
      domain: undefined,
      destinations: [{ type: "worker", uri: "acme-portal" }],
    };
    expect(verifyAccessPolicy(workersDevApp, workersDevFleet, workersDevLive).ok).toBe(true);

    expect(verifyAccessPolicy(app, fleet, { ...makeValidLiveAccessApp(fleet), type: "saas" }).ok).toBe(false);
    expect(verifyAccessPolicy(app, fleet, { ...makeValidLiveAccessApp(fleet), aud: "wrong-aud" }).ok).toBe(
      false,
    );
    const everyoneCheck = verifyAccessPolicy(app, fleet, {
      ...makeValidLiveAccessApp(fleet),
      policies: [{ decision: "allow", include: [{ everyone: {} }] }],
    });
    expect(everyoneCheck.ok).toBe(false);
    expect(everyoneCheck.violations.join(" ")).toContain('forbidden "everyone" rule');
    const basePolicies = makeValidLiveAccessApp(fleet).policies ?? [];
    const undeclaredSvcCheck = verifyAccessPolicy(app, fleet, {
      ...makeValidLiveAccessApp(fleet),
      policies: [...basePolicies, { id: "svc-1", name: "Undeclared", decision: "non_identity", include: [] }],
    });
    expect(undeclaredSvcCheck.ok).toBe(false);
    expect(undeclaredSvcCheck.violations.join(" ")).toContain(
      'Undeclared "non_identity" service-token policy',
    );
  });

  it("computes canonical SHA-256 plan digests deterministically", () => {
    const d1 = computePlanDigest({
      commitSha: "abc123",
      cleanTree: true,
      accountId: "00000000000000000000000000000000",
      appId: "portal",
      workerName: "acme-portal",
      hostname: "portal.acme.example.com",
      accessAud: "aud-1",
      pendingMigrations: ["002.sql", "001.sql"],
      migrationRisk: "additive",
    });
    const d2 = computePlanDigest({
      commitSha: "abc123",
      cleanTree: true,
      accountId: "00000000000000000000000000000000",
      appId: "portal",
      workerName: "acme-portal",
      hostname: "portal.acme.example.com",
      accessAud: "aud-1",
      pendingMigrations: ["001.sql", "002.sql"],
      migrationRisk: "additive",
    });
    expect(d1).toBe(d2);
    expect(d1).toMatch(/^[0-9a-f]{64}$/);
  });

  it("classifies SQL and Durable Object migrations accurately", () => {
    expect(classifyMigrations([]).risk).toBe("none");
    expect(
      classifyMigrations([
        { name: "001.sql", content: "-- DROP TABLE comment\nCREATE TABLE items (id TEXT);" },
      ]).risk,
    ).toBe("additive");
    expect(classifyMigrations([{ name: "002.sql", content: "DROP TABLE items;" }]).risk).toBe("one-way-sql");
    expect(
      classifyMigrations([{ name: "003.sql", content: "ALTER TABLE items DROP COLUMN old_col;" }]).risk,
    ).toBe("one-way-sql");
    expect(classifyMigrations([{ name: "004.sql", content: "DELETE FROM items;" }]).risk).toBe("one-way-sql");
    expect(classifyMigrations([], '{ "deleted_classes": ["OldDO"] }').risk).toBe("one-way-do");
    expect(classifyMigrations([], '{ "renamed_classes": [{ "from": "A", "to": "B" }] }').risk).toBe(
      "one-way-do",
    );
  });
});

describe("drift: evaluateAppDrift", () => {
  it("flags Access drift, workers_dev, preview_urls, anonymous 200, missing expectedVersion, and stale gate", () => {
    const fleet = makeFleet();
    const app = firstApp(fleet);
    const report = evaluateAppDrift(app, fleet, {
      accessApp: { ...makeValidLiveAccessApp(fleet), aud: "bad-aud" },
      workersDevEnabled: true,
      previewUrlsEnabled: true,
      anonymousProbeStatus: 200,
      gateVersion: "0.0.9",
    });
    const codes = report.findings.map((f) => f.code);
    expect(report.ok).toBe(false);
    expect(codes).toContain("access_policy_drift");
    expect(codes).toContain("workers_dev_enabled");
    expect(codes).toContain("preview_urls_enabled");
    expect(codes).toContain("anonymous_bypass");
    expect(codes).toContain("missing_expected_version");
    expect(codes).toContain("stale_gate_version");
  });
});

describe("apply & rollback execution pipeline", () => {
  it("enforces digest, single-account token, policy, one-way DO block, and auto-rollback without D1 restore", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "appsgate-cli-test-"));
    try {
      const fleet = makeFleet();
      const manifestPath = join(tmp, "appsgate.fleet.json");
      const receiptDir = join(tmp, "receipts");
      const { writeFileSync } = await import("node:fs");
      writeFileSync(manifestPath, JSON.stringify(fleet), "utf8");

      const baseDigest = computePlanDigest({
        commitSha: "deadbeef",
        cleanTree: true,
        accountId: fleet.accountId,
        appId: "portal",
        workerName: "acme-portal",
        hostname: "portal.acme.example.com",
        accessAud: firstApp(fleet).accessAud ?? "",
        pendingMigrations: [],
        migrationRisk: "none",
      });

      const makeDeps = (overrides: Record<string, unknown> = {}) => ({
        fetchFn: async () =>
          new Response(JSON.stringify({ success: true, result: [{ id: fleet.accountId }] }), { status: 200 }),
        apiToken: "test-token",
        commitSha: "deadbeef",
        cleanTree: true,
        sqlFiles: [],
        wranglerConfigDiff: "",
        liveAccessApp: makeValidLiveAccessApp(fleet),
        previousVersion: "v1",
        receiptDir,
        captureD1Bookmark: async () => "bookmark-123",
        runBuild: async (_dir: string, env: Record<string, string>) => {
          expect(env.CLOUDFLARE_API_TOKEN).toBeUndefined();
          return { ok: true, stdout: "", stderr: "" };
        },
        runMigrations: async () => ({ ok: true, stdout: "", stderr: "" }),
        runDeploy: async (_dir: string, env: Record<string, string>) => {
          expect(env.WRANGLER_SEND_METRICS).toBe("false");
          return { ok: true, version: "v2" };
        },
        runRollback: async () => ({ ok: true, stdout: "", stderr: "" }),
        smokeCheck: async (_url: string, authenticated: boolean) => (authenticated ? 200 : 302),
        ...overrides,
      });

      // Happy path writes receipt with D1 bookmark and d1Restored: false
      const receipt = await executeApply(
        { manifestPath, appId: "portal", expectedPlanDigest: baseDigest },
        makeDeps(),
      );
      expect(receipt.smokePassed).toBe(true);
      expect(receipt.d1Bookmark).toBe("bookmark-123");
      expect(receipt.d1Restored).toBe(false);
      expect(existsSync(join(receiptDir, "portal.json"))).toBe(true);

      // Digest mismatch aborts before deploy
      await expect(
        executeApply({ manifestPath, appId: "portal", expectedPlanDigest: "bad-digest" }, makeDeps()),
      ).rejects.toThrow(/digest/i);

      // Multi-account token aborts
      await expect(
        executeApply(
          { manifestPath, appId: "portal", expectedPlanDigest: baseDigest },
          makeDeps({
            fetchFn: async () =>
              new Response(
                JSON.stringify({
                  success: true,
                  result: [{ id: fleet.accountId }, { id: "11111111111111111111111111111111" }],
                }),
                { status: 200 },
              ),
          }),
        ),
      ).rejects.toThrow(/1 account/i);

      // Access policy mismatch aborts BEFORE deploy
      let deployed = false;
      await expect(
        executeApply(
          { manifestPath, appId: "portal", expectedPlanDigest: baseDigest },
          makeDeps({
            liveAccessApp: { ...makeValidLiveAccessApp(fleet), aud: "wrong-aud" },
            runDeploy: async () => {
              deployed = true;
              return { ok: true, version: "v2" };
            },
          }),
        ),
      ).rejects.toThrow(/Access policy/i);
      expect(deployed).toBe(false);

      // One-way DO change blocked without --allow-one-way
      const doDigest = computePlanDigest({
        commitSha: "deadbeef",
        cleanTree: true,
        accountId: fleet.accountId,
        appId: "portal",
        workerName: "acme-portal",
        hostname: "portal.acme.example.com",
        accessAud: firstApp(fleet).accessAud ?? "",
        pendingMigrations: [],
        migrationRisk: "one-way-do",
      });
      await expect(
        executeApply(
          { manifestPath, appId: "portal", expectedPlanDigest: doDigest },
          makeDeps({ wranglerConfigDiff: '{ "deleted_classes": ["OldDO"] }' }),
        ),
      ).rejects.toThrow(/one-way/i);

      // Smoke failure triggers Worker code rollback WITHOUT D1 restore
      let rolledBackTo = "";
      await expect(
        executeApply(
          { manifestPath, appId: "portal", expectedPlanDigest: baseDigest },
          makeDeps({
            smokeCheck: async (_url: string, authenticated: boolean) => (authenticated ? 500 : 302),
            runRollback: async (_dir: string, version: string) => {
              rolledBackTo = version;
              return { ok: true, stdout: "", stderr: "" };
            },
          }),
        ),
      ).rejects.toThrow(/d1Restored=false/i);
      expect(rolledBackTo).toBe("v1");

      // Rollback guard blocks one-way DO & SQL
      expect(
        verifyRollbackAllowed({
          appId: "portal",
          targetVersion: "v1",
          migrationRisk: "none",
          crossesOneWay: false,
        }).ok,
      ).toBe(true);
      expect(
        verifyRollbackAllowed({
          appId: "portal",
          targetVersion: "v1",
          migrationRisk: "one-way-do",
          crossesOneWay: false,
        }).ok,
      ).toBe(false);
      expect(
        verifyRollbackAllowed({
          appId: "portal",
          targetVersion: "v1",
          migrationRisk: "one-way-sql",
          crossesOneWay: true,
        }).ok,
      ).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("new scaffolding & hub build & leak-check self-test", () => {
  it("scaffolds ejectable gated-static and worker apps with unique namespace IDs", () => {
    const tmp = mkdtempSync(join(tmpdir(), "appsgate-new-"));
    try {
      const a = scaffoldApp({
        kind: "gated-static",
        id: "docs-app",
        name: "Docs",
        hostname: "docs.acme.example.com",
        outDir: join(tmp, "docs-app"),
      });
      const b = scaffoldApp({
        kind: "worker",
        id: "api-app",
        name: "API",
        hostname: "api.acme.example.com",
        outDir: join(tmp, "api-app"),
      });
      expect(a.rateLimitNamespaceId).not.toBe(b.rateLimitNamespaceId);
      const wranglerA = JSON.parse(readFileSync(join(tmp, "docs-app", "wrangler.jsonc"), "utf8"));
      expect(wranglerA.preview_urls).toBe(false);
      expect(wranglerA.assets.run_worker_first).toBe(true);
      expect(readFileSync(join(tmp, "api-app", "src", "index.ts"), "utf8")).toContain("Hono");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("builds static Hub with strict CSP, HTML escaping, zero external assets, and run_worker_first", () => {
    const tmp = mkdtempSync(join(tmpdir(), "appsgate-hub-"));
    try {
      const fleet = makeFleet();
      fleet.apps.push({
        id: "xss-test",
        name: "<script>alert(1)</script>",
        description: "External link",
        kind: "external-link",
        hostname: "vendor.example.org",
      });
      const res = buildHub(fleet, { outDir: tmp, lang: "pt-BR" });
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
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("leak-check negative control catches forbidden term, non-example email, and real-looking hex32", () => {
    const leakCheck = join(ROOT, "scripts", "leak-check.mjs");
    const forbidden = Buffer.from("YmVybGlu", "base64").toString("utf8");
    const bad = spawnSync(
      process.execPath,
      [
        leakCheck,
        "--check-text",
        `client=${forbidden} contact=${"ops"}@${"not-example.net"} account=4f3c2a1b9d8e7f605142332415069788`,
      ],
      { encoding: "utf8" },
    );
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("forbidden_term");
    expect(bad.stderr).toContain("non_example_email");
    expect(bad.stderr).toContain("non_placeholder_hex32");

    const ok = spawnSync(
      process.execPath,
      [
        leakCheck,
        "--check-text",
        "client=acme email=ops@acme.example.com id=00000000000000000000000000000000",
      ],
      { encoding: "utf8" },
    );
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain("CLEAN");
  });
});
