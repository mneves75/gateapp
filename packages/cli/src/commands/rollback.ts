import {
  canRollbackSafely,
  initialReleaseState,
  type MigrationRisk,
  transitionRelease,
} from "../../../../formal/release-lifecycle.js";
import { CliError, EXIT_CODES } from "../exit-codes.js";
import { findApp, loadManifestFile } from "../manifest.js";
import { formatOutput, getStringFlag, type ParsedArgs } from "../output.js";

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

export function runRollback(args: ParsedArgs): { exitCode: number; stdout: string } {
  const manifestPath = args.positionals[0];
  const appId = getStringFlag(args, "app");
  const targetVersion = getStringFlag(args, "to");
  const riskFlag = (getStringFlag(args, "migration-risk") ?? "none") as MigrationRisk;

  if (!manifestPath || !appId || !targetVersion) {
    throw new CliError(
      "missing_args",
      "Usage: appsgate rollback <manifest> --app <appId> --to <version> [--migration-risk none|additive|one-way-do|one-way-sql]",
      EXIT_CODES.BAD_ARGS,
    );
  }

  const manifest = loadManifestFile(manifestPath);
  const app = findApp(manifest, appId);
  const check = verifyRollbackAllowed({
    appId: app.id,
    targetVersion,
    migrationRisk: riskFlag,
    crossesOneWay: riskFlag === "one-way-do" || riskFlag === "one-way-sql",
  });

  if (!check.ok) {
    throw new CliError("rollback_blocked", check.reason ?? "Rollback blocked", EXIT_CODES.FORBIDDEN);
  }

  return {
    exitCode: EXIT_CODES.OK,
    stdout: formatOutput(args.output, { ok: true, appId: app.id, targetVersion, d1Restored: false }, [
      `ROLLBACK_ALLOWED  ${app.id} -> ${targetVersion} (Worker code only; D1 is never auto-restored).`,
    ]),
  };
}
