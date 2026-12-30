import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { delimiter, dirname, join, relative } from "node:path";
import type { CloudflareReader } from "./cloudflare.js";
import { CliError, EXIT_CODES } from "./exit-codes.js";

const COMMAND_TIMEOUT_MS = 10 * 60_000;

export type CommandEnv = Readonly<Record<string, string>>;

export interface CommandRunResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

export interface RollbackRunResult {
  readonly ok: boolean;
  /** The version observed serving 100% of traffic after the rollback command. */
  readonly restoredVersion: string | null;
  readonly error?: string;
}

/** Runs a command with exactly the given environment; nothing is inherited from the CLI process. */
export function runCommand(
  command: string,
  args: readonly string[],
  options: { readonly cwd: string; readonly env: CommandEnv },
): Promise<CommandRunResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: { ...options.env },
      stdio: ["ignore", "pipe", "pipe"],
      timeout: COMMAND_TIMEOUT_MS,
    });
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    const finish = (ok: boolean, extra = "") => {
      const token = options.env.CLOUDFLARE_API_TOKEN;
      const redact = (text: string) => (token ? text.replaceAll(token, "[redacted]") : text);
      resolve({ ok, stdout: redact(stdout), stderr: redact(`${stderr}${extra}`) });
    };
    child.once("error", (err) => finish(false, `Unable to run ${command}: ${err.message}`));
    child.once("close", (code, signal) => finish(code === 0, signal ? `${command} killed by ${signal}` : ""));
  });
}

/** Directories from the app up to the fleet root, nearest first. */
function appAncestors(appDir: string, fleetRoot: string): string[] {
  const dirs = [appDir];
  let dir = appDir;
  while (dir !== fleetRoot && !relative(fleetRoot, dir).startsWith("..") && dirname(dir) !== dir) {
    dir = dirname(dir);
    dirs.push(dir);
  }
  return dirs;
}

/** Prefers the app's own pinned tools, then the caller's PATH. */
export function toolPath(appDir: string, fleetRoot: string): string {
  const bins = appAncestors(appDir, fleetRoot).map((dir) => join(dir, "node_modules", ".bin"));
  return [...bins, process.env.PATH ?? ""].join(delimiter);
}

export function readInstalledGateVersion(appDir: string, fleetRoot: string): string | null {
  for (const dir of appAncestors(appDir, fleetRoot)) {
    const path = join(dir, "node_modules", "@gateapp", "gate", "package.json");
    if (!existsSync(path)) continue;
    const { version } = JSON.parse(readFileSync(path, "utf8")) as { version?: unknown };
    return typeof version === "string" ? version : null;
  }
  return null;
}

/** Environment for commands that must not see any credential or the operator's home directory. */
export function buildEnv(home: string): CommandEnv {
  return {
    PATH: process.env.PATH ?? "",
    HOME: home,
    NODE_ENV: "production",
    CI: "true",
    WRANGLER_SEND_METRICS: "false",
    NO_COLOR: "1",
  };
}

/** Environment for Wrangler commands: the verified token and account, and an empty home directory. */
export function wranglerEnv(home: string, apiToken: string, accountId: string): CommandEnv {
  return {
    PATH: process.env.PATH ?? "",
    HOME: home,
    CI: "true",
    CLOUDFLARE_API_TOKEN: apiToken,
    CLOUDFLARE_ACCOUNT_ID: accountId,
    WRANGLER_SEND_METRICS: "false",
    NO_COLOR: "1",
  };
}

