import { dirname, resolve } from "node:path";
import {
  canRollbackSafely,
  initialReleaseState,
  isOneWayRisk,
  type MigrationRisk,
  transitionRelease,
} from "../../../../formal/release-lifecycle.js";
import { createCloudflareReader } from "../cloudflare.js";
import {
  type CommandEnv,
  type RollbackRunResult,
  rollbackWorker,
  withTempDir,
  wranglerEnv,
} from "../exec.js";
import { CliError, EXIT_CODES } from "../exit-codes.js";
import { type FetchLike, verifySingleAccountToken } from "../guard.js";
import { findDeployableApp, loadManifestFile } from "../manifest.js";
import { assertKnownFlags, formatOutput, getBoolFlag, getStringFlag, type ParsedArgs } from "../output.js";
import {
  type ApplyReceipt,
  defaultReceiptDir,
  readMigrationBarrier,
  readReceipt,
  writeReceipt,
} from "../receipt.js";
import { loadWranglerConfig } from "../wrangler-config.js";
import { resolveAppDir } from "./plan.js";

export interface RollbackCheckOptions {
  readonly appId: string;
  readonly targetVersion: string;
  readonly migrationRisk: MigrationRisk;
  readonly crossesOneWay: boolean;
}

export function verifyRollbackAllowed(options: RollbackCheckOptions): {
  readonly ok: boolean;
  readonly d1Restored: false;
  readonly reason?: string;
} {
  if (!canRollbackSafely(options.migrationRisk, options.crossesOneWay)) {
    return {
      ok: false,
      d1Restored: false,
      reason: `Rollback blocked for ${options.appId}: cannot cross one-way migration (${options.migrationRisk})`,
    };
  }

  let state = initialReleaseState({
    hasD1: false,
    migrationRisk: options.migrationRisk,
    allowOneWay: false,
  });
  state = {
    ...state,
    phase: "verified",
    cleanTree: true,
    digestMatched: true,
    singleAccountVerified: true,
    accessPolicyVerified: true,
    deployedVersion: "current",
    receiptWritten: true,
    smokePassed: true,
  };

  const res = transitionRelease(state, {
    type: "rollback",
    targetVersion: options.targetVersion,
    crossesOneWay: options.crossesOneWay,
  });

  if (!res.ok) {
    return { ok: false, d1Restored: false, reason: res.reason };
  }
  return { ok: true, d1Restored: false };
}

export interface RollbackDependencies {
  readonly fetchFn: FetchLike;
  readonly apiToken: string;
  readonly receiptDir: string;
  readonly runRollback: (version: string, env: CommandEnv) => Promise<RollbackRunResult>;
}

export interface RollbackOutcome {
  readonly executed: boolean;
  readonly fromVersion: string;
  readonly targetVersion: string;
  readonly receipt: ApplyReceipt;
}

/**
 * Rolls an app back to the version its receipt recorded as previous. The target and the migration
 * risk come only from the validated receipt, and the receipt must describe what is live.
 */
