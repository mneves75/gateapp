import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  initialReleaseState,
  isOneWayRisk,
  type MigrationRisk,
  type ReleaseEvent,
  type ReleaseState,
  transitionRelease,
} from "../../../../formal/release-lifecycle.js";
import {
  initialSetupState,
  type SetupEvent,
  type SetupState,
  transitionSetup,
} from "../../../../formal/setup-ownership.js";
import { createCloudflareReader } from "../cloudflare.js";
import {
  applyD1Migrations,
  buildApp,
  buildEnv,
  type CommandEnv,
  type CommandRunResult,
  captureD1Bookmark,
  deployWorker,
  type RollbackRunResult,
  readInstalledGateVersion,
  rollbackWorker,
  type WranglerTarget,
  withTempDir,
  wranglerEnv,
} from "../exec.js";
import { CliError, EXIT_CODES, type ExitCode } from "../exit-codes.js";
import {
  type FetchLike,
  type LiveAccessApp,
  verifyAccessPolicy,
  verifySingleAccountToken,
} from "../guard.js";
import {
  type AppSpec,
  type FleetManifest,
  findDeployableApp,
  isGatedApp,
  loadManifestFile,
} from "../manifest.js";
import {
  assertKnownFlags,
  formatOutput,
  getBoolFlag,
  getStringFlag,
  type OutputFormat,
  type ParsedArgs,
} from "../output.js";
import { assessWorkerOwnership } from "../ownership.js";
import {
  type ApplyReceipt,
  clearMigrationBarrier,
  defaultReceiptDir,
  type MigrationBarrier,
  readMigrationBarrier,
  readReceipt,
  writeMigrationBarrier,
  writeReceipt,
} from "../receipt.js";
import { loadWranglerConfig, validateWranglerRoutes } from "../wrangler-config.js";
import { buildPlan, collectPlanContext, type PlanContext, resolveAppDir } from "./plan.js";

export interface LiveEvidence {
  /** Null when the Access app does not exist, or for apps without an Access gate. */
  readonly liveAccessApp: LiveAccessApp | null;
  /** The account's live workers.dev subdomain; required for workers-dev fleets. */
  readonly accountSubdomain?: string;
  readonly previousVersion: string | null;
  /** True only on positive evidence that deploying cannot overwrite another app's Worker. */
  readonly workerNotOwnedByAnotherApp: boolean;
  /** True only when Cloudflare returned the exact Access app the manifest names. */
  readonly accessAppVerified: boolean;
  readonly ownershipEvidence?: string;
}

export interface ApplyDependencies {
  readonly fetchFn: FetchLike;
  readonly apiToken: string;
  /** Called before any network access and again after the build, which must not change the plan. */
  readonly collectPlanContext: () => PlanContext;
  /** Called only after the plan digest and the token's account have been verified. */
  readonly loadLiveEvidence: () => Promise<LiveEvidence>;
  readonly receiptDir: string;
  readonly gateVersion?: () => string | null;
  readonly captureD1Bookmark: (dbName: string, env: CommandEnv) => Promise<string>;
  readonly runBuild: (appDir: string, env: CommandEnv) => Promise<CommandRunResult>;
  readonly runMigrations: (dbName: string, env: CommandEnv) => Promise<CommandRunResult>;
  readonly runDeploy: (
    appDir: string,
    env: CommandEnv,
  ) => Promise<{ ok: boolean; version: string; error?: string }>;
  readonly runRollback: (appDir: string, version: string, env: CommandEnv) => Promise<RollbackRunResult>;
  readonly smokeCheck: (url: string, authenticated: boolean) => Promise<number>;
  /** Receives each verified lifecycle step as it happens. */
  readonly onStep?: (step: ReleaseEvent["type"] | SetupEvent["type"]) => void;
}

export interface ApplyOptions {
  readonly manifestPath: string;
  readonly appId: string;
  readonly expectedPlanDigest: string;
  readonly allowOneWay?: boolean;
}

