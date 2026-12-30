import { readFileSync } from "node:fs";
import { devNull } from "node:os";
import { join, resolve } from "node:path";
import { it as base, describe, expect, vi } from "vitest";
import { BIN, CliHarness, type CliResult } from "./helpers/cli-harness.js";
import { ACCOUNT_ID, OTHER_ACCOUNT_ID } from "./helpers/fleet.js";

const ROOT = resolve(import.meta.dirname, "..");
const STALE_DIGEST = "0".repeat(64);
const FULL_PIPELINE = [
  "d1 time-travel info acme-portal-db --json",
  "deploy --dry-run",
  "d1 migrations apply acme-portal-db --remote",
  "deploy",
];

// Each test starts several processes, which takes far longer on a busy host than the default timeout allows.
vi.setConfig({ testTimeout: 120_000 });

/** Asserts the exit code and shows the CLI error when it differs. */
function expectExit(res: CliResult, status: number): void {
  expect(res.status, res.stderr).toBe(status);
}

// Every test owns its stub server, Git repository, and Wrangler shim, so they can run concurrently.
const it = base.extend<{ cli: CliHarness }>({
  cli: async ({ task: _task }, use) => {
    const cli = await new CliHarness().start();
    await use(cli);
    await cli.stop();
  },
});

describe.concurrent("compiled binary: apply", () => {
  it("runs the full pipeline for a valid digest and writes a receipt", async ({ cli }) => {
    const { planDigest, migrationRisk } = await cli.plan();
    expect(migrationRisk).toBe("additive");

    const res = await cli.apply(planDigest);
    expect(res.stderr).toBe("");
    expectExit(res, 0);
    expect(cli.wranglerCommands()).toEqual(FULL_PIPELINE);
    expect(JSON.parse(res.stdout)).toMatchObject({ ok: true, applied: true, receipt: cli.receipt() });
    expect(cli.receipt()).toMatchObject({
      appId: "portal",
      accountId: ACCOUNT_ID,
      planDigest,
      deployedVersion: "version-2",
      previousVersion: "version-1",
      migrationRisk: "additive",
      gateVersion: "0.1.0",
      d1Bookmark: "bookmark-1",
      d1Restored: false,
      smokePassed: true,
      rolledBack: false,
      rollbackError: null,
    });

    // Access and ownership were read before anything ran, and the smoke check came after the deploy.
    const order = (event: string) => cli.events.indexOf(event);
    const accessRead = cli.events.findIndex((e) => e.includes("/access/apps/"));
    expect(accessRead).toBeGreaterThan(-1);
    expect(accessRead).toBeLessThan(cli.events.findIndex((e) => e.startsWith("wrangler")));
    expect(order("app anon /healthz")).toBeGreaterThan(order("wrangler deploy"));
    expect(order("app auth /healthz")).toBeGreaterThan(order("app anon /healthz"));
  });

  it("builds without credentials and gives Wrangler only the verified account and an empty HOME", async ({
    cli,
  }) => {
    await cli.addBuildScript(
      `import { mkdirSync, writeFileSync } from "node:fs";
mkdirSync("dist");
writeFileSync("dist/build-env.json", JSON.stringify(process.env));
`,
    );
    expectExit(await cli.planAndApply(), 0);
    const scriptEnv = JSON.parse(readFileSync(join(cli.appDir, "dist/build-env.json"), "utf8"));
    const bundle = cli.calls.find((c) => c.args.includes("--dry-run"));
    const deploy = cli.calls.at(-1);
    for (const env of [scriptEnv, bundle?.env]) {
      expect(env).toBeDefined();
      expect(JSON.stringify(env)).not.toContain("stub-");
      expect(env?.HOME).not.toBe(process.env.HOME);
    }
    expect(deploy?.env.CLOUDFLARE_API_TOKEN).toBe("stub-api-token");
    expect(deploy?.env.CLOUDFLARE_ACCOUNT_ID).toBe(ACCOUNT_ID);
    expect(deploy?.env.HOME).not.toBe(process.env.HOME);
    expect(deploy?.env.CF_ACCESS_CLIENT_SECRET).toBeUndefined();
    // An app-directory .env must not be able to redirect the API or replace the account.
    for (const { args } of cli.calls) expect(args[args.indexOf("--env-file") + 1]).toBe(devNull);
  });

  it("refuses a stale digest with exit 3 before any network, build, migration, or deploy call", async ({
    cli,
  }) => {
    const wrong = await cli.apply(STALE_DIGEST);
    expectExit(wrong, 3);
    expect(wrong.stderr).toContain("plan_digest_mismatch");

    // A digest that was valid until a migration's content changed is just as stale.
    const { planDigest } = await cli.plan();
    cli.write(
      "apps/portal/migrations/0001_init.sql",
      "CREATE TABLE items (id TEXT PRIMARY KEY, extra TEXT);\n",
    );
    await cli.commit("change migration");
    expectExit(await cli.apply(planDigest), 3);

    expect(cli.events).toEqual([]);
    expect(cli.receipt()).toBeNull();
  });

  it("refuses a dirty working tree", async ({ cli }) => {
    cli.write("apps/portal/untracked.ts", "export {};\n");
    const res = await cli.planAndApply();
    expectExit(res, 3);
    expect(res.stderr).toContain("dirty_tree");
    expect(cli.calls).toEqual([]);
  });

  it("stops when the build changes what was planned", async ({ cli }) => {
    await cli.addBuildScript(
      'import { writeFileSync } from "node:fs";\nwriteFileSync("migrations/0002.sql", "DROP TABLE items;");\n',
    );
    const res = await cli.planAndApply();
    expectExit(res, 3);
    expect(res.stderr).toContain("plan_changed_during_build");
    expect(cli.wranglerCommands()).toEqual(FULL_PIPELINE.slice(0, 2));
  });

  it("--dry-run runs every check but builds, migrates, deploys, and records nothing", async ({ cli }) => {
    const res = await cli.planAndApply("--dry-run");
    expectExit(res, 0);
    expect(JSON.parse(res.stdout)).toMatchObject({ dryRun: true, applied: false });
    expect(cli.events.some((e) => e.includes("/access/apps/"))).toBe(true);
    expect(cli.calls).toEqual([]);
    expect(cli.receipt()).toBeNull();
  });

  it("rejects a misspelled --dry-run instead of deploying", async ({ cli }) => {
    const res = await cli.planAndApply("--dryrun");
    expectExit(res, 7);
    expect(cli.events).toEqual([]);
  });

  it.for<[string, (cli: CliHarness) => unknown, number, string]>([
    ["a second visible account", (cli) => cli.state.accounts.push(OTHER_ACCOUNT_ID), 3, "token_guard_failed"],
    [
      "a Worker that enforces another app's AUD",
      (cli) => {
        cli.state.workerAud = `${"0".repeat(62)}ff`;
      },
      3,
      "ownership_failed",
    ],
    [
      "a Worker with no ownership evidence",
      (cli) => {
        cli.state.workerAud = null;
      },
      3,
      "ownership_failed",
    ],
    [
      "a missing Access app",
      (cli) => {
        cli.state.accessApp = null;
      },
      3,
      "ownership_failed",
    ],
    [
      "an everyone policy",
      (cli) => {
        cli.state.accessApp = {
          ...cli.state.accessApp,
          policies: [{ decision: "allow", include: [{ everyone: {} }] }],
        };
      },
      5,
      "access_policy_mismatch",
    ],
    [
      "an unreadable ownership endpoint",
      (cli) => cli.state.failApiPaths.push("/deployments"),
      8,
      "cloudflare_api_error",
    ],
  ])("refuses %s before running any command", async ([_name, arrange, status, code], { cli }) => {
    arrange(cli);
    const res = await cli.planAndApply();
    expect(res.stderr).toContain(code);
    expectExit(res, status);
    expect(cli.calls).toEqual([]);
    expect(cli.receipt()).toBeNull();
  });

  it("refuses another account, missing smoke credentials, and configs that escape the checks", async ({
    cli,
  }) => {
    const { planDigest } = await cli.plan();
    const args = ["apply", cli.manifestPath, "--app", "portal", "--digest", planDigest];
    const otherAccount = await cli.run([...args, "--account", OTHER_ACCOUNT_ID]);
    expectExit(otherAccount, 3);
    expect(otherAccount.stderr).toContain("account_mismatch");

    const noSmoke = await cli.run([...args, "--account", ACCOUNT_ID], { CF_ACCESS_CLIENT_SECRET: "" });
    expectExit(noSmoke, 2);
    expect(noSmoke.stderr).toContain("missing_smoke_credentials");

    cli.writeWranglerConfig({ name: "someone-elses-worker" });
    await cli.commit("rename worker in config only");
    expect((await cli.planAndApply()).stderr).toContain("worker_name_mismatch");

    cli.writeWranglerConfig({ build: { command: "env > leaked" } });
    await cli.commit("credentialed build");
    expect((await cli.planAndApply()).stderr).toContain("credentialed_build_refused");
    expect(cli.calls).toEqual([]);
  });

  it("blocks a destructive migration unless --allow-one-way is given", async ({ cli }) => {
    cli.write("apps/portal/migrations/0002_drop.sql", "DROP TABLE items;\n");
    await cli.commit("destructive migration");
    const blocked = await cli.planAndApply();
    expectExit(blocked, 3);
    expect(blocked.stderr).toContain("one-way-sql");
    expect(cli.calls).toEqual([]);

    expectExit(await cli.planAndApply("--allow-one-way"), 0);
    expect(cli.receipt()?.migrationRisk).toBe("one-way-sql");
  });

  it("blocks rollback after a one-way migration runs and deploy fails", async ({ cli }) => {
    expectExit(await cli.planAndApply(), 0);
    cli.write("apps/portal/migrations/0002_drop.sql", "DROP TABLE items;\n");
    await cli.commit("one-way drop");
    cli.state.deployFails = true;
    const failed = await cli.planAndApply("--allow-one-way");
    expectExit(failed, 8);
    expect(failed.stderr).toContain("deploy_failed");

    const rollback = await cli.run([
      "rollback",
      cli.manifestPath,
      "--app",
      "portal",
      "--dry-run",
      "--output",
      "json",
    ]);
    expectExit(rollback, 3);
    expect(rollback.stderr).toContain("rollback_blocked");

    const doc = await cli.run(["doctor", cli.manifestPath, "--live", "--output", "json"]);
    expectExit(doc, 5);
    expect(doc.stdout).toContain("migration_barrier_pending");
  });

  it("rejects Wrangler route and exposure violations before running any command", async ({ cli }) => {
    for (const extra of [
      { routes: [{ pattern: "other.acme.example.com", custom_domain: true }] },
      { workers_dev: true },
      { preview_urls: true },
    ]) {
      cli.writeWranglerConfig(extra);
      await cli.commit("invalid route or exposure");
      const res = await cli.planAndApply();
      expectExit(res, 3);
      expect(res.stderr).toContain("wrangler_route_mismatch");
      expect(cli.calls).toEqual([]);
    }
  });

  it("refuses custom migrations_pattern even with --allow-one-way", async ({ cli }) => {
    cli.writeWranglerConfig({
      d1_databases: [
        {
          binding: "DB",
          database_name: "acme-portal-db",
          database_id: "local",
          migrations_pattern: "**/*.sql",
        },
      ],
    });
    await cli.commit("custom migration pattern");
    const plan = await cli.plan();
    expect(plan.migrationRisk).toBe("one-way-unknown");
    const res = await cli.apply(plan.planDigest, "--allow-one-way");
    expectExit(res, 3);
    expect(res.stderr).toContain("migration_discovery_incomplete");
    expect(cli.calls).toEqual([]);
  });

  it("detects a deleted Durable Object class against the last receipt's config snapshot", async ({ cli }) => {
    const counter = { name: "COUNTER", class_name: "Counter" };
    const v1 = { tag: "v1", new_sqlite_classes: ["Counter"] };
    cli.writeWranglerConfig({ durable_objects: { bindings: [counter] }, migrations: [v1] });
    await cli.commit("add durable object");
    expectExit(await cli.planAndApply("--allow-one-way"), 0);
    expect((await cli.plan()).migrationRisk).toBe("none");

    cli.writeWranglerConfig({ migrations: [v1] });
    await cli.commit("drop the binding");
    const { migrationRisk, migrationReasons } = await cli.plan();
    expect(migrationRisk).toBe("one-way-do");
    expect(migrationReasons.join()).toContain("class_name");
  });
});