export async function withTempDir<T>(prefix: string, run: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    return await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export interface WranglerTarget {
  readonly appDir: string;
  readonly fleetRoot: string;
  readonly configPath: string;
  readonly workerName: string;
}

function runWrangler(
  target: WranglerTarget,
  args: readonly string[],
  env: CommandEnv,
): Promise<CommandRunResult> {
  // Without an explicit --env-file Wrangler loads .env from the app directory, which could redirect the API
  // base URL (and the token with it) or change the account after both were verified.
  return runCommand("wrangler", [...args, "--config", target.configPath, "--env-file", devNull], {
    cwd: target.appDir,
    env: { ...env, PATH: toolPath(target.appDir, target.fleetRoot) },
  });
}

/** Runs the app's own build script, then bundles with Wrangler without uploading. */
export async function buildApp(target: WranglerTarget, env: CommandEnv): Promise<CommandRunResult> {
  const packagePath = join(target.appDir, "package.json");
  if (existsSync(packagePath)) {
    const { scripts } = JSON.parse(readFileSync(packagePath, "utf8")) as {
      scripts?: Record<string, unknown>;
    };
    if (typeof scripts?.build === "string") {
      const built = await runCommand("npm", ["run", "build"], {
        cwd: target.appDir,
        env: { ...env, PATH: toolPath(target.appDir, target.fleetRoot) },
      });
      if (!built.ok) return built;
    }
  }
  return withTempDir("gateapp-bundle-", (outDir) =>
    runWrangler(target, ["deploy", "--dry-run", "--outdir", outDir], env),
  );
}

export async function captureD1Bookmark(
  target: WranglerTarget,
  dbName: string,
  env: CommandEnv,
): Promise<string> {
  const run = await runWrangler(target, ["d1", "time-travel", "info", dbName, "--json"], env);
  let bookmark: unknown;
  try {
    bookmark = run.ok ? (JSON.parse(run.stdout) as { bookmark?: unknown }).bookmark : undefined;
  } catch {
    bookmark = undefined;
  }
  if (typeof bookmark !== "string" || !bookmark) {
    throw new CliError(
      "d1_bookmark_failed",
      `Unable to capture a D1 Time-Travel bookmark for ${dbName}: ${run.stderr.trim() || "no bookmark in output"}`,
      EXIT_CODES.NETWORK,
    );
  }
  return bookmark;
}

export function applyD1Migrations(
  target: WranglerTarget,
  dbName: string,
  env: CommandEnv,
): Promise<CommandRunResult> {
  return runWrangler(target, ["d1", "migrations", "apply", dbName, "--remote"], env);
}

export async function deployWorker(
  target: WranglerTarget,
  env: CommandEnv,
  reader?: CloudflareReader,
): Promise<{ ok: boolean; version: string; error?: string }> {
  const run = await runWrangler(target, ["deploy"], env);
  const version = /Current Version ID:\s*(\S+)/.exec(run.stdout)?.[1] ?? "";
  if (!run.ok) return { ok: false, version, error: run.stderr.trim() };
  if (!version) return { ok: false, version, error: "wrangler deploy succeeded but printed no version ID" };
  if (reader) {
    const deployments = await reader.workerDeployments(target.workerName);
    if (deployments.trafficSplit) {
      return {
        ok: false,
        version: deployments.activeVersion ?? version,
        error: `live deployment shows a gradual traffic split after deploying ${version}`,
      };
    }
    if (deployments.activeVersion !== version) {
      return {
        ok: false,
        version: deployments.activeVersion ?? version,
        error: `live version is ${deployments.activeVersion ?? "undetermined"} after deploy, expected ${version}`,
      };
    }
  }
  return { ok: true, version };
}

/** Rolls back Worker code, then reads the live deployment back instead of trusting the exit code. */
export async function rollbackWorker(
  target: WranglerTarget,
  version: string,
  env: CommandEnv,
  reader: CloudflareReader,
): Promise<RollbackRunResult> {
  const run = await runWrangler(
    target,
    ["rollback", version, "--name", target.workerName, "--message", "gateapp rollback", "--yes"],
    env,
  );
  if (!run.ok) {
    let observed: string | null = null;
    try {
      observed = (await reader.workerDeployments(target.workerName)).activeVersion;
    } catch {
      observed = null;
    }
    return { ok: false, restoredVersion: observed, error: `wrangler rollback failed: ${run.stderr.trim()}` };
  }
  const { activeVersion } = await reader.workerDeployments(target.workerName);
  if (activeVersion !== version) {
    return {
      ok: false,
      restoredVersion: activeVersion,
      error: `live version is ${activeVersion ?? "undetermined"} after rollback, expected ${version}`,
    };
  }
  return { ok: true, restoredVersion: activeVersion };
}
