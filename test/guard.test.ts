import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  type ApplyReceipt,
  assessWorkerOwnership,
  classifyMigrations,
  collectPlanContext,
  computePlanDigest,
  diffDurableObjects,
  findOneWaySql,
  type LiveAccessApp,
  loadWranglerConfig,
  type PlanDigestInput,
  validateManifest,
  validateWranglerRoutes,
  verifyAccessPolicy,
  verifySingleAccountToken,
} from "../packages/cli/src/index.js";
import {
  ACCESS_AUD,
  ACCOUNT_ID,
  firstApp,
  makeFleet,
  makeLiveAccessApp,
  OTHER_ACCOUNT_ID,
} from "./helpers/fleet.js";

const ROOT = resolve(import.meta.dirname, "..");

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "gateapp-guard-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("validateManifest", () => {
  const codesOf = (input: unknown) => validateManifest(input).issues.map((i) => i.code);

  it("validates the checked-in Acme example manifest covering all 5 app shapes", () => {
    const raw = JSON.parse(readFileSync(join(ROOT, "examples/acme-client/gateapp.fleet.json"), "utf8"));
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

  it("rejects an explicit workerName that collides with another app's implicit one", () => {
    const base = firstApp(makeFleet());
    const second = {
      ...base,
      id: "docs",
      hostname: "docs.acme.example.com",
      workerName: "portal",
      rateLimitNamespaceId: 200200,
    };
    expect(codesOf(makeFleet({ apps: [{ ...base, workerName: undefined }, second] }))).toEqual([
      "duplicate_worker_name",
    ]);
    expect(codesOf(makeFleet({ apps: [base, second] }))).toEqual([]);
  });

  it("rejects whitespace-only Access identifiers and trims padded ones", () => {
    const base = firstApp(makeFleet());
    for (const field of ["accessAppId", "accessAud"] as const) {
      expect(codesOf(makeFleet({ apps: [{ ...base, [field]: " \t " }] }))).toEqual(["schema_invalid"]);
    }
    const padded = validateManifest(makeFleet({ apps: [{ ...base, accessAud: ` ${ACCESS_AUD} ` }] }));
    expect(padded.manifest?.apps[0]?.accessAud).toBe(ACCESS_AUD);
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
    const codes = codesOf(fleet);
    expect(codes).toContain("missing_access_app_id");
    expect(codes).toContain("missing_access_aud");
    expect(codes).toContain("missing_public_reason");
  });

  it("rejects unknown manifest keys via strict schema validation", () => {
    const fleet = makeFleet();
    const withTypo = {
      ...fleet,
      apps: [{ ...firstApp(fleet), allowdIdps: ["google"] }],
    };
    expect(validateManifest(withTypo).ok).toBe(false);
  });

  it("enforces hostname mode boundaries for custom-domain and workers-dev", () => {
    const badCustom = makeFleet({
      mode: "custom-domain",
      apps: [{ ...firstApp(makeFleet()), hostname: "portal.acme.workers.dev" }],
    });
    expect(codesOf(badCustom)).toContain("workers_dev_in_custom_domain_mode");

    const badWorkersDev = makeFleet({
      mode: "workers-dev",
      apps: [{ ...firstApp(makeFleet()), hostname: "portal.acme.example.com" }],
    });
    expect(codesOf(badWorkersDev)).toContain("custom_domain_in_workers_dev_mode");
  });
});

describe("verifySingleAccountToken", () => {
  const verify = (accounts: string[]) =>
    verifySingleAccountToken(
      "tok",
      ACCOUNT_ID,
      async () => new Response(JSON.stringify({ success: true, result: accounts.map((id) => ({ id })) })),
    );

  it("accepts strictly single matching account token and rejects 0, 2, or wrong accounts", async () => {
    expect((await verify([ACCOUNT_ID])).ok).toBe(true);
    expect((await verify([ACCOUNT_ID, OTHER_ACCOUNT_ID])).ok).toBe(false);
    expect((await verify([OTHER_ACCOUNT_ID])).ok).toBe(false);
    expect((await verify([])).ok).toBe(false);
  });
});