describe.concurrent("compiled binary: smoke failure recovery", () => {
  it("rolls the code back and records the version Cloudflare reports live", async ({ cli }) => {
    cli.state.brokenVersions["version-2"] = 500;
    const res = await cli.planAndApply();
    expectExit(res, 5);
    expect(res.stderr).toContain("smoke_failed");
    expect(cli.wranglerCommands()).toEqual([
      ...FULL_PIPELINE,
      "rollback version-1 --name acme-portal --message gateapp rollback --yes",
    ]);
    expect(cli.state.versions[0]).toBe("version-1");
    expect(cli.receipt()).toMatchObject({
      smokePassed: false,
      rolledBack: true,
      rollbackError: null,
      deployedVersion: "version-1",
      d1Restored: false,
    });
  });

  it("records a failed rollback as failed, with the broken version still live", async ({ cli }) => {
    cli.state.brokenVersions["version-2"] = 500;
    cli.state.rollbackFails = true;
    expectExit(await cli.planAndApply(), 5);
    expect(cli.receipt()).toMatchObject({
      smokePassed: false,
      rolledBack: false,
      deployedVersion: "version-2",
    });
    expect(cli.receipt()?.rollbackError).toContain("stub rollback refused");
  });

  it("treats a dropped connection as a smoke failure and still recovers", async ({ cli }) => {
    cli.state.brokenVersions["version-2"] = "drop-connection";
    expectExit(await cli.planAndApply(), 5);
    expect(cli.receipt()).toMatchObject({ rolledBack: true, deployedVersion: "version-1" });
    expect(cli.receipt()?.smokeError).toContain("smoke request failed");
  });

  it("does not roll back across a one-way migration", async ({ cli }) => {
    cli.write("apps/portal/migrations/0002_drop.sql", "DROP TABLE items;\n");
    await cli.commit("destructive migration");
    cli.state.brokenVersions["version-2"] = 500;
    expectExit(await cli.planAndApply("--allow-one-way"), 5);
    expect(cli.wranglerCommands()).toEqual(FULL_PIPELINE);
    expect(cli.receipt()).toMatchObject({ rolledBack: false, deployedVersion: "version-2" });
    expect(cli.receipt()?.rollbackError).toContain("one-way");
  });
});

