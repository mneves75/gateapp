import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { CliError, EXIT_CODES } from "../exit-codes.js";
import { classifyMigrations, computePlanDigest, type SqlMigrationFile } from "../guard.js";
import { type AppSpec, type FleetManifest, findDeployableApp, loadManifestFile } from "../manifest.js";
import { assertKnownFlags, formatOutput, getStringFlag, type ParsedArgs } from "../output.js";
import { type ApplyReceipt, defaultReceiptDir, readReceipt } from "../receipt.js";
import {
  type DurableObjectSnapshot,
  diffDurableObjects,
  loadWranglerConfig,
  validateWranglerRoutes,
  type WranglerConfig,
} from "../wrangler-config.js";

const NO_DURABLE_OBJECTS: DurableObjectSnapshot = { classes: [], migrations: [], exports: {} };

export interface PlanContext {
  readonly commitSha: string;
  readonly cleanTree: boolean;
  /** Migrations not covered by the last receipt; these are what the release would run. */
  readonly sqlFiles: readonly SqlMigrationFile[];
  /** Every migration file with its content hash. */
  readonly migrations: readonly { readonly name: string; readonly sha256: string }[];
  readonly wranglerConfigDigest: string | null;
  readonly wranglerConfigDiff: string;
  readonly durableObjects: DurableObjectSnapshot;
  /** Inputs that could not be inspected; any entry makes the release one-way. */
  readonly unknownReasons: readonly string[];
  /** True when D1 migration discovery was incomplete or ambiguous; blocks apply even with --allow-one-way. */
  readonly migrationDiscoveryIncomplete?: boolean;
  /** Configured D1 database_id from Wrangler, used to bind migration receipts to the right database. */
  readonly d1DatabaseId?: string | null;
  /** Route or exposure violations detected in the Wrangler config against the fleet manifest. */
  readonly wranglerRouteViolations?: readonly string[];
}

/** App directories are relative to the manifest, not to the current directory. */
export function resolveAppDir(manifestPath: string, app: AppSpec): string {
  return resolve(dirname(resolve(manifestPath)), app.dir ?? ".");
}