describe("verifyAccessPolicy", () => {
  const fleet = makeFleet();
  const app = firstApp(fleet);
  const live = (overrides: Partial<LiveAccessApp> = {}) => makeLiveAccessApp(fleet, overrides);
  const violations = (liveApp: LiveAccessApp) =>
    verifyAccessPolicy(app, fleet, liveApp).violations.join(" | ");

  it("accepts the exact app and blocks a wrong id, type, AUD, everyone rule, or undeclared service policy", () => {
    expect(verifyAccessPolicy(app, fleet, live())).toEqual({ ok: true, violations: [] });
    expect(violations(live({ id: "00000000-0000-0000-0000-000000000002" }))).toContain("app id mismatch");
    expect(violations(live({ id: undefined }))).toContain("app id mismatch");
    expect(violations(live({ type: "saas" }))).toContain("self_hosted");
    expect(violations(live({ aud: "wrong-aud" }))).toContain("AUD mismatch");
    expect(violations(live({ policies: [{ decision: "allow", include: [{ everyone: {} }] }] }))).toContain(
      'forbidden "everyone" rule',
    );
    const undeclared = { id: "svc-1", name: "Undeclared", decision: "non_identity", include: [] };
    expect(violations(live({ policies: [...(live().policies ?? []), undeclared] }))).toContain(
      'Undeclared "non_identity" service-token policy',
    );
  });

  it("requires the exact hostname in custom-domain mode; a Worker destination is not enough", () => {
    const destinations = (uri: string, type = "public") =>
      live({ domain: undefined, destinations: [{ type, uri }] });
    expect(violations(destinations("portal.acme.example.com"))).toBe("");
    expect(violations(destinations("acme-portal", "worker"))).toContain("does not match hostname");
    expect(violations(destinations("portal.acme.example.com", "private"))).toContain(
      "does not match hostname",
    );
    expect(violations(live({ domain: "portal.acme.example.com/admin" }))).toContain(
      "does not match hostname",
    );
    expect(violations(live({ domain: "other.acme.example.com" }))).toContain("does not match hostname");
  });

  it("requires the verified account subdomain in workers-dev mode", () => {
    const hostname = "acme-portal.acme-team.workers.dev";
    const devFleet = makeFleet({ mode: "workers-dev", apps: [{ ...app, hostname }] });
    const devApp = firstApp(devFleet);
    const check = (overrides: Partial<LiveAccessApp>, subdomain?: string) =>
      verifyAccessPolicy(devApp, devFleet, makeLiveAccessApp(devFleet, overrides), subdomain);
    const workerOnly = { domain: undefined, destinations: [{ type: "worker", uri: "acme-portal" }] };

    expect(check({}, "acme-team").ok).toBe(true);
    expect(check(workerOnly, "acme-team").ok).toBe(true);
    expect(check(workerOnly).violations.join()).toContain("subdomain is unverified");
    expect(check(workerOnly, "someone-else").violations.join()).toContain(
      "is not the live workers.dev hostname",
    );
    const otherWorker = { domain: undefined, destinations: [{ type: "worker", uri: "other" }] };
    expect(check(otherWorker, "acme-team").violations.join()).toContain("matches neither");
  });

  it("admits exactly the declared service token IDs", () => {
    const svcApp = {
      ...app,
      serviceTokenPolicies: [
        { id: "svc-1", name: "CI", commonNames: ["ci.acme.example.com"], tokenIds: ["token-a", "token-b"] },
      ],
    };
    const token = (id: string) => ({ service_token: { token_id: id } });
    const check = (policy: Record<string, unknown>) =>
      verifyAccessPolicy(svcApp, fleet, {
        ...live(),
        policies: [...(live().policies ?? []), { id: "svc-1", decision: "non_identity", ...policy }],
      }).violations.join(" | ");

    expect(check({ include: [token("token-a"), token("token-b")] })).toBe("");
    expect(check({ include: [token("token-a"), token("token-b"), token("token-x")] })).toContain(
      'Undeclared service token "token-x"',
    );
    expect(check({ include: [token("token-a")] })).toContain('Missing declared service token "token-b"');
    expect(check({ include: [{ any_valid_service_token: {} }] })).toContain("Unsupported rule");
    expect(check({ include: [{ ...token("token-a"), everyone: {} }, token("token-b")] })).toContain(
      "Unsupported rule",
    );
    expect(check({ include: [token("token-a"), token("token-b")], exclude: [token("token-b")] })).toContain(
      'Unexpected "exclude"',
    );
    expect(check({ id: "svc-2", include: [token("token-a"), token("token-b")] })).toContain(
      "Undeclared non_identity policy id",
    );
  });
});

