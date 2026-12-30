import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initialReleaseState, transitionRelease } from "../../../../formal/release-lifecycle.js";
import { initialSetupState, transitionSetup } from "../../../../formal/setup-ownership.js";
import { CliError, EXIT_CODES } from "../exit-codes.js";
import {
  classifyMigrations,
  computePlanDigest,
  type FetchLike,
  type LiveAccessApp,
  type SqlMigrationFile,
  verifyAccessPolicy,
  verifySingleAccountToken,
} from "../guard.js";
import { findApp, loadManifestFile } from "../manifest.js";
import { formatOutput, getBoolFlag, getStringFlag, type ParsedArgs } from "../output.js";

export interface CommandRunResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

export interface ApplyReceipt {
  readonly appId: string;
  readonly workerName: string;
  readonly hostname: string;
  readonly accountId: string;
  readonly commitSha: string;
  readonly planDigest: string;
  readonly deployedVersion: string;
  readonly previousVersion: string | null;
  readonly migrationRisk: string;
  readonly d1Bookmark: string | null;
  readonly d1Restored: false;
  readonly rolledBack: boolean;
  readonly smokePassed: boolean;
  readonly appliedAt: string;
}

export interface ApplyDependencies {
  readonly fetchFn: FetchLike;
  readonly apiToken: string;
  readonly commitSha: string;
  readonly cleanTree: boolean;
  readonly sqlFiles: readonly SqlMigrationFile[];
  readonly wranglerConfigDiff: string;
  readonly liveAccessApp: LiveAccessApp;
  readonly expectedSubdomain?: string;
  readonly previousVersion?: string | null;
  readonly targetOwned?: boolean;
  readonly receiptDir?: string;
  readonly captureD1Bookmark: (dbName: string) => Promise<string>;
  readonly runBuild: (appDir: string, env: Record<string, string>) => Promise<CommandRunResult>;
  readonly runMigrations: (dbName: string, env: Record<string, string>) => Promise<CommandRunResult>;
  readonly runDeploy: (
    appDir: string,
    env: Record<string, string>,
  ) => Promise<{ ok: boolean; version: string }>;
  readonly runRollback: (
    appDir: string,
    version: string,
    env: Record<string, string>,
  ) => Promise<CommandRunResult>;
  readonly smokeCheck: (url: string, authenticated: boolean) => Promise<number>;
}

