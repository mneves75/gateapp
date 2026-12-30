import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  checkReleaseInvariants,
  initialReleaseState,
  type MigrationRisk,
  type ReleaseState,
  transitionRelease,
} from "../formal/release-lifecycle.js";
import {
  type ApplyDependencies,
  type ApplyReceipt,
  buildPlan,
  CliError,
  executeApply,
  executeRollback,
  type LiveEvidence,
  type PlanContext,
  readMigrationBarrier,
  readReceipt,
  verifyRollbackAllowed,
  writeReceipt,
} from "../packages/cli/src/index.js";
import { firstApp, makeFleet, makeLiveAccessApp, OTHER_ACCOUNT_ID } from "./helpers/fleet.js";

const fleet = makeFleet();
const ok = async () => ({ ok: true, stdout: "", stderr: "" });

function planContext(overrides: Partial<PlanContext> = {}): PlanContext {
  return {
    commitSha: "deadbeef",
    cleanTree: true,
    sqlFiles: [],
    migrations: [],
    wranglerConfigDigest: null,
    wranglerConfigDiff: "",
    durableObjects: { classes: [], migrations: [], exports: {} },
    unknownReasons: [],
    ...overrides,
  };
}

function setup(context: PlanContext = planContext()) {
  const dir = mkdtempSync(join(tmpdir(), "gateapp-release-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const manifestPath = join(dir, "gateapp.fleet.json");
  writeFileSync(manifestPath, JSON.stringify(fleet), "utf8");
  const receiptDir = join(dir, "receipts");
  const log: string[] = [];

  const evidence: LiveEvidence = {
    liveAccessApp: makeLiveAccessApp(fleet),
    previousVersion: "v1",
    workerNotOwnedByAnotherApp: true,
    accessAppVerified: true,
  };
  const deps = (overrides: Partial<ApplyDependencies> = {}): ApplyDependencies => ({
    fetchFn: async () => new Response(JSON.stringify({ success: true, result: [{ id: fleet.accountId }] })),
    apiToken: "test-token",
    collectPlanContext: () => context,
    loadLiveEvidence: async () => evidence,
    receiptDir,
    captureD1Bookmark: async () => "bookmark-123",
    runBuild: async (_dir, env) => {
      log.push("runBuild");
      expect(env.CLOUDFLARE_API_TOKEN).toBeUndefined();
      return ok();
    },
    runMigrations: async () => {
      log.push("runMigrations");
      return ok();
    },
    runDeploy: async (_dir, env) => {
      log.push("runDeploy");
      expect(env.WRANGLER_SEND_METRICS).toBe("false");
      return { ok: true, version: "v2" };
    },
    runRollback: async (_dir, version) => {
      log.push(`runRollback ${version}`);
      return { ok: true, restoredVersion: version };
    },
    smokeCheck: async (_url, authenticated) => (authenticated ? 200 : 302),
    onStep: (step) => log.push(step),
    ...overrides,
  });
  const run = (
    overrides: Partial<ApplyDependencies> = {},
    options: { allowOneWay?: boolean; digest?: string } = {},
  ): Promise<ApplyReceipt> =>
    executeApply(
      {
        manifestPath,
        appId: "portal",
        expectedPlanDigest: options.digest ?? buildPlan(manifestPath, "portal", context).planDigest,
        allowOneWay: options.allowOneWay,
      },
      deps(overrides),
    );
  const receipt = () => readReceipt(receiptDir, firstApp(fleet), fleet);
  return { run, log, evidence, receiptDir, receipt, manifestPath, deps };
}

describe("executeApply", () => {
  it("completes the lifecycle in order and writes a receipt", async () => {
    const { run, log, receiptDir } = setup();
    const receipt = await run();
    expect(receipt.smokePassed).toBe(true);
    expect(receipt.d1Bookmark).toBe("bookmark-123");
    expect(receipt.d1Restored).toBe(false);
    expect(existsSync(join(receiptDir, "portal.json"))).toBe(true);
    expect(log).toEqual([
      "plan",
      "verify_preconditions",
      "verify_token",
      "check_ownership",
      "configure_access",
      "verify_access",
      "verify_policy",
      "capture_bookmark",
      "runBuild",
      "activate_route",
      "runDeploy",
      "deploy",
      "smoke_result",
      "write_receipt",
    ]);
  });

  it("aborts with exit 3 on a stale digest before reading live state or running anything", async () => {
    const { run, log } = setup();
    const loadLiveEvidence = async () => {
      throw new Error("must not read live state");
    };
    const failure = await run({ loadLiveEvidence }, { digest: "bad-digest" }).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(CliError);
    expect(failure).toMatchObject({ code: "plan_digest_mismatch", exitCode: 3 });
    expect(String(failure)).toMatch(/digest/i);
    expect(log).toEqual(["plan"]);
  });

  it("aborts on a multi-account token", async () => {
    const { run, log } = setup();
    const accounts = [{ id: fleet.accountId }, { id: OTHER_ACCOUNT_ID }];
    await expect(
      run({ fetchFn: async () => new Response(JSON.stringify({ success: true, result: accounts })) }),
    ).rejects.toThrow(/1 account/i);
    expect(log).not.toContain("runBuild");
  });

  it("aborts on an Access policy mismatch before the build and deploy", async () => {
    const { run, log, evidence } = setup();
    const liveAccessApp = makeLiveAccessApp(fleet, { aud: "wrong-aud" });
    await expect(run({ loadLiveEvidence: async () => ({ ...evidence, liveAccessApp }) })).rejects.toThrow(
      /Access policy/i,
    );
    expect(log).not.toContain("runBuild");
    expect(log).not.toContain("runDeploy");
  });

  it("never assumes ownership: both facts must be positively true", async () => {
    const { run, log, evidence } = setup();
    const { workerNotOwnedByAnotherApp: _worker, ...withoutWorker } = evidence;
    const { accessAppVerified: _access, ...withoutAccess } = evidence;
    for (const incomplete of [
      { ...evidence, workerNotOwnedByAnotherApp: false },
      { ...evidence, accessAppVerified: false },
      withoutWorker as LiveEvidence,
      withoutAccess as LiveEvidence,
    ]) {
      await expect(run({ loadLiveEvidence: async () => incomplete })).rejects.toThrow(
        /Ownership is not proven/,
      );
    }
    expect(log).not.toContain("check_ownership");
    expect(log).not.toContain("runDeploy");
  });

  it.each<[string, Partial<PlanContext>]>([
    ["Durable Object delete", { wranglerConfigDiff: '{ "deleted_classes": ["OldDO"] }' }],
    ["destructive SQL", { sqlFiles: [{ name: "1.sql", content: "DROP TABLE a;" }] }],
    ["uninspectable input", { unknownReasons: ["unreadable"] }],
  ])("blocks a one-way %s without --allow-one-way", async (_name, context) => {
    const { run, log } = setup(planContext(context));
    await expect(run()).rejects.toThrow(/one-way/i);
    expect(log).not.toContain("runBuild");
    expect((await run({}, { allowOneWay: true })).migrationRisk).toMatch(/^one-way-/);
  });

  it("does not deploy when the build or a migration fails", async () => {
    const { run, log, receipt } = setup(
      planContext({ sqlFiles: [{ name: "1.sql", content: "CREATE TABLE a (id TEXT);" }] }),
    );
    const failed = async () => ({ ok: false, stdout: "", stderr: "boom" });
    await expect(run({ runBuild: failed })).rejects.toThrow(/Build failed: boom/);
    expect(log).not.toContain("runMigrations");
    await expect(run({ runMigrations: failed })).rejects.toThrow(/D1 migration failed: boom/);
    expect(log).not.toContain("runDeploy");
    expect(receipt()).toBeNull();
  });

  it("blocks rollback after a one-way migration succeeds and deploy fails", async () => {
    const oneWay = setup(planContext({ sqlFiles: [{ name: "2.sql", content: "DROP TABLE a;" }] }));
    writeReceipt(oneWay.receiptDir, {
      schemaVersion: 1,
      appId: "portal",
      workerName: "acme-portal",
      hostname: "portal.acme.example.com",
      accountId: fleet.accountId,
      accessAud: firstApp(fleet).accessAud ?? null,
      commitSha: "prev",
      planDigest: "0".repeat(64),
      deployedVersion: "v2",
      previousVersion: "v1",
      migrationRisk: "additive",
      d1DatabaseName: "acme-portal-db",
      migrations: [],
      wranglerConfig: { classes: [], migrations: [], exports: {} },
      gateVersion: "0.1.0",
      d1Bookmark: "bm-1",
      d1Restored: false,
      smokePassed: true,
      smokeError: null,
      rolledBack: false,
      rollbackError: null,
      appliedAt: "2026-01-01T00:00:00.000Z",
    });
    await expect(
      oneWay.run(
        { runDeploy: async () => ({ ok: false, version: "", error: "deploy boom" }) },
        { allowOneWay: true },
      ),
    ).rejects.toThrow(/Deploy failed/);
    expect(readMigrationBarrier(oneWay.receiptDir, firstApp(fleet), fleet)?.migrationRisk).toBe(
      "one-way-sql",
    );
    for (const dryRun of [true, false]) {
      await expect(
        executeRollback(
          { manifestPath: oneWay.manifestPath, appId: "portal", dryRun },
          {
            fetchFn: oneWay.deps().fetchFn,
            apiToken: "test-token",
            receiptDir: oneWay.receiptDir,
            runRollback: async () => ({ ok: true, restoredVersion: "v1" }),
          },
        ),
      ).rejects.toMatchObject({ code: "rollback_blocked" });
    }
    expect(oneWay.log).toContain("runMigrations");
  });

  it("rejects Wrangler route violations and incomplete migration discovery even with --allow-one-way", async () => {
    const badRoutes = setup(planContext({ wranglerRouteViolations: ["workers_dev must be false"] }));
    await expect(badRoutes.run()).rejects.toMatchObject({ code: "wrangler_route_mismatch" });
    expect(badRoutes.log).not.toContain("runBuild");
    expect(badRoutes.log).not.toContain("runDeploy");

    const incomplete = setup(
      planContext({
        unknownReasons: ["custom D1 migrations_pattern is not supported"],
        migrationDiscoveryIncomplete: true,
      }),
    );
    await expect(incomplete.run({}, { allowOneWay: true })).rejects.toMatchObject({
      code: "migration_discovery_incomplete",
    });
    expect(incomplete.log).not.toContain("runBuild");
    expect(incomplete.log).not.toContain("runMigrations");
    expect(incomplete.log).not.toContain("runDeploy");
  });
});

describe("executeApply smoke recovery", () => {
  const brokenSmoke = async (_url: string, authenticated: boolean) => (authenticated ? 500 : 302);

  it("rolls back Worker code without restoring D1", async () => {
    const { run, log, receipt } = setup();
    await expect(run({ smokeCheck: brokenSmoke })).rejects.toThrow(/rolledBack=true, d1Restored=false/i);
    expect(log).toContain("runRollback v1");
    expect(receipt()).toMatchObject({ rolledBack: true, deployedVersion: "v1", rollbackError: null });
  });

  it("fails the smoke check when a gated app answers 200 anonymously", async () => {
    const { run } = setup();
    await expect(run({ smokeCheck: async () => 200 })).rejects.toThrow(/unauth=200/);
  });

  it("recovers when the smoke check throws", async () => {
    const { run, receipt } = setup();
    const smokeCheck = async () => {
      throw new Error("TLS handshake failed");
    };
    await expect(run({ smokeCheck })).rejects.toThrow(/smoke request failed: TLS handshake failed/);
    expect(receipt()).toMatchObject({ rolledBack: true, smokePassed: false, deployedVersion: "v1" });
  });

  it.each<[string, ApplyDependencies["runRollback"], string, string]>([
    [
      "reports failure",
      async () => ({ ok: false, restoredVersion: null, error: "API refused" }),
      "API refused",
      "unknown",
    ],
    [
      "restores another version",
      async () => ({ ok: true, restoredVersion: "v0" }),
      "reported version v0",
      "v0",
    ],
    [
      "reports an unexpected live version on failure",
      async () => ({ ok: false, restoredVersion: "v4", error: "still on v4" }),
      "still on v4",
      "v4",
    ],
    ["throws", () => Promise.reject(new Error("spawn failed")), "spawn failed", "unknown"],
  ])("never records rolledBack when the rollback %s", async (_name, runRollback, error, observed) => {
    const { run, receipt } = setup();
    await expect(run({ smokeCheck: brokenSmoke, runRollback })).rejects.toThrow(/rolledBack=false/);
    expect(receipt()).toMatchObject({
      rolledBack: false,
      deployedVersion: observed,
      previousVersion: null,
      migrationRisk: "one-way-unknown",
      smokePassed: false,
    });
    expect(receipt()?.rollbackError).toContain(error);
  });

  it("invalidates rollback eligibility on unexpected observed version and blocks unknown live version", async () => {
    const { manifestPath, receiptDir, receipt } = setup();
    writeReceipt(receiptDir, {
      schemaVersion: 1,
      appId: "portal",
      workerName: "acme-portal",
      hostname: "portal.acme.example.com",
      accountId: fleet.accountId,
      accessAud: firstApp(fleet).accessAud ?? null,
      commitSha: "abc",
      planDigest: "0".repeat(64),
      deployedVersion: "v3",
      previousVersion: "v2",
      migrationRisk: "additive",
      d1DatabaseName: "acme-portal-db",
      migrations: [],
      wranglerConfig: { classes: [], migrations: [], exports: {} },
      gateVersion: "0.1.0",
      d1Bookmark: null,
      d1Restored: false,
      smokePassed: true,
      smokeError: null,
      rolledBack: false,
      rollbackError: null,
      appliedAt: "2026-01-01T00:00:00.000Z",
    });
    const fetchFn = async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/deployments")) {
        return new Response(
          JSON.stringify({
            success: true,
            result: { deployments: [{ versions: [{ version_id: "v3", percentage: 100 }] }] },
          }),
        );
      }
      return new Response(JSON.stringify({ success: true, result: [{ id: fleet.accountId }] }));
    };
    await expect(
      executeRollback(
        { manifestPath, appId: "portal" },
        {
          fetchFn,
          apiToken: "test-token",
          receiptDir,
          runRollback: async () => ({ ok: false, restoredVersion: "v4", error: "drifted" }),
        },
      ),
    ).rejects.toMatchObject({ code: "rollback_failed" });
    expect(receipt()).toMatchObject({
      deployedVersion: "v4",
      previousVersion: null,
      migrationRisk: "one-way-unknown",
      gateVersion: null,
      rolledBack: false,
    });
    await expect(
      executeRollback(
        { manifestPath, appId: "portal" },
        {
          fetchFn,
          apiToken: "test-token",
          receiptDir,
          runRollback: async () => ({ ok: true, restoredVersion: "v2" }),
        },
      ),
    ).rejects.toMatchObject({ code: "no_previous_version" });

    writeReceipt(receiptDir, { ...(receipt() as ApplyReceipt), deployedVersion: "unknown" });
    await expect(
      executeRollback(
        { manifestPath, appId: "portal" },
        {
          fetchFn,
          apiToken: "test-token",
          receiptDir,
          runRollback: async () => ({ ok: true, restoredVersion: "v2" }),
        },
      ),
    ).rejects.toMatchObject({ code: "receipt_unknown_version" });
  });

  it("records why there was no rollback on a first deploy or across a one-way migration", async () => {
    const first = setup();
    const loadLiveEvidence = async () => ({ ...first.evidence, previousVersion: null });
    await expect(first.run({ smokeCheck: brokenSmoke, loadLiveEvidence })).rejects.toThrow(
      /rolledBack=false/,
    );
    expect(first.receipt()?.rollbackError).toContain("no previous version");

    const oneWay = setup(planContext({ sqlFiles: [{ name: "1.sql", content: "DROP TABLE a;" }] }));
    await expect(oneWay.run({ smokeCheck: brokenSmoke }, { allowOneWay: true })).rejects.toThrow(/one-way/);
    expect(oneWay.log.join()).not.toContain("runRollback");
  });
});