describe("assessWorkerOwnership", () => {
  const fleet = makeFleet();
  const app = firstApp(fleet);
  const receipt = { deployedVersion: "v1", accessAud: ACCESS_AUD } as ApplyReceipt;
  const owned = (
    worker: { exists?: boolean; versionIds?: string[]; accessAud?: string | null },
    withReceipt: ApplyReceipt | null = null,
    manifest = fleet,
  ) =>
    assessWorkerOwnership(app, manifest, withReceipt, {
      exists: true,
      versionIds: ["v1"],
      accessAud: null,
      ...worker,
    }).owned;

  it("grants ownership only on positive evidence", () => {
    expect(owned({ exists: false })).toBe(true);
    expect(owned({ accessAud: ACCESS_AUD })).toBe(true);
    expect(owned({}, receipt)).toBe(true);

    expect(owned({})).toBe(false);
    expect(owned({ versionIds: ["v9"] }, receipt)).toBe(false);
    expect(owned({ accessAud: "another-app" })).toBe(false);
    expect(owned({ accessAud: "another-app" }, receipt)).toBe(false);
  });

  it("does not accept an AUD that two manifest apps share", () => {
    const shared = makeFleet({ apps: [app, { ...app, id: "docs", hostname: "docs.acme.example.com" }] });
    expect(owned({ accessAud: ACCESS_AUD }, null, shared)).toBe(false);
  });
});

describe("computePlanDigest", () => {
  const base: PlanDigestInput = {
    commitSha: "abc123",
    cleanTree: true,
    accountId: ACCOUNT_ID,
    appId: "portal",
    workerName: "acme-portal",
    hostname: "portal.acme.example.com",
    accessAud: "aud-1",
    pendingMigrations: ["002.sql", "001.sql"],
    migrationDigests: { "001.sql": "a", "002.sql": "b" },
    wranglerConfigDigest: "c",
    migrationRisk: "additive",
  };

  it("computes canonical SHA-256 plan digests deterministically", () => {
    const digest = computePlanDigest(base);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(
      computePlanDigest({
        ...base,
        pendingMigrations: ["001.sql", "002.sql"],
        migrationDigests: { "002.sql": "b", "001.sql": "a" },
      }),
    ).toBe(digest);
  });

  it("changes when any planned input changes", () => {
    const changes: Partial<PlanDigestInput>[] = [
      { commitSha: "abc124" },
      { cleanTree: false },
      { workerName: "other" },
      { migrationDigests: { "001.sql": "a", "002.sql": "changed" } },
      { wranglerConfigDigest: "changed" },
      { migrationRisk: "one-way-sql" },
    ];
    const digests = [base, ...changes.map((change) => ({ ...base, ...change }))].map(computePlanDigest);
    expect(new Set(digests).size).toBe(digests.length);
  });
});