export async function executeRollback(
  options: { readonly manifestPath: string; readonly appId: string; readonly dryRun?: boolean },
  deps: RollbackDependencies,
): Promise<RollbackOutcome> {
  const manifest = loadManifestFile(options.manifestPath);
  const app = findDeployableApp(manifest, options.appId);

  const barrier = readMigrationBarrier(deps.receiptDir, app, manifest);
  if (barrier && isOneWayRisk(barrier.migrationRisk)) {
    throw new CliError(
      "rollback_blocked",
      `Rollback blocked for "${app.id}": unresolved one-way migration barrier (${barrier.migrationRisk}) from plan ${barrier.planDigest}; reconcile the failed release before rolling back`,
      EXIT_CODES.FORBIDDEN,
    );
  }

  const receipt = readReceipt(deps.receiptDir, app, manifest);
  if (!receipt) {
    throw new CliError(
      "receipt_missing",
      `No receipt for "${app.id}" in ${deps.receiptDir}; the migration risk of the live version is unknown`,
      EXIT_CODES.FORBIDDEN,
    );
  }
  const fromVersion = receipt.deployedVersion;
  if (fromVersion === "unknown") {
    throw new CliError(
      "receipt_unknown_version",
      `Receipt for "${app.id}" has unknown live version; reconcile before rolling back`,
      EXIT_CODES.FORBIDDEN,
    );
  }
  const targetVersion = receipt.previousVersion;
  if (!targetVersion || targetVersion === fromVersion) {
    throw new CliError(
      "no_previous_version",
      `The receipt for "${app.id}" records no earlier version than ${fromVersion}`,
      EXIT_CODES.FORBIDDEN,
    );
  }

  const check = verifyRollbackAllowed({
    appId: app.id,
    targetVersion,
    migrationRisk: receipt.migrationRisk,
    crossesOneWay: isOneWayRisk(receipt.migrationRisk),
  });
  if (!check.ok) {
    throw new CliError("rollback_blocked", check.reason ?? "Rollback blocked", EXIT_CODES.FORBIDDEN);
  }

  const tokenCheck = await verifySingleAccountToken(deps.apiToken, manifest.accountId, deps.fetchFn);
  if (!tokenCheck.ok) {
    throw new CliError("token_guard_failed", tokenCheck.reason ?? "Token guard failed", EXIT_CODES.FORBIDDEN);
  }

  const reader = createCloudflareReader(deps.fetchFn, deps.apiToken, manifest.accountId);
  const { activeVersion } = await reader.workerDeployments(receipt.workerName);
  if (activeVersion !== fromVersion) {
    throw new CliError(
      "receipt_stale",
      `Live version is ${activeVersion ?? "undetermined"}, but the receipt describes ${fromVersion}; its migration risk does not apply`,
      EXIT_CODES.FORBIDDEN,
    );
  }

  if (options.dryRun) return { executed: false, fromVersion, targetVersion, receipt };

  let result: RollbackRunResult;
  try {
    result = await withTempDir("gateapp-wrangler-", (home) =>
      deps.runRollback(targetVersion, wranglerEnv(home, deps.apiToken, manifest.accountId)),
    );
  } catch (err) {
    result = {
      ok: false,
      restoredVersion: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  const rolledBack = result.ok && result.restoredVersion === targetVersion;
  const observedUnchanged = !rolledBack && result.restoredVersion === fromVersion;
  const effectiveVersion = rolledBack
    ? targetVersion
    : observedUnchanged
      ? fromVersion
      : (result.restoredVersion ?? "unknown");
  const updated: ApplyReceipt = {
    ...receipt,
    deployedVersion: effectiveVersion,
    // An unexpected or unknown live version invalidates the old rollback target and migration risk.
    previousVersion: observedUnchanged || rolledBack ? receipt.previousVersion : null,
    migrationRisk: observedUnchanged || rolledBack ? receipt.migrationRisk : "one-way-unknown",
    // The gate version was recorded for the version that is no longer live.
    gateVersion: observedUnchanged ? receipt.gateVersion : null,
    rolledBack,
    rollbackError: rolledBack
      ? null
      : (result.error ??
        `rollback reported version ${result.restoredVersion ?? "none"}, expected ${targetVersion}`),
  };
  writeReceipt(deps.receiptDir, updated);
  if (!rolledBack) {
    throw new CliError(
      "rollback_failed",
      `Rollback of "${app.id}" to ${targetVersion} failed: ${updated.rollbackError}`,
      EXIT_CODES.NETWORK,
      updated,
    );
  }
  return { executed: true, fromVersion, targetVersion, receipt: updated };
}

export async function runRollback(args: ParsedArgs): Promise<{ exitCode: number; stdout: string }> {
  assertKnownFlags(args, ["app", "dry-run"]);
  const manifestPath = args.positionals[0];
  const appId = getStringFlag(args, "app");
  const dryRun = getBoolFlag(args, "dry-run");
  if (!manifestPath || !appId) {
    throw new CliError(
      "missing_args",
      "Usage: gateapp rollback <manifest> --app <appId> [--dry-run]",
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
  const app = findDeployableApp(manifest, appId);
  const reader = createCloudflareReader(fetch, apiToken, manifest.accountId);
  const outcome = await executeRollback(
    { manifestPath, appId, dryRun },
    {
      fetchFn: fetch,
      apiToken,
      receiptDir: defaultReceiptDir(manifestPath),
      runRollback(version, env) {
        const appDir = resolveAppDir(manifestPath, app);
        const config = loadWranglerConfig(appDir);
        if (!config) {
          throw new CliError(
            "wrangler_config_missing",
            `No Wrangler config in ${appDir}`,
            EXIT_CODES.NOT_FOUND,
          );
        }
        return rollbackWorker(
          {
            appDir,
            fleetRoot: dirname(resolve(manifestPath)),
            configPath: config.path,
            workerName: app.workerName ?? app.id,
          },
          version,
          env,
          reader,
        );
      },
    },
  );

  const { executed, fromVersion, targetVersion } = outcome;
  return {
    exitCode: EXIT_CODES.OK,
    stdout: formatOutput(
      args.output,
      { ok: true, appId, executed, fromVersion, targetVersion, d1Restored: false },
      [
        executed
          ? `ROLLED_BACK  ${appId} ${fromVersion} -> ${targetVersion} (Worker code only; D1 was not restored).`
          : `ROLLBACK_AUTHORIZED  ${appId} ${fromVersion} -> ${targetVersion} (dry run; nothing was changed).`,
      ],
    ),
  };
}
