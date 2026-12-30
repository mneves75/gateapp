import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type ParseError, parse as parseJsonc } from "jsonc-parser";
import { parse as parseToml } from "smol-toml";
import { z } from "zod";
import { CliError, EXIT_CODES } from "./exit-codes.js";
import { type AppSpec, type FleetManifest, isGatedApp } from "./manifest.js";

const CONFIG_NAMES = ["wrangler.json", "wrangler.jsonc", "wrangler.toml"] as const;
const DESTRUCTIVE_MIGRATION_KEYS = ["deleted_classes", "renamed_classes", "transferred_classes"] as const;

export const DurableObjectSnapshotSchema = z.object({
  classes: z.array(z.string()),
  migrations: z.array(z.record(z.string(), z.unknown())),
  exports: z.record(z.string(), z.record(z.string(), z.unknown())),
});

/** The Durable Object lifecycle declared by a Wrangler config, in both the `migrations` and `exports` forms. */
export type DurableObjectSnapshot = z.infer<typeof DurableObjectSnapshotSchema>;

export interface WranglerConfig {
  readonly path: string;
  readonly sha256: string;
  readonly name: string | null;
  readonly buildCommand: string | null;
  readonly assetsDirectory: string | null;
  readonly d1Databases: readonly Record<string, unknown>[];
  readonly durableObjects: DurableObjectSnapshot;
  readonly workersDev: boolean | null;
  readonly previewUrls: boolean | null;
  readonly runWorkerFirst: boolean | null;
  readonly vars: Readonly<Record<string, string>>;
  readonly hasInvalidRoutes: boolean;
  readonly rawRoutes: readonly unknown[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function parseConfigText(path: string, text: string): Record<string, unknown> {
  let parsed: unknown;
  if (path.endsWith(".toml")) {
    try {
      parsed = parseToml(text);
    } catch {
      parsed = undefined;
    }
  } else {
    const errors: ParseError[] = [];
    parsed = parseJsonc(text, errors, { allowTrailingComma: true });
    if (errors.length > 0) parsed = undefined;
  }
  if (!isRecord(parsed)) {
    throw new CliError(
      "wrangler_config_invalid",
      `Unable to parse Wrangler config ${path}`,
      EXIT_CODES.BAD_ARGS,
    );
  }
  // TOML tables and dates carry prototypes that JSON does not; normalize so snapshots compare equal.
  return JSON.parse(JSON.stringify(parsed)) as Record<string, unknown>;
}

function snapshotDurableObjects(config: Record<string, unknown>): DurableObjectSnapshot {
  const bindings = isRecord(config.durable_objects) ? records(config.durable_objects.bindings) : [];
  const classes = new Set<string>();
  for (const binding of bindings) {
    const isLocal = binding.script_name === undefined || binding.script_name === config.name;
    if (isLocal && typeof binding.class_name === "string") classes.add(binding.class_name);
  }

  const exports: Record<string, Record<string, unknown>> = {};
  for (const [className, entry] of Object.entries(isRecord(config.exports) ? config.exports : {})) {
    if (!isRecord(entry) || entry.type !== "durable-object") continue;
    exports[className] = entry;
    if (entry.state === undefined || entry.state === "created") classes.add(className);
  }

  return { classes: [...classes].sort(), migrations: records(config.migrations), exports };
}

/**
 * Loads the app's Wrangler config. Returns null when there is none; an ambiguous or unparseable
 * config is an error because its Durable Object changes could not be classified.
 */
export function loadWranglerConfig(appDir: string): WranglerConfig | null {
  const found = CONFIG_NAMES.map((name) => join(appDir, name)).filter((path) => existsSync(path));
  const path = found[0];
  if (!path) return null;
  if (found.length > 1) {
    throw new CliError(
      "wrangler_config_ambiguous",
      `Multiple Wrangler configs found: ${found.join(", ")}`,
      EXIT_CODES.BAD_ARGS,
    );
  }

  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new CliError("wrangler_config_unreadable", `Unable to read ${path}`, EXIT_CODES.BAD_ARGS);
  }
  const config = parseConfigText(path, text);
  const build = isRecord(config.build) ? config.build : {};
  const assets = isRecord(config.assets) ? config.assets : {};
  const rawVars = isRecord(config.vars) ? config.vars : {};
  const vars: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawVars)) {
    if (typeof value === "string") vars[key] = value;
  }

  return {
    path,
    sha256: createHash("sha256").update(text).digest("hex"),
    name: typeof config.name === "string" ? config.name : null,
    buildCommand: typeof build.command === "string" && build.command.trim() ? build.command : null,
    assetsDirectory: typeof assets.directory === "string" ? assets.directory : null,
    d1Databases: records(config.d1_databases),
    durableObjects: snapshotDurableObjects(config),
    workersDev: typeof config.workers_dev === "boolean" ? config.workers_dev : null,
    previewUrls: typeof config.preview_urls === "boolean" ? config.preview_urls : null,
    runWorkerFirst: typeof assets.run_worker_first === "boolean" ? assets.run_worker_first : null,
    vars,
    hasInvalidRoutes: config.routes !== undefined && !Array.isArray(config.routes),
    rawRoutes: [
      ...(config.route !== undefined ? [config.route] : []),
      ...(Array.isArray(config.routes) ? config.routes : []),
    ],
  };
}

