import { execFileSync } from "node:child_process";
import { CliError, EXIT_CODES } from "../exit-codes.js";
import { classifyMigrations, computePlanDigest, type SqlMigrationFile } from "../guard.js";
import { findApp, loadManifestFile } from "../manifest.js";
import { formatOutput, getStringFlag, type ParsedArgs } from "../output.js";

export interface PlanContext {
  readonly commitSha: string;
  readonly cleanTree: boolean;
  readonly sqlFiles: readonly SqlMigrationFile[];
  readonly wranglerConfigDiff: string;
}

function defaultPlanContext(): PlanContext {
  let commitSha = "0000000000000000000000000000000000000000";
  let cleanTree = false;
  try {
    commitSha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const status = execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" }).trim();
    cleanTree = status.length === 0;
  } catch {
    cleanTree = false;
  }
  return { commitSha, cleanTree, sqlFiles: [], wranglerConfigDiff: "" };
}

export function buildPlan(manifestPath: string, appId: string, context: PlanContext = defaultPlanContext()) {
  const manifest = loadManifestFile(manifestPath);
  const app = findApp(manifest, appId);
  const migration = classifyMigrations(context.sqlFiles, context.wranglerConfigDiff);
  const pendingMigrations = context.sqlFiles.map((f) => f.name).sort();
  const workerName = app.workerName ?? app.id;
  const accessAud = app.accessAud ?? "";

  const planDigest = computePlanDigest({
    commitSha: context.commitSha,
    cleanTree: context.cleanTree,
    accountId: manifest.accountId,
    appId: app.id,
    workerName,
    hostname: app.hostname,
    accessAud,
    pendingMigrations,
    migrationRisk: migration.risk,
  });

  return {
    ok: true,
    planDigest,
    commitSha: context.commitSha,
    cleanTree: context.cleanTree,
    accountId: manifest.accountId,
    mode: manifest.mode,
    appId: app.id,
    workerName,
    hostname: app.hostname,
    accessAud,
    pendingMigrations,
    migrationRisk: migration.risk,
    migrationReasons: migration.reasons,
  };
}

export function runPlan(args: ParsedArgs): { exitCode: number; stdout: string } {
  const manifestPath = args.positionals[0];
  const appId = getStringFlag(args, "app");
  if (!manifestPath || !appId) {
    throw new CliError(
      "missing_args",
      "Usage: appsgate plan <manifest> --app <appId> [--output text|json]",
      EXIT_CODES.BAD_ARGS,
    );
  }

  const plan = buildPlan(manifestPath, appId);
  return {
    exitCode: EXIT_CODES.OK,
    stdout: formatOutput(args.output, plan, [
      `PLAN   ${plan.appId} (${plan.hostname})`,
      `  digest:    ${plan.planDigest}`,
      `  commit:    ${plan.commitSha} (clean=${plan.cleanTree})`,
      `  migration: ${plan.migrationRisk}${plan.migrationReasons.length ? ` (${plan.migrationReasons.join("; ")})` : ""}`,
    ]),
  };
}