interface Preflight {
  readonly manifest: FleetManifest;
  readonly app: AppSpec;
  readonly plan: ReturnType<typeof buildPlan>;
  readonly context: PlanContext;
  readonly evidence: LiveEvidence;
  readonly existingBarrier: MigrationBarrier | null;
  readonly effectiveMigrationRisk: MigrationRisk;
  readonly release: ReleaseState;
  readonly setup: SetupState;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function advanceRelease(
  state: ReleaseState,
  event: ReleaseEvent,
  deps: ApplyDependencies,
  failure: { code: string; exit: ExitCode; message?: string; details?: unknown },
): ReleaseState {
  const step = transitionRelease(state, event);
  if (!step.ok) {
    throw new CliError(failure.code, failure.message ?? step.reason, failure.exit, failure.details);
  }
  deps.onStep?.(event.type);
  return step.state;
}

function advanceSetup(
  state: SetupState,
  event: SetupEvent,
  deps: ApplyDependencies,
  failure: { code: string; exit: ExitCode; message?: string; details?: unknown },
): SetupState {
  const step = transitionSetup(state, event);
  if (!step.ok) {
    throw new CliError(failure.code, failure.message ?? step.reason, failure.exit, failure.details);
  }
  deps.onStep?.(event.type);
  return step.state;
}

/**
 * Runs every read-only check of a release: plan digest, token scope, ownership, Access policy, and
 * the one-way opt-in. Makes no change to Cloudflare or to the working tree.
 */
export async function preflightApply(options: ApplyOptions, deps: ApplyDependencies): Promise<Preflight> {
  const manifest = loadManifestFile(options.manifestPath);
  const app = findDeployableApp(manifest, options.appId);
  const context = deps.collectPlanContext();
  const plan = buildPlan(options.manifestPath, options.appId, context);
  const existingBarrier = readMigrationBarrier(deps.receiptDir, app, manifest);
  const effectiveMigrationRisk =
    existingBarrier && isOneWayRisk(existingBarrier.migrationRisk) && !isOneWayRisk(plan.migrationRisk)
      ? existingBarrier.migrationRisk
      : plan.migrationRisk;

  let release = initialReleaseState({
    hasD1: Boolean(app.hasD1),
    migrationRisk: effectiveMigrationRisk,
    allowOneWay: Boolean(options.allowOneWay),
  });
  release = advanceRelease(release, { type: "plan" }, deps, { code: "state_error", exit: EXIT_CODES.DRIFT });

  const digestMatched = plan.planDigest === options.expectedPlanDigest;
  release = advanceRelease(
    release,
    { type: "verify_preconditions", cleanTree: plan.cleanTree, digestMatched },
    deps,
    plan.cleanTree
      ? {
          code: "plan_digest_mismatch",
          exit: EXIT_CODES.FORBIDDEN,
          message: `plan digest mismatch (expected ${options.expectedPlanDigest}, computed ${plan.planDigest})`,
        }
      : { code: "dirty_tree", exit: EXIT_CODES.FORBIDDEN },
  );

  const tokenCheck = await verifySingleAccountToken(deps.apiToken, manifest.accountId, deps.fetchFn);
  release = advanceRelease(release, { type: "verify_token", singleAccountVerified: tokenCheck.ok }, deps, {
    code: "token_guard_failed",
    exit: EXIT_CODES.FORBIDDEN,
    message: tokenCheck.reason,
  });

  if ((context.wranglerRouteViolations?.length ?? 0) > 0) {
    throw new CliError(
      "wrangler_route_mismatch",
      `Wrangler route/exposure config violates manifest for "${app.id}": ${(context.wranglerRouteViolations ?? []).join("; ")}`,
      EXIT_CODES.FORBIDDEN,
      context.wranglerRouteViolations,
    );
  }

  const evidence = await deps.loadLiveEvidence();
  const isGated = isGatedApp(app.kind);
  let setup = advanceSetup(
    initialSetupState(),
    {
      type: "check_ownership",
      targetOwned:
        evidence.workerNotOwnedByAnotherApp === true && (!isGated || evidence.accessAppVerified === true),
    },
    deps,
    {
      code: "ownership_failed",
      exit: EXIT_CODES.FORBIDDEN,
      message: `Ownership is not proven for "${app.id}": ${
        evidence.workerNotOwnedByAnotherApp === true
          ? `Access app ${app.accessAppId ?? ""} was not found in the account`
          : (evidence.ownershipEvidence ?? "no evidence that the Worker belongs to this app")
      }`,
    },
  );

  if (isGated) {
    setup = advanceSetup(
      setup,
      { type: "configure_access", appCreated: Boolean(evidence.liveAccessApp?.id) },
      deps,
      { code: "access_app_missing", exit: EXIT_CODES.DRIFT },
    );
    const policy = verifyAccessPolicy(app, manifest, evidence.liveAccessApp ?? {}, evidence.accountSubdomain);
    setup = advanceSetup(
      setup,
      {
        type: "verify_access",
        audMatches: evidence.liveAccessApp?.aud === app.accessAud,
        policyMatches: policy.ok,
      },
      deps,
      {
        code: "access_policy_mismatch",
        exit: EXIT_CODES.DRIFT,
        message: `Access policy check failed before deploy: ${policy.violations.join("; ")}`,
        details: policy.violations,
      },
    );
  }

  // Ungated apps have no Access policy to verify; gated apps only get here with a verified one.
  release = advanceRelease(
    release,
    { type: "verify_policy", accessPolicyVerified: !isGated || setup.policyVerified },
    deps,
    { code: "access_policy_mismatch", exit: EXIT_CODES.DRIFT },
  );

  if (context.migrationDiscoveryIncomplete === true) {
    throw new CliError(
      "migration_discovery_incomplete",
      `Cannot apply "${app.id}": D1 migration discovery is incomplete (${context.unknownReasons.join("; ")})`,
      EXIT_CODES.FORBIDDEN,
      context.unknownReasons,
    );
  }

  if (isOneWayRisk(plan.migrationRisk) && !options.allowOneWay) {
    throw new CliError(
      "one_way_blocked",
      `one-way migration (${plan.migrationRisk}) requires --allow-one-way: ${plan.migrationReasons.join("; ")}`,
      EXIT_CODES.FORBIDDEN,
      plan.migrationReasons,
    );
  }
  if (existingBarrier && isOneWayRisk(existingBarrier.migrationRisk) && !options.allowOneWay) {
    throw new CliError(
      "one_way_blocked",
      `unresolved one-way migration barrier (${existingBarrier.migrationRisk}) from plan ${existingBarrier.planDigest} requires --allow-one-way`,
      EXIT_CODES.FORBIDDEN,
    );
  }

  return { manifest, app, plan, context, evidence, existingBarrier, effectiveMigrationRisk, release, setup };
}

export async function executeApply(options: ApplyOptions, deps: ApplyDependencies): Promise<ApplyReceipt> {
  const preflight = await preflightApply(options, deps);
  const { manifest, app, plan, context, evidence, effectiveMigrationRisk } = preflight;
  let { release, setup } = preflight;
  const isGated = isGatedApp(app.kind);
  const appDir = resolveAppDir(options.manifestPath, app);
  const d1DatabaseName = app.hasD1 ? (app.d1DatabaseName ?? null) : null;

  // A release that could not be recorded must not start.
  mkdirSync(deps.receiptDir, { recursive: true });

  return await withTempDir("gateapp-wrangler-", async (wranglerHome) => {
    const env = wranglerEnv(wranglerHome, deps.apiToken, manifest.accountId);

    let d1Bookmark: string | null = null;
    if (d1DatabaseName) {
      d1Bookmark = await deps.captureD1Bookmark(d1DatabaseName, env);
      release = advanceRelease(release, { type: "capture_bookmark" }, deps, {
        code: "bookmark_error",
        exit: EXIT_CODES.DRIFT,
      });
    }

    const build = await withTempDir("gateapp-build-home-", (home) => deps.runBuild(appDir, buildEnv(home)));
    if (!build.ok) {
      throw new CliError("build_failed", `Build failed: ${build.stderr || build.stdout}`, EXIT_CODES.DRIFT);
    }
    if (
      buildPlan(options.manifestPath, options.appId, deps.collectPlanContext()).planDigest !== plan.planDigest
    ) {
      throw new CliError(
        "plan_changed_during_build",
        "The build changed the commit, working tree, migrations, or Wrangler config that was planned",
        EXIT_CODES.FORBIDDEN,
      );
    }

    // wrangler deploy opens the route, so the setup model must authorize it first.
    if (isGated) {
      setup = advanceSetup(setup, { type: "activate_route" }, deps, {
        code: "route_guard_failed",
        exit: EXIT_CODES.DRIFT,
      });
    }

    const mayDeploy = transitionRelease(release, { type: "deploy", version: "pending" });
    if (!mayDeploy.ok) {
      throw new CliError("deploy_blocked", mayDeploy.reason, EXIT_CODES.FORBIDDEN);
    }

    if (isOneWayRisk(plan.migrationRisk)) {
      writeMigrationBarrier(deps.receiptDir, {
        schemaVersion: 1,
        appId: app.id,
        workerName: plan.workerName,
        accountId: manifest.accountId,
        d1DatabaseName,
        d1DatabaseId: context.d1DatabaseId ?? null,
        planDigest: plan.planDigest,
        migrationRisk: plan.migrationRisk,
        d1Bookmark,
        migrations: context.sqlFiles.map((file) => file.name),
        createdAt: new Date().toISOString(),
      });
    }

    if (d1DatabaseName && (context.sqlFiles.length > 0 || plan.migrationRisk === "one-way-unknown")) {
      const migrated = await deps.runMigrations(d1DatabaseName, env);
      if (!migrated.ok) {
        throw new CliError("migration_failed", `D1 migration failed: ${migrated.stderr}`, EXIT_CODES.DRIFT);
      }
    }

    const deployed = await deps.runDeploy(appDir, env);
    if (!deployed.ok) {
      throw new CliError(
        "deploy_failed",
        `Deploy failed: ${deployed.error ?? "wrangler deploy failed"}. No receipt was written; run "gateapp doctor --live" to see what is live.`,
        EXIT_CODES.NETWORK,
      );
    }
    release = advanceRelease(release, { type: "deploy", version: deployed.version }, deps, {
      code: "deploy_state_error",
      exit: EXIT_CODES.DRIFT,
    });

    const url = `https://${app.hostname}${app.healthPath ?? "/"}`;
    let unauthStatus: number | null = null;
    let authStatus: number | null = null;
    let smokeError: string | null = null;
    try {
      unauthStatus = await deps.smokeCheck(url, false);
      authStatus = await deps.smokeCheck(url, true);
      const unauthOk = isGated ? [302, 401, 403].includes(unauthStatus) : unauthStatus === 200;
      if (!unauthOk || authStatus !== 200) smokeError = "unexpected HTTP status";
    } catch (err) {
      smokeError = `smoke request failed: ${errorMessage(err)}`;
    }
    const smokePassed = smokeError === null;
    release = advanceRelease(release, { type: "smoke_result", passed: smokePassed }, deps, {
      code: "smoke_state_error",
      exit: EXIT_CODES.DRIFT,
    });

    let rolledBack = false;
    let rollbackAttempted = false;
    let rollbackObservedVersion: string | null = null;
    let rollbackError: string | null = null;
    if (!smokePassed) {
      const target = evidence.previousVersion;
      const authorized = transitionRelease(release, {
        type: "rollback",
        targetVersion: target ?? "none",
        crossesOneWay: isOneWayRisk(effectiveMigrationRisk),
      });
      if (!target) {
        rollbackError = "there is no previous version to roll back to";
      } else if (!authorized.ok) {
        rollbackError = authorized.reason;
      } else {
        rollbackAttempted = true;
        let result: RollbackRunResult;
        try {
          result = await deps.runRollback(appDir, target, env);
        } catch (err) {
          result = { ok: false, restoredVersion: null, error: errorMessage(err) };
        }
        rollbackObservedVersion = result.restoredVersion;
        rolledBack = result.ok && result.restoredVersion === target;
        if (rolledBack) {
          release = authorized.state;
          deps.onStep?.("rollback");
        } else {
          rollbackError =
            result.error ??
            `rollback reported version ${result.restoredVersion ?? "none"}, expected ${target}`;
        }
      }
    }

    const observedUnexpected =
      rollbackAttempted && !rolledBack && rollbackObservedVersion !== deployed.version;
    const deployedVersion =
      rolledBack && evidence.previousVersion
        ? evidence.previousVersion
        : rollbackAttempted
          ? (rollbackObservedVersion ?? "unknown")
          : deployed.version;

    const receipt: ApplyReceipt = {
      schemaVersion: 1,
      appId: app.id,
      workerName: plan.workerName,
      hostname: app.hostname,
      accountId: manifest.accountId,
      accessAud: app.accessAud ?? null,
      commitSha: plan.commitSha,
      planDigest: plan.planDigest,
      deployedVersion,
      previousVersion: observedUnexpected ? null : evidence.previousVersion,
      migrationRisk: observedUnexpected ? "one-way-unknown" : effectiveMigrationRisk,
      d1DatabaseName,
      d1DatabaseId: context.d1DatabaseId ?? null,
      migrations: [...context.migrations],
      wranglerConfig: context.durableObjects,
      gateVersion:
        isGated && !rolledBack && deployedVersion === deployed.version
          ? (deps.gateVersion?.() ?? null)
          : null,
      d1Bookmark,
      d1Restored: false,
      smokePassed,
      smokeError,
      rolledBack,
      rollbackError,
      appliedAt: new Date().toISOString(),
    };
    writeReceipt(deps.receiptDir, receipt);
    clearMigrationBarrier(deps.receiptDir, app.id);

    if (!smokePassed) {
      throw new CliError(
        "smoke_failed",
        `Smoke check failed (${smokeError}; unauth=${unauthStatus}, auth=${authStatus}); rolledBack=${rolledBack}${
          rollbackError ? ` (${rollbackError})` : ""
        }, d1Restored=false`,
        EXIT_CODES.DRIFT,
        receipt,
      );
    }
    advanceRelease(release, { type: "write_receipt" }, deps, {
      code: "receipt_state_error",
      exit: EXIT_CODES.DRIFT,
    });
    return receipt;
  });
}

/** Headers that let the authenticated smoke check through Access, or null when none are configured. */
function smokeCredentials(): Record<string, string> | null {
  const { CF_ACCESS_CLIENT_ID: id, CF_ACCESS_CLIENT_SECRET: secret, CF_ACCESS_TOKEN: token } = process.env;
  if (id && secret) return { "CF-Access-Client-Id": id, "CF-Access-Client-Secret": secret };
  if (token) return { "cf-access-token": token };
  return null;
}

function createDefaultDependencies(
  manifestPath: string,
  manifest: FleetManifest,
  app: AppSpec,
  apiToken: string,
  output: OutputFormat,
): ApplyDependencies {
  const appDir = resolveAppDir(manifestPath, app);
  const fleetRoot = dirname(resolve(manifestPath));
  const receiptDir = defaultReceiptDir(manifestPath);
  const workerName = app.workerName ?? app.id;
  const isGated = isGatedApp(app.kind);
  const reader = createCloudflareReader(fetch, apiToken, manifest.accountId);

  const target = (): WranglerTarget => {
    const config = loadWranglerConfig(appDir);
    if (!config) {
      throw new CliError("wrangler_config_missing", `No Wrangler config in ${appDir}`, EXIT_CODES.NOT_FOUND);
    }
    // Ownership was proven for the manifest's Worker name, so Wrangler must deploy to that name.
    if (config.name !== workerName) {
      throw new CliError(
        "worker_name_mismatch",
        `${config.path} deploys "${config.name ?? ""}", but the manifest names "${workerName}"`,
        EXIT_CODES.FORBIDDEN,
      );
    }
    // Wrangler runs build.command during deploy, where the API token is in the environment.
    if (config.buildCommand) {
      throw new CliError(
        "credentialed_build_refused",
        `${config.path} sets build.command, which would run with the API token; use the package.json "build" script`,
        EXIT_CODES.FORBIDDEN,
      );
    }
    const routeViolations = validateWranglerRoutes(config, app, manifest);
    if (routeViolations.length > 0) {
      throw new CliError(
        "wrangler_route_mismatch",
        `Wrangler route/exposure config violates manifest for "${app.id}": ${routeViolations.join("; ")}`,
        EXIT_CODES.FORBIDDEN,
        routeViolations,
      );
    }
    return { appDir, fleetRoot, configPath: config.path, workerName };
  };

  return {
    fetchFn: fetch,
    apiToken,
    receiptDir,
    collectPlanContext: () => collectPlanContext(manifestPath, app, manifest, receiptDir),
    async loadLiveEvidence() {
      target();
      if (isGated && !smokeCredentials()) {
        throw new CliError(
          "missing_smoke_credentials",
          "Set CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET, or CF_ACCESS_TOKEN, for the authenticated smoke check",
          EXIT_CODES.AUTH,
        );
      }
      const deployments = await reader.workerDeployments(workerName);
      if (deployments.trafficSplit) {
        throw new CliError(
          "traffic_split",
          `Worker "${workerName}" is serving a gradual deployment, so there is no single version to roll back to`,
          EXIT_CODES.DRIFT,
        );
      }
      const liveAccessApp = isGated && app.accessAppId ? await reader.accessApp(app.accessAppId) : null;
      const ownership = assessWorkerOwnership(app, manifest, readReceipt(receiptDir, app, manifest), {
        exists: deployments.exists,
        versionIds: deployments.versionIds,
        accessAud: deployments.exists ? await reader.workerAccessAud(workerName) : null,
      });
      return {
        liveAccessApp,
        accountSubdomain: manifest.mode === "workers-dev" ? await reader.accountSubdomain() : undefined,
        previousVersion: deployments.activeVersion,
        workerNotOwnedByAnotherApp: ownership.owned,
        accessAppVerified: liveAccessApp !== null && liveAccessApp.id === app.accessAppId,
        ownershipEvidence: ownership.evidence,
      };
    },
    gateVersion: () => readInstalledGateVersion(appDir, fleetRoot),
    captureD1Bookmark: (dbName, env) => captureD1Bookmark(target(), dbName, env),
    runBuild: (_dir, env) => buildApp(target(), env),
    runMigrations: (dbName, env) => applyD1Migrations(target(), dbName, env),
    runDeploy: (_dir, env) => deployWorker(target(), env, reader),
    runRollback: (_dir, version, env) => rollbackWorker(target(), version, env, reader),
    async smokeCheck(url, authenticated) {
      const response = await fetch(url, {
        headers: authenticated && isGated ? (smokeCredentials() ?? {}) : {},
        redirect: "manual",
        signal: AbortSignal.timeout(20_000),
      });
      await response.body?.cancel();
      if (!authenticated && isGated && response.status === 302) {
        const location = response.headers.get("location") ?? "";
        if (!location.startsWith(`${manifest.accessTeamUrl}/`) && location !== manifest.accessTeamUrl) {
          return 502;
        }
      }
      return response.status;
    },
    onStep: output === "text" ? (step) => process.stderr.write(`  ok ${step}\n`) : undefined,
  };
}

export async function runApply(args: ParsedArgs): Promise<{ exitCode: number; stdout: string }> {
  assertKnownFlags(args, ["app", "digest", "account", "allow-one-way", "dry-run"]);
  const manifestPath = args.positionals[0];
  const appId = getStringFlag(args, "app");
  const expectedPlanDigest = getStringFlag(args, "digest");
  const accountId = getStringFlag(args, "account");
  const allowOneWay = getBoolFlag(args, "allow-one-way");
  const dryRun = getBoolFlag(args, "dry-run");

  if (!manifestPath || !appId || !expectedPlanDigest || !accountId) {
    throw new CliError(
      "missing_args",
      "Usage: gateapp apply <manifest> --app <appId> --digest <sha256> --account <accountId> [--allow-one-way] [--dry-run]",
      EXIT_CODES.BAD_ARGS,
    );
  }

  const manifest = loadManifestFile(manifestPath);
  const app = findDeployableApp(manifest, appId);
  if (accountId !== manifest.accountId) {
    throw new CliError(
      "account_mismatch",
      `--account ${accountId} is not the manifest account ${manifest.accountId}`,
      EXIT_CODES.FORBIDDEN,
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

  const options: ApplyOptions = { manifestPath, appId, expectedPlanDigest, allowOneWay };
  const deps = createDefaultDependencies(manifestPath, manifest, app, apiToken, args.output);

  if (dryRun) {
    const { plan, evidence } = await preflightApply(options, deps);
    return {
      exitCode: EXIT_CODES.OK,
      stdout: formatOutput(
        args.output,
        {
          ok: true,
          dryRun: true,
          applied: false,
          appId,
          accountId,
          planDigest: plan.planDigest,
          migrationRisk: plan.migrationRisk,
          previousVersion: evidence.previousVersion,
          ownershipEvidence: evidence.ownershipEvidence,
        },
        [`DRY-RUN  ${app.id} passed every pre-deploy check. Nothing was built, migrated, or deployed.`],
      ),
    };
  }

  const receipt = await executeApply(options, deps);
  return {
    exitCode: EXIT_CODES.OK,
    stdout: formatOutput(args.output, { ok: true, dryRun: false, applied: true, receipt }, [
      `APPLIED  ${app.id} version ${receipt.deployedVersion} (previous ${receipt.previousVersion ?? "none"})`,
      `  receipt: ${resolve(deps.receiptDir, `${app.id}.json`)}`,
    ]),
  };
}