describe.concurrent("compiled binary: rollback", () => {
  const rollback = (cli: CliHarness, ...extra: string[]) =>
    cli.run(["rollback", cli.manifestPath, "--app", "portal", "--output", "json", ...extra]);

  it("authorizes with --dry-run, executes without it, and refuses to repeat", async ({ cli }) => {
    expectExit(await cli.planAndApply(), 0);
    const before = cli.calls.length;

    const dry = await rollback(cli, "--dry-run");
    expect(JSON.parse(dry.stdout)).toMatchObject({ executed: false, targetVersion: "version-1" });
    expect(cli.calls).toHaveLength(before);

    const real = await rollback(cli);
    expectExit(real, 0);
    expect(JSON.parse(real.stdout)).toMatchObject({ executed: true, fromVersion: "version-2" });
    expect(cli.state.versions[0]).toBe("version-1");
    expect(cli.receipt()).toMatchObject({ rolledBack: true, deployedVersion: "version-1" });

    const again = await rollback(cli);
    expectExit(again, 3);
    expect(again.stderr).toContain("no_previous_version");
  });

  it("refuses without a trustworthy receipt and ignores an operator-supplied risk", async ({ cli }) => {
    expect((await rollback(cli)).stderr).toContain("receipt_missing");
    expect((await rollback(cli, "--migration-risk", "none")).stderr).toContain("unknown_flag");

    cli.write(".instance/receipts/portal.json", '{ "deployedVersion": "version-1" }');
    const corrupt = await rollback(cli);
    expectExit(corrupt, 3);
    expect(corrupt.stderr).toContain("receipt_corrupt");
    expect(cli.calls).toEqual([]);
  });

  it.for(["one-way-do", "one-way-sql", "one-way-unknown"])(
    "refuses a %s receipt",
    async (migrationRisk, { cli }) => {
      expectExit(await cli.planAndApply(), 0);
      const before = cli.calls.length;
      cli.write(".instance/receipts/portal.json", JSON.stringify({ ...cli.receipt(), migrationRisk }));
      const res = await rollback(cli);
      expectExit(res, 3);
      expect(res.stderr).toContain("rollback_blocked");
      expect(cli.calls).toHaveLength(before);
    },
  );

  it("refuses when something else was deployed after the receipt, and reports a failed rollback", async ({
    cli,
  }) => {
    expectExit(await cli.planAndApply(), 0);
    cli.state.versions.unshift("version-from-elsewhere");
    expect((await rollback(cli)).stderr).toContain("receipt_stale");

    cli.state.versions.shift();
    cli.state.rollbackFails = true;
    const failed = await rollback(cli);
    expectExit(failed, 8);
    expect(cli.receipt()).toMatchObject({ rolledBack: false, deployedVersion: "version-2" });
  });
});