function parseRouteHost(
  entry: unknown,
): { host: string; fullHost: boolean; customDomain: boolean } | { error: string } {
  let pattern: string;
  let customDomain = false;
  if (typeof entry === "string") {
    pattern = entry;
  } else if (isRecord(entry) && typeof entry.pattern === "string") {
    pattern = entry.pattern;
    customDomain = entry.custom_domain === true;
    if (entry.custom_domain !== undefined && typeof entry.custom_domain !== "boolean") {
      return { error: `route "${pattern}" has non-boolean custom_domain` };
    }
  } else {
    return { error: `invalid Wrangler route entry: ${JSON.stringify(entry)}` };
  }

  const trimmed = pattern.trim();
  if (!trimmed) return { error: "empty Wrangler route pattern" };

  if (customDomain) {
    if (trimmed.includes("://") || trimmed.includes("/") || trimmed.includes("*")) {
      return { error: `custom_domain route "${trimmed}" must be a bare exact hostname` };
    }
    return { host: trimmed.toLowerCase(), fullHost: true, customDomain: true };
  }

  const match = /^(?:https?:\/\/)?([^/\s]+)(\/.*)?$/i.exec(trimmed);
  const host = match?.[1]?.toLowerCase() ?? "";
  const path = match?.[2] ?? "";
  if (!host || host.includes("*")) {
    return { error: `route "${trimmed}" uses an invalid or wildcard host` };
  }
  return { host, fullHost: path === "/*", customDomain: false };
}

/**
 * Verifies that Wrangler's effective route and exposure settings match the manifest mode and
 * hostname. Any violation blocks authorization before deploy.
 */
export function validateWranglerRoutes(
  config: WranglerConfig,
  app: AppSpec,
  manifest: FleetManifest,
): string[] {
  const violations: string[] = [];

  if (config.previewUrls !== false) {
    violations.push("preview_urls must be explicitly set to false");
  }
  if (isGatedApp(app.kind) && config.assetsDirectory !== null && config.runWorkerFirst !== true) {
    violations.push("assets.run_worker_first must be true for gated apps with assets");
  }
  if (isGatedApp(app.kind)) {
    if (config.vars.ACCESS_AUD !== undefined && config.vars.ACCESS_AUD !== app.accessAud) {
      violations.push("vars.ACCESS_AUD does not match manifest accessAud");
    }
    if (
      config.vars.ACCESS_TEAM_URL !== undefined &&
      config.vars.ACCESS_TEAM_URL.replace(/\/+$/, "").toLowerCase() !==
        manifest.accessTeamUrl.replace(/\/+$/, "").toLowerCase()
    ) {
      violations.push("vars.ACCESS_TEAM_URL does not match manifest accessTeamUrl");
    }
  }
  if (config.hasInvalidRoutes) {
    violations.push("routes must be an array");
  }

  if (manifest.mode === "workers-dev") {
    if (config.workersDev !== true) {
      violations.push("workers_dev must be true in workers-dev mode");
    }
    if (config.rawRoutes.length > 0) {
      violations.push("custom routes are not allowed in workers-dev mode");
    }
    return violations;
  }

  if (config.workersDev !== false) {
    violations.push("workers_dev must be explicitly set to false in custom-domain mode");
  }
  if (config.rawRoutes.length === 0) {
    violations.push(`custom-domain mode requires a route covering "${app.hostname}"`);
    return violations;
  }

  const expectedHost = app.hostname.toLowerCase();
  let coversFullHost = false;
  for (const entry of config.rawRoutes) {
    const parsed = parseRouteHost(entry);
    if ("error" in parsed) {
      violations.push(parsed.error);
      continue;
    }
    if (parsed.host !== expectedHost) {
      violations.push(`route host "${parsed.host}" does not match manifest hostname "${expectedHost}"`);
      continue;
    }
    if (parsed.fullHost) coversFullHost = true;
  }
  if (!coversFullHost) {
    violations.push(
      `custom-domain mode requires a full-host route (custom_domain: true or "${expectedHost}/*")`,
    );
  }
  return violations;
}

/**
 * Describes Durable Object lifecycle changes since the last deployed snapshot as diff lines for
 * classifyMigrations(). Without a baseline every declared migration counts as new.
 */
export function diffDurableObjects(
  baseline: DurableObjectSnapshot | null,
  current: DurableObjectSnapshot,
): string {
  const lines: string[] = [];
  const previous = baseline ?? { classes: [], migrations: [], exports: {} };
  const serialize = (value: unknown) => JSON.stringify(value);

  for (const className of previous.classes) {
    if (!current.classes.includes(className)) lines.push(`- class_name: ${className}`);
  }

  const currentMigrations = new Set(current.migrations.map(serialize));
  for (const migration of previous.migrations) {
    if (!currentMigrations.has(serialize(migration)))
      lines.push(`- migration_history: ${serialize(migration)}`);
  }

  const previousMigrations = new Set(previous.migrations.map(serialize));
  for (const migration of current.migrations) {
    if (previousMigrations.has(serialize(migration))) continue;
    lines.push(`+ migration: ${String(migration.tag ?? "untagged")}`);
    for (const key of DESTRUCTIVE_MIGRATION_KEYS) {
      const value = migration[key];
      if (Array.isArray(value) && value.length === 0) continue;
      if (value !== undefined) lines.push(`+ ${key}: ${serialize(value)}`);
    }
  }

  for (const [className, entry] of Object.entries(current.exports)) {
    if (serialize(previous.exports[className]) === serialize(entry)) continue;
    const state = entry.state ?? "created";
    lines.push(
      state === "created" ? `+ export: ${className}` : `+ export_state: ${className} ${String(state)}`,
    );
  }

  return lines.join("\n");
}