describe("rollback guard", () => {
  it.each<[MigrationRisk, boolean, boolean]>([
    ["none", false, true],
    ["additive", false, true],
    ["none", true, false],
    ["one-way-do", false, false],
    ["one-way-sql", true, false],
    ["one-way-unknown", false, false],
  ])("risk %s, crossesOneWay %s -> allowed %s", (migrationRisk, crossesOneWay, allowed) => {
    const check = verifyRollbackAllowed({
      appId: "portal",
      targetVersion: "v1",
      migrationRisk,
      crossesOneWay,
    });
    expect(check.ok).toBe(allowed);
  });

  it("is enforced by the lifecycle transition itself and reported by its invariant", () => {
    const deployed = (migrationRisk: MigrationRisk): ReleaseState => ({
      ...initialReleaseState({ hasD1: false, migrationRisk, allowOneWay: true }),
      phase: "deployed",
      cleanTree: true,
      digestMatched: true,
      accessPolicyVerified: true,
      deployedVersion: "v2",
    });
    const rollback = { type: "rollback", targetVersion: "v1", crossesOneWay: false } as const;
    expect(transitionRelease(deployed("additive"), rollback).ok).toBe(true);
    for (const risk of ["one-way-do", "one-way-sql", "one-way-unknown"] as const) {
      expect(transitionRelease(deployed(risk), rollback).ok).toBe(false);
    }
    expect(checkReleaseInvariants({ ...deployed("none"), rollbackCrossedOneWay: true })).toEqual([
      "RollbackNeverCrossesOneWay",
    ]);
  });
});