export async function executeApply(
  options: {
    readonly manifestPath: string;
    readonly appId: string;
    readonly expectedPlanDigest: string;
    readonly allowOneWay?: boolean;
  },
  deps: ApplyDependencies,
): Promise<ApplyReceipt> {
  const manifest = loadManifestFile(options.manifestPath);
  const app = findApp(manifest, options.appId);
  const workerName = app.workerName ?? app.id;
  const migration = classifyMigrations(deps.sqlFiles, deps.wranglerConfigDiff);
  const isGated = app.kind === "worker" || app.kind === "gated-static";

  let rel = initialReleaseState({
    hasD1: Boolean(app.hasD1),
    migrationRisk: migration.risk,
    allowOneWay: Boolean(options.allowOneWay),
  });
  let step = transitionRelease(rel, { type: "plan" });
  if (!step.ok) throw new CliError("state_error", step.reason, EXIT_CODES.DRIFT);
  rel = step.state;

  // 1. Clean tree + recompute plan digest
  const computedDigest = computePlanDigest({
    commitSha: deps.commitSha,
    cleanTree: deps.cleanTree,
    accountId: manifest.accountId,
    appId: app.id,
    workerName,
    hostname: app.hostname,
    accessAud: app.accessAud ?? "",
    pendingMigrations: deps.sqlFiles.map((f) => f.name).sort(),
    migrationRisk: migration.risk,
  });

  const digestMatches = computedDigest === options.expectedPlanDigest;
  step = transitionRelease(rel, {
    type: "verify_preconditions",
    cleanTree: deps.cleanTree,
    digestMatched: digestMatches,
  });
  if (!step.ok) {
    throw new CliError(
      deps.cleanTree ? "plan_digest_mismatch" : "dirty_tree",
      `${step.reason} (expected ${options.expectedPlanDigest}, computed ${computedDigest})`,
      EXIT_CODES.DRIFT,
    );
  }
  rel = step.state;

  // 2. Verify single-account token
  const tokenCheck = await verifySingleAccountToken(deps.apiToken, manifest.accountId, deps.fetchFn);
  step = transitionRelease(rel, {
    type: "verify_token",
    singleAccountVerified: tokenCheck.ok,
  });
  if (!step.ok) {
    throw new CliError("token_guard_failed", tokenCheck.reason ?? step.reason, EXIT_CODES.FORBIDDEN);
  }
  rel = step.state;

  // 3. Setup ownership & gate-before-route Access policy verification
  let setup = initialSetupState();
  let setupStep = transitionSetup(setup, {
    type: "check_ownership",
    targetOwned: deps.targetOwned ?? true,
  });
  if (!setupStep.ok) {
    throw new CliError("ownership_failed", setupStep.reason, EXIT_CODES.FORBIDDEN);
  }
  setup = setupStep.state;

  let policyOk = true;
  let policyViolations: string[] = [];
  if (isGated) {
    setupStep = transitionSetup(setup, {
      type: "configure_access",
      appCreated: Boolean(deps.liveAccessApp?.id),
    });
    if (!setupStep.ok) {
      throw new CliError("access_app_missing", setupStep.reason, EXIT_CODES.DRIFT);
    }
    setup = setupStep.state;

    const policyCheck = verifyAccessPolicy(app, manifest, deps.liveAccessApp, deps.expectedSubdomain);
    policyOk = policyCheck.ok;
    policyViolations = policyCheck.violations;

    setupStep = transitionSetup(setup, {
      type: "verify_access",
      audMatches: deps.liveAccessApp.aud === app.accessAud,
      policyMatches: policyCheck.ok,
    });
    if (!setupStep.ok) {
      step = transitionRelease(rel, { type: "verify_policy", accessPolicyVerified: false });
      throw new CliError(
        "access_policy_mismatch",
        `Access policy check failed before deploy: ${policyViolations.join("; ")}`,
        EXIT_CODES.DRIFT,
        policyViolations,
      );
    }
    setup = setupStep.state;
  }

  step = transitionRelease(rel, { type: "verify_policy", accessPolicyVerified: policyOk });
  if (!step.ok) {
    throw new CliError("access_policy_mismatch", step.reason, EXIT_CODES.DRIFT);
  }
  rel = step.state;

  // 4. D1 Time-Travel bookmark before deploy
  let d1Bookmark: string | null = null;
  if (app.hasD1 && app.d1DatabaseName) {
    d1Bookmark = await deps.captureD1Bookmark(app.d1DatabaseName);
    step = transitionRelease(rel, { type: "capture_bookmark" });
    if (!step.ok) throw new CliError("bookmark_error", step.reason, EXIT_CODES.DRIFT);
    rel = step.state;
  }

  // Enforce one-way migration opt-in BEFORE mutating anything
  const appDir = app.dir ?? ".";
  const dryDeployCheck = transitionRelease(rel, { type: "deploy", version: "pending" });
  if (!dryDeployCheck.ok) {
    throw new CliError("one_way_blocked", dryDeployCheck.reason, EXIT_CODES.FORBIDDEN);
  }

  // 5. Build in credential-free env
  const cleanBuildEnv: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    NODE_ENV: "production",
  };
  const buildResult = await deps.runBuild(appDir, cleanBuildEnv);
  if (!buildResult.ok) {
    throw new CliError("build_failed", `Build failed: ${buildResult.stderr}`, EXIT_CODES.DRIFT);
  }

  // 6. Deploy & additive D1 migrations in clean temp HOME env
  const tempHome = mkdtempSync(join(tmpdir(), "appsgate-wrangler-"));
  let deployResult: { ok: boolean; version: string };
  try {
    const wranglerEnv: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      HOME: tempHome,
      CLOUDFLARE_API_TOKEN: deps.apiToken,
      CLOUDFLARE_ACCOUNT_ID: manifest.accountId,
      WRANGLER_SEND_METRICS: "false",
    };

    if (app.hasD1 && app.d1DatabaseName && deps.sqlFiles.length > 0) {
      const migResult = await deps.runMigrations(app.d1DatabaseName, wranglerEnv);
      if (!migResult.ok) {
        throw new CliError("migration_failed", `D1 migration failed: ${migResult.stderr}`, EXIT_CODES.DRIFT);
      }
    }

    deployResult = await deps.runDeploy(appDir, wranglerEnv);
    if (!deployResult.ok) {
      throw new CliError("deploy_failed", "Wrangler deploy failed", EXIT_CODES.NETWORK);
    }

    if (isGated) {
      setupStep = transitionSetup(setup, { type: "activate_route" });
      if (!setupStep.ok) {
        throw new CliError("route_guard_failed", setupStep.reason, EXIT_CODES.DRIFT);
      }
      setup = setupStep.state;
    }

    step = transitionRelease(rel, { type: "deploy", version: deployResult.version });
    if (!step.ok) throw new CliError("deploy_state_error", step.reason, EXIT_CODES.DRIFT);
    rel = step.state;

    // 7. Unauthenticated + authenticated smoke checks
    const url = `https://${app.hostname}${app.healthPath ?? "/"}`;
    const unauthStatus = await deps.smokeCheck(url, false);
    const authStatus = await deps.smokeCheck(url, true);
    const unauthOk = isGated
      ? unauthStatus === 302 || unauthStatus === 401 || unauthStatus === 403
      : unauthStatus === 200;
    const authOk = authStatus === 200;
    const smokePassed = unauthOk && authOk;

    step = transitionRelease(rel, { type: "smoke_result", passed: smokePassed });
    if (!step.ok) throw new CliError("smoke_state_error", step.reason, EXIT_CODES.DRIFT);
    rel = step.state;

    let rolledBack = false;
    let finalVersion = deployResult.version;
    if (!smokePassed) {
      const previousVersion = deps.previousVersion ?? null;
      if (previousVersion) {
        const rbStep = transitionRelease(rel, {
          type: "rollback",
          targetVersion: previousVersion,
          crossesOneWay: migration.risk === "one-way-do" || migration.risk === "one-way-sql",
        });
        if (rbStep.ok) {
          await deps.runRollback(appDir, previousVersion, wranglerEnv);
          rolledBack = true;
          finalVersion = previousVersion;
          rel = rbStep.state;
        }
      }
    } else {
      const receiptStep = transitionRelease(rel, { type: "write_receipt" });
      if (receiptStep.ok) {
        rel = receiptStep.state;
      }
    }

    const receipt: ApplyReceipt = {
      appId: app.id,
      workerName,
      hostname: app.hostname,
      accountId: manifest.accountId,
      commitSha: deps.commitSha,
      planDigest: computedDigest,
      deployedVersion: finalVersion,
      previousVersion: deps.previousVersion ?? null,
      migrationRisk: migration.risk,
      d1Bookmark,
      d1Restored: false,
      rolledBack,
      smokePassed,
      appliedAt: new Date().toISOString(),
    };

    const receiptDir = deps.receiptDir ?? join(".instance", "receipts");
    mkdirSync(receiptDir, { recursive: true });
    writeFileSync(join(receiptDir, `${app.id}.json`), `${JSON.stringify(receipt, null, 2)}\n`, "utf8");

    if (!smokePassed) {
      throw new CliError(
        "smoke_failed",
        `Smoke check failed (unauth=${unauthStatus}, auth=${authStatus}); rolledBack=${rolledBack}, d1Restored=false`,
        EXIT_CODES.DRIFT,
        receipt,
      );
    }

    return receipt;
  } finally {
    rmSync(tempHome, { recursive: true, force: true });
  }
}