describe("classifyMigrations", () => {
  const sqlRisk = (content: string) => classifyMigrations([{ name: "001.sql", content }]).risk;

  it("classifies SQL and Durable Object migrations accurately", () => {
    expect(classifyMigrations([]).risk).toBe("none");
    expect(sqlRisk("-- DROP TABLE comment\nCREATE TABLE items (id TEXT);")).toBe("additive");
    expect(sqlRisk("DROP TABLE items;")).toBe("one-way-sql");
    expect(sqlRisk("ALTER TABLE items DROP COLUMN old_col;")).toBe("one-way-sql");
    expect(sqlRisk("DELETE FROM items;")).toBe("one-way-sql");
    expect(classifyMigrations([], '{ "deleted_classes": ["OldDO"] }').risk).toBe("one-way-do");
    expect(classifyMigrations([], '{ "renamed_classes": [{ "from": "A", "to": "B" }] }').risk).toBe(
      "one-way-do",
    );
    expect(classifyMigrations([], "", ["unreadable"])).toEqual({
      risk: "one-way-unknown",
      reasons: ["unreadable"],
    });
  });

  it.each([
    "CREATE TABLE IF NOT EXISTS a (id TEXT REFERENCES b(id) ON DELETE CASCADE);",
    "create unique index i on a (id); CREATE INDEX j ON a (id);",
    "ALTER TABLE \"my table\" ADD COLUMN note TEXT DEFAULT '; DROP TABLE a; --';",
    "/* DROP TABLE a; */ PRAGMA foreign_keys = ON;",
    "",
  ])("treats %j as additive", (sql) => {
    expect(findOneWaySql(sql)).toEqual([]);
  });

  it.each([
    "TRUNCATE TABLE a;",
    "ALTER TABLE a RENAME TO b;",
    "ALTER TABLE a RENAME COLUMN x TO y;",
    "CREATE TRIGGER t AFTER INSERT ON a BEGIN SELECT 1; END;",
    "UPDATE a SET x = 1;",
    "INSERT OR REPLACE INTO a SELECT * FROM b;",
    "VACUUM;",
    "CREATE TABLE ok (id TEXT); DROP INDEX i;",
    "SELECT '/*'; DROP TABLE a; SELECT '*/';",
    "CREATE TABLE a (x TEXT DEFAULT '--'); DROP TABLE b;",
    "CREATE TABLE a (id TEXT); /* never closed",
    "CREATE TABLE a (x TEXT DEFAULT 'never closed);",
  ])("treats %j as one-way", (sql) => {
    expect(sqlRisk(sql)).toBe("one-way-sql");
  });
});

describe("Wrangler config discovery", () => {
  const load = (name: string, content: string) => {
    const dir = tempDir();
    writeFileSync(join(dir, name), content);
    return loadWranglerConfig(dir);
  };
  const risk = (before: Record<string, unknown> | null, after: Record<string, unknown>) => {
    const snapshot = (config: Record<string, unknown>) => {
      const loaded = load("wrangler.json", JSON.stringify(config));
      if (!loaded) throw new Error("expected a config");
      return loaded.durableObjects;
    };
    return classifyMigrations([], diffDurableObjects(before && snapshot(before), snapshot(after))).risk;
  };
  const v1 = { tag: "v1", new_sqlite_classes: ["Counter"] };
  const bound = { durable_objects: { bindings: [{ name: "C", class_name: "Counter" }] }, migrations: [v1] };

  it("reads JSONC and TOML to the same snapshot and rejects broken or ambiguous configs", () => {
    const jsonc = load(
      "wrangler.jsonc",
      '{ "name": "a", // comment\n "durable_objects": { "bindings": [{ "name": "C", "class_name": "Counter" }] },\n "migrations": [{ "tag": "v1", "new_sqlite_classes": ["Counter"] }], }',
    );
    const toml = load(
      "wrangler.toml",
      'name = "a"\n[[durable_objects.bindings]]\nname = "C"\nclass_name = "Counter"\n[[migrations]]\ntag = "v1"\nnew_sqlite_classes = ["Counter"]\n',
    );
    expect(jsonc?.durableObjects.classes).toEqual(["Counter"]);
    expect(toml?.durableObjects).toEqual(jsonc?.durableObjects);

    expect(() => load("wrangler.jsonc", '{ "name": ')).toThrow(/Unable to parse/);
    expect(() => load("wrangler.toml", "name = ")).toThrow(/Unable to parse/);
    const both = tempDir();
    writeFileSync(join(both, "wrangler.json"), "{}");
    writeFileSync(join(both, "wrangler.toml"), "");
    expect(() => loadWranglerConfig(both)).toThrow(/Multiple Wrangler configs/);
  });

  it("detects Durable Object deletes, renames, transfers, additions, removed bindings, and rewritten history", () => {
    expect(risk(bound, bound)).toBe("none");
    expect(risk(null, bound)).toBe("one-way-do");
    expect(risk(bound, { ...bound, migrations: [v1, { tag: "v2", new_classes: ["Other"] }] })).toBe(
      "one-way-do",
    );
    expect(risk(bound, { ...bound, migrations: [v1, { tag: "v2", deleted_classes: [] }] })).toBe(
      "one-way-do",
    );

    for (const change of [
      { deleted_classes: ["Counter"] },
      { renamed_classes: [{ from: "Counter", to: "Tally" }] },
      { transferred_classes: [{ from: "A", from_script: "x", to: "B" }] },
    ]) {
      expect(risk(bound, { ...bound, migrations: [v1, { tag: "v2", ...change }] })).toBe("one-way-do");
    }
    expect(risk(bound, { migrations: [v1] })).toBe("one-way-do");
    expect(risk(bound, { ...bound, migrations: [] })).toBe("one-way-do");
  });

  it("detects the same changes in the declarative exports form", () => {
    const live = { exports: { Counter: { type: "durable-object", storage: "sqlite" } } };
    const withState = (state: Record<string, unknown>) => ({
      exports: { Counter: { type: "durable-object", ...state } },
    });
    expect(risk(live, live)).toBe("none");
    expect(risk(live, withState({ state: "deleted" }))).toBe("one-way-do");
    expect(risk(live, withState({ state: "renamed", renamed_to: "Tally" }))).toBe("one-way-do");
    expect(risk(live, { exports: {} })).toBe("one-way-do");
  });
});