describe.concurrent("compiled binary: doctor", () => {
  const doctor = (cli: CliHarness, ...extra: string[]) =>
    cli.run(["doctor", cli.manifestPath, "--output", "json", ...extra]);

  it("makes no health claim without --live", async ({ cli }) => {
    const res = await doctor(cli);
    expectExit(res, 0);
    const report = JSON.parse(res.stdout);
    expect(report).toMatchObject({ mode: "static-only", liveHealth: "uncollected" });
    expect(report).not.toHaveProperty("ok");
    expect(cli.events).toEqual([]);
  });

  it("reports healthy only from collected live evidence, then flags drift and missing evidence", async ({
    cli,
  }) => {
    expectExit(await cli.planAndApply(), 0);
    const healthy = await doctor(cli, "--live");
    expect(JSON.parse(healthy.stdout)).toMatchObject({
      ok: true,
      mode: "live",
      reports: [{ appId: "portal", status: "healthy", findings: [] }],
    });
    expectExit(healthy, 0);
    for (const path of ["/", "/healthz", "/favicon.ico"]) expect(cli.events).toContain(`app anon ${path}`);

    cli.state.openPaths.push("/favicon.ico");
    cli.state.workersDevEnabled = true;
    const drift = await doctor(cli, "--live");
    expectExit(drift, 5);
    expect(drift.stdout).toContain("anonymous_bypass");
    expect(drift.stdout).toContain("workers_dev_enabled");

    cli.state.openPaths = [];
    cli.state.workersDevEnabled = false;
    cli.state.failApiPaths.push("/deployments");
    const unknown = await doctor(cli, "--live");
    expectExit(unknown, 5);
    const [report] = JSON.parse(unknown.stdout).reports;
    expect(report.status).toBe("unknown");
    expect(report.findings.map((f: { code: string }) => f.code)).toEqual([
      "live_version_uncollected",
      "gate_version_uncollected",
    ]);
  });

  it("rejects a revoked or over-scoped token", async ({ cli }) => {
    expect(
      (await cli.run(["doctor", cli.manifestPath, "--live"], { CLOUDFLARE_API_TOKEN: "revoked" })).status,
    ).toBe(3);
    cli.state.accounts.push(OTHER_ACCOUNT_ID);
    expectExit(await doctor(cli, "--live"), 3);
  });

  it("isolates a corrupt receipt as unknown instead of aborting doctor", async ({ cli }) => {
    cli.write(".instance/receipts/portal.json", "{not-json");
    const res = await doctor(cli, "--live");
    expectExit(res, 5);
    const [report] = JSON.parse(res.stdout).reports;
    expect(report.status).toBe("unknown");
    expect(report.findings.map((f: { code: string }) => f.code)).toContain("receipt_invalid");
  });
});

describe.concurrent("documented commands", () => {
  it("runs the binary at the path the README gives", async ({ cli }) => {
    const readme = readFileSync(join(ROOT, "README.md"), "utf8");
    const command = /^node (\S+\/bin\.js) validate (\S+)$/m.exec(readme);
    expect(command?.[1] && resolve(ROOT, command[1])).toBe(BIN);
    const res = await cli.run(["validate", resolve(ROOT, command?.[2] ?? "")]);
    expect(res.stdout).toContain("VALID");
    expectExit(res, 0);
  });
});