export async function runApply(args: ParsedArgs): Promise<{ exitCode: number; stdout: string }> {
  const manifestPath = args.positionals[0];
  const appId = getStringFlag(args, "app");
  const expectedPlanDigest = getStringFlag(args, "plan-digest");
  const allowOneWay = getBoolFlag(args, "allow-one-way");

  if (!manifestPath || !appId || !expectedPlanDigest) {
    throw new CliError(
      "missing_args",
      "Usage: appsgate apply <manifest> --app <appId> --plan-digest <sha256> [--allow-one-way]",
      EXIT_CODES.BAD_ARGS,
    );
  }

  const apiToken = process.env.CLOUDFLARE_API_TOKEN;
  if (!apiToken) {
    throw new CliError(
      "missing_token",
      "CLOUDFLARE_API_TOKEN environment variable is required",
      EXIT_CODES.AUTH,
    );
  }

  const manifest = loadManifestFile(manifestPath);
  const app = findApp(manifest, appId);
  const tokenCheck = await verifySingleAccountToken(apiToken, manifest.accountId, fetch);
  if (!tokenCheck.ok) {
    throw new CliError("token_guard_failed", tokenCheck.reason ?? "Token guard failed", EXIT_CODES.FORBIDDEN);
  }

  const liveRes = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${manifest.accountId}/access/apps/${app.accessAppId ?? ""}`,
    {
      headers: { Authorization: `Bearer ${apiToken}`, Accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    },
  ).catch(() => null);

  if (!liveRes?.ok) {
    throw new CliError(
      "access_fetch_failed",
      `Failed to fetch live Access app for ${app.id}`,
      EXIT_CODES.NETWORK,
    );
  }

  const body = (await liveRes.json()) as { result?: LiveAccessApp };
  if (!body.result) {
    throw new CliError("access_app_missing", `Access app missing for ${app.id}`, EXIT_CODES.DRIFT);
  }
  const policyCheck = verifyAccessPolicy(app, manifest, body.result);
  if (!policyCheck.ok) {
    throw new CliError(
      "access_policy_mismatch",
      `Access policy check failed: ${policyCheck.violations.join("; ")}`,
      EXIT_CODES.DRIFT,
      policyCheck.violations,
    );
  }

  return {
    exitCode: EXIT_CODES.OK,
    stdout: formatOutput(
      args.output,
      {
        ok: true,
        appId,
        accountId: manifest.accountId,
        planDigest: expectedPlanDigest,
        allowOneWay,
        policyVerified: true,
      },
      [`READY  ${app.id} passed pre-apply token & Access policy check.`],
    ),
  };
}