function readGitState(cwd: string): { commitSha: string; cleanTree: boolean } {
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  try {
    return { commitSha: git("rev-parse", "HEAD"), cleanTree: git("status", "--porcelain") === "" };
  } catch {
    return { commitSha: "0000000000000000000000000000000000000000", cleanTree: false };
  }
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function readMigrations(
  app: AppSpec,
  appDir: string,
  config: WranglerConfig | null,
  receipt: ApplyReceipt | null,
): Pick<
  PlanContext,
  "sqlFiles" | "migrations" | "unknownReasons" | "migrationDiscoveryIncomplete" | "d1DatabaseId"
> {
  if (!app.hasD1) {
    return {
      sqlFiles: [],
      migrations: [],
      unknownReasons: [],
      migrationDiscoveryIncomplete: false,
      d1DatabaseId: null,
    };
  }
  if (!config) {
    return {
      sqlFiles: [],
      migrations: [],
      unknownReasons: [],
      migrationDiscoveryIncomplete: true,
      d1DatabaseId: null,
    };
  }

  const unknownReasons: string[] = [];
  let migrationDiscoveryIncomplete = false;
  const matches = config.d1Databases.filter(
    (db) => db.database_name === app.d1DatabaseName || db.binding === app.d1DatabaseName,
  );
  if (matches.length === 0) {
    return {
      sqlFiles: [],
      migrations: [],
      unknownReasons: [`D1 database "${app.d1DatabaseName}" not declared in Wrangler d1_databases`],
      migrationDiscoveryIncomplete: true,
      d1DatabaseId: null,
    };
  }
  if (matches.length > 1) {
    return {
      sqlFiles: [],
      migrations: [],
      unknownReasons: [`D1 database "${app.d1DatabaseName}" matches multiple Wrangler d1_databases entries`],
      migrationDiscoveryIncomplete: true,
      d1DatabaseId: null,
    };
  }
  const binding = matches[0];
  if (!binding || binding.database_name !== app.d1DatabaseName) {
    return {
      sqlFiles: [],
      migrations: [],
      unknownReasons: [
        `D1 database "${app.d1DatabaseName}" matched only by binding name (database_name is "${String(binding?.database_name ?? "")}")`,
      ],
      migrationDiscoveryIncomplete: true,
      d1DatabaseId: null,
    };
  }
  const d1DatabaseId =
    typeof binding.database_id === "string" && binding.database_id.trim() ? binding.database_id.trim() : null;
  if (binding.migrations_table !== undefined) {
    unknownReasons.push("custom D1 migrations_table is not supported");
    migrationDiscoveryIncomplete = true;
  }
  if (binding.migrations_pattern !== undefined) {
    unknownReasons.push("custom D1 migrations_pattern is not supported");
    migrationDiscoveryIncomplete = true;
  }
  if (binding.migrations_dir !== undefined && typeof binding.migrations_dir !== "string") {
    return {
      sqlFiles: [],
      migrations: [],
      unknownReasons: [...unknownReasons, "invalid D1 migrations_dir in Wrangler config"],
      migrationDiscoveryIncomplete: true,
      d1DatabaseId,
    };
  }
  const customDir = binding.migrations_dir;
  const dir = resolve(appDir, typeof customDir === "string" ? customDir : "migrations");

  let files: SqlMigrationFile[];
  try {
    files = readdirSync(dir)
      .filter((name) => name.endsWith(".sql"))
      .sort()
      .map((name) => ({ name, content: readFileSync(join(dir, name), "utf8") }));
  } catch {
    return {
      sqlFiles: [],
      migrations: [],
      unknownReasons: [...unknownReasons, `D1 migrations directory is missing or unreadable: ${dir}`],
      migrationDiscoveryIncomplete: true,
      d1DatabaseId,
    };
  }

  const migrations = files.map(({ name, content }) => ({ name, sha256: sha256(content) }));
  const current = new Map(migrations.map(({ name, sha256: hash }) => [name, hash]));
  const sameLedger =
    receipt !== null &&
    receipt.d1DatabaseName === app.d1DatabaseName &&
    (receipt.d1DatabaseId ?? null) === d1DatabaseId;
  const applied = sameLedger ? receipt.migrations : [];
  for (const { name, sha256: hash } of applied) {
    if (current.get(name) !== hash) {
      unknownReasons.push(`applied migration ${name} was changed or removed since the last receipt`);
    }
  }
  const appliedNames = new Set(applied.map(({ name }) => name));
  return {
    sqlFiles: files.filter(({ name }) => !appliedNames.has(name)),
    migrations,
    unknownReasons,
    migrationDiscoveryIncomplete,
    d1DatabaseId,
  };
}

/** Reads everything a plan depends on from Git, the app directory, and the last receipt. */
export function collectPlanContext(
  manifestPath: string,
  app: AppSpec,
  manifest: FleetManifest,
  receiptDir = defaultReceiptDir(manifestPath),
): PlanContext {
  const appDir = resolveAppDir(manifestPath, app);
  const receipt = readReceipt(receiptDir, app, manifest);
  const config = loadWranglerConfig(appDir);
  const durableObjects = config?.durableObjects ?? NO_DURABLE_OBJECTS;
  const { sqlFiles, migrations, unknownReasons, migrationDiscoveryIncomplete, d1DatabaseId } = readMigrations(
    app,
    appDir,
    config,
    receipt,
  );
  const wranglerRouteViolations = config ? validateWranglerRoutes(config, app, manifest) : [];

  return {
    ...readGitState(dirname(resolve(manifestPath))),
    sqlFiles,
    migrations,
    wranglerConfigDigest: config?.sha256 ?? null,
    wranglerConfigDiff: diffDurableObjects(receipt?.wranglerConfig ?? null, durableObjects),
    durableObjects,
    unknownReasons: config ? unknownReasons : [...unknownReasons, `no Wrangler config found in ${appDir}`],
    migrationDiscoveryIncomplete,
    d1DatabaseId,
    wranglerRouteViolations,
  };
}

export function buildPlan(manifestPath: string, appId: string, context?: PlanContext) {
  const manifest = loadManifestFile(manifestPath);
  const app = findDeployableApp(manifest, appId);
  const inputs = context ?? collectPlanContext(manifestPath, app, manifest);
  const migration = classifyMigrations(inputs.sqlFiles, inputs.wranglerConfigDiff, inputs.unknownReasons);
  const pendingMigrations = inputs.sqlFiles.map((f) => f.name).sort();
  const workerName = app.workerName ?? app.id;
  const accessAud = app.accessAud ?? "";

  const planDigest = computePlanDigest({
    commitSha: inputs.commitSha,
    cleanTree: inputs.cleanTree,
    accountId: manifest.accountId,
    appId: app.id,
    workerName,
    hostname: app.hostname,
    accessAud,
    pendingMigrations,
    migrationDigests: Object.fromEntries(inputs.migrations.map(({ name, sha256: hash }) => [name, hash])),
    wranglerConfigDigest: inputs.wranglerConfigDigest,
    migrationRisk: migration.risk,
  });

  return {
    ok: true,
    planDigest,
    commitSha: inputs.commitSha,
    cleanTree: inputs.cleanTree,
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
  assertKnownFlags(args, ["app"]);
  const manifestPath = args.positionals[0];
  const appId = getStringFlag(args, "app");
  if (!manifestPath || !appId) {
    throw new CliError(
      "missing_args",
      "Usage: gateapp plan <manifest> --app <appId> [--output text|json]",
      EXIT_CODES.BAD_ARGS,
    );
  }

  const plan = buildPlan(manifestPath, appId);
  return {
    exitCode: EXIT_CODES.OK,
    stdout: formatOutput(args.output, plan, [
      `PLAN   ${plan.appId} (${plan.hostname})`,
      `  digest:    ${plan.planDigest}`,
      `  account:   ${plan.accountId}`,
      `  commit:    ${plan.commitSha} (clean=${plan.cleanTree})`,
      `  migration: ${plan.migrationRisk}${plan.migrationReasons.length ? ` (${plan.migrationReasons.join("; ")})` : ""}`,
    ]),
  };
}