describe("validateWranglerRoutes", () => {
  const fleet = makeFleet();
  const app = firstApp(fleet);
  const load = (config: Record<string, unknown>) => {
    const dir = tempDir();
    writeFileSync(join(dir, "wrangler.json"), JSON.stringify({ name: "acme-portal", ...config }));
    const loaded = loadWranglerConfig(dir);
    if (!loaded) throw new Error("expected config");
    return loaded;
  };
  const validCustom = {
    workers_dev: false,
    preview_urls: false,
    routes: [{ pattern: app.hostname, custom_domain: true }],
    assets: { directory: "./public", binding: "ASSETS", run_worker_first: true },
  };

  it("accepts exact custom-domain config and full-host zone route", () => {
    expect(validateWranglerRoutes(load(validCustom), app, fleet)).toEqual([]);
    expect(
      validateWranglerRoutes(load({ ...validCustom, routes: [`${app.hostname}/*`] }), app, fleet),
    ).toEqual([]);
  });

  it("rejects extra domains, wildcards, partial routes, workers_dev, preview_urls, and missing run_worker_first", () => {
    for (const [label, override, expected] of [
      ["extra domain", { routes: [{ pattern: "other.acme.example.com", custom_domain: true }] }, "other."],
      ["wildcard", { routes: ["*.acme.example.com/*"] }, "wildcard"],
      ["empty routes", { routes: [] }, "requires a route"],
      ["partial path only", { routes: [`${app.hostname}/api/*`] }, "full-host"],
      ["workers_dev true", { workers_dev: true }, "workers_dev must be explicitly set to false"],
      ["preview_urls true", { preview_urls: true }, "preview_urls must be explicitly set to false"],
    ] as const) {
      const issues = validateWranglerRoutes(load({ ...validCustom, ...override }), app, fleet);
      expect(issues.join("; "), label).toContain(expected);
    }
    for (const candidate of [app, { ...app, kind: "gated-static" as const }]) {
      for (const assets of [
        { directory: "./public", run_worker_first: false },
        { directory: "./public" },
        { directory: "./public", run_worker_first: ["/api/*"] },
      ]) {
        const issues = validateWranglerRoutes(load({ ...validCustom, assets }), candidate, fleet);
        expect(issues.join("; "), `${candidate.kind} ${JSON.stringify(assets)}`).toContain(
          "run_worker_first",
        );
      }
    }
    const badVars = validateWranglerRoutes(
      load({
        ...validCustom,
        vars: { ACCESS_AUD: "SET_ACCESS_AUD", ACCESS_TEAM_URL: "https://other.cloudflareaccess.com" },
      }),
      app,
      fleet,
    );
    expect(badVars.join("; ")).toContain("ACCESS_AUD");
    expect(badVars.join("; ")).toContain("ACCESS_TEAM_URL");
  });

  it("enforces workers-dev mode symmetrically", () => {
    const workersDevHost = "acme-portal.acme-team.workers.dev";
    const wdFleet = makeFleet({ mode: "workers-dev", apps: [{ ...app, hostname: workersDevHost }] });
    const wdApp = firstApp(wdFleet);
    expect(validateWranglerRoutes(load({ workers_dev: true, preview_urls: false }), wdApp, wdFleet)).toEqual(
      [],
    );
    expect(
      validateWranglerRoutes(load({ workers_dev: false, preview_urls: false }), wdApp, wdFleet).join("; "),
    ).toContain("workers_dev must be true");
    expect(
      validateWranglerRoutes(
        load({
          workers_dev: true,
          preview_urls: false,
          routes: [{ pattern: "extra.acme.example.com", custom_domain: true }],
        }),
        wdApp,
        wdFleet,
      ).join("; "),
    ).toContain("custom routes are not allowed");
  });
});

describe("collectPlanContext", () => {
  function setup(files: Record<string, string>, wranglerOverride?: Record<string, unknown>) {
    const dir = tempDir();
    const appDir = join(dir, "apps/portal");
    mkdirSync(appDir, { recursive: true });
    writeFileSync(
      join(appDir, "wrangler.json"),
      JSON.stringify({
        name: "acme-portal",
        workers_dev: false,
        preview_urls: false,
        routes: [{ pattern: "portal.acme.example.com", custom_domain: true }],
        d1_databases: [{ binding: "DB", database_name: "acme-portal-db", database_id: "local" }],
        ...wranglerOverride,
      }),
    );
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(join(appDir, "migrations"), { recursive: true });
      writeFileSync(join(appDir, "migrations", name), content);
    }
    const fleet = makeFleet();
    const collect = () => collectPlanContext(join(dir, "gateapp.fleet.json"), firstApp(fleet), fleet);
    return { dir, appDir, collect };
  }
  const receiptFor = (migrations: { name: string; sha256: string }[]) =>
    JSON.stringify({
      schemaVersion: 1,
      appId: "portal",
      workerName: "acme-portal",
      hostname: "portal.acme.example.com",
      accountId: ACCOUNT_ID,
      accessAud: ACCESS_AUD,
      commitSha: "abc",
      planDigest: "0".repeat(64),
      deployedVersion: "v1",
      previousVersion: null,
      migrationRisk: "none",
      d1DatabaseName: "acme-portal-db",
      d1DatabaseId: "local",
      migrations,
      wranglerConfig: { classes: [], migrations: [], exports: {} },
      gateVersion: null,
      d1Bookmark: null,
      d1Restored: false,
      smokePassed: true,
      smokeError: null,
      rolledBack: false,
      rollbackError: null,
      appliedAt: "2026-01-01T00:00:00.000Z",
    });

  it("reads migrations in lexicographic order and hashes their contents", () => {
    const { collect } = setup({
      "0010_b.sql": "DROP TABLE a;",
      "0002_a.sql": "CREATE TABLE a (id TEXT);",
      "x.txt": "",
    });
    const context = collect();
    expect(context.sqlFiles.map((f) => f.name)).toEqual(["0002_a.sql", "0010_b.sql"]);
    expect(context.migrations.every((m) => /^[0-9a-f]{64}$/.test(m.sha256))).toBe(true);
    expect(context.unknownReasons).toEqual([]);
  });

  it("is one-way-unknown when a D1 app has no readable migrations or no Wrangler config", () => {
    const { appDir, collect } = setup({});
    expect(collect().unknownReasons.join()).toContain("missing or unreadable");
    mkdirSync(join(appDir, "migrations/0001.sql"), { recursive: true });
    expect(collect().unknownReasons.join()).toContain("missing or unreadable");
    rmSync(join(appDir, "wrangler.json"));
    expect(collect().unknownReasons.join()).toContain("no Wrangler config");
  });

  it("plans only migrations the last receipt does not cover and flags edited history", () => {
    const { dir, appDir, collect } = setup({ "0001.sql": "DROP TABLE old;" });
    const applied = [...collect().migrations];
    mkdirSync(join(dir, ".instance/receipts"), { recursive: true });
    writeFileSync(join(dir, ".instance/receipts/portal.json"), receiptFor(applied));
    writeFileSync(join(appDir, "migrations/0002.sql"), "CREATE TABLE b (id TEXT);");
    expect(collect().sqlFiles.map((f) => f.name)).toEqual(["0002.sql"]);
    expect(collect().unknownReasons).toEqual([]);

    writeFileSync(join(appDir, "migrations/0001.sql"), "DROP TABLE something_else;");
    expect(collect().unknownReasons.join()).toContain("0001.sql was changed or removed");

    writeFileSync(join(appDir, "migrations/0001.sql"), "DROP TABLE old;");
    writeFileSync(
      join(dir, ".instance/receipts/portal.json"),
      JSON.stringify({ ...JSON.parse(receiptFor(applied)), d1DatabaseId: "other-db-id" }),
    );
    expect(collect().sqlFiles.map((f) => f.name)).toEqual(["0001.sql", "0002.sql"]);
  });

  it("flags missing, duplicate, binding-alias, and custom-pattern D1 configs as incomplete", () => {
    const missing = setup(
      { "0001.sql": "CREATE TABLE a (id TEXT);" },
      { d1_databases: [{ binding: "DB", database_name: "other-db", database_id: "local" }] },
    ).collect();
    expect(missing.migrationDiscoveryIncomplete).toBe(true);
    expect(missing.unknownReasons.join()).toContain("not declared");

    const duplicate = setup(
      { "0001.sql": "CREATE TABLE a (id TEXT);" },
      {
        d1_databases: [
          { binding: "DB1", database_name: "acme-portal-db", database_id: "1" },
          { binding: "DB2", database_name: "acme-portal-db", database_id: "2" },
        ],
      },
    ).collect();
    expect(duplicate.migrationDiscoveryIncomplete).toBe(true);
    expect(duplicate.unknownReasons.join()).toContain("multiple");

    const bindingAlias = setup(
      { "0001.sql": "CREATE TABLE a (id TEXT);" },
      {
        d1_databases: [
          { binding: "acme-portal-db", database_name: "other-db", database_id: "1", migrations_dir: "alt" },
        ],
      },
    ).collect();
    expect(bindingAlias.migrationDiscoveryIncomplete).toBe(true);
    expect(bindingAlias.unknownReasons.join()).toContain("matched only by binding name");

    const pattern = setup(
      { "0001.sql": "CREATE TABLE a (id TEXT);" },
      {
        d1_databases: [
          {
            binding: "DB",
            database_name: "acme-portal-db",
            database_id: "local",
            migrations_pattern: "**/*.sql",
          },
        ],
      },
    ).collect();
    expect(pattern.migrationDiscoveryIncomplete).toBe(true);
    expect(pattern.unknownReasons.join()).toContain("migrations_pattern");

    const customTable = setup(
      { "0001.sql": "CREATE TABLE a (id TEXT);" },
      {
        d1_databases: [
          {
            binding: "DB",
            database_name: "acme-portal-db",
            database_id: "local",
            migrations_table: "custom_migrations",
          },
        ],
      },
    ).collect();
    expect(customTable.migrationDiscoveryIncomplete).toBe(true);
    expect(customTable.unknownReasons.join()).toContain("migrations_table");
  });
});
