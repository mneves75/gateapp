import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { ApplyReceipt, FleetManifest, LiveAccessApp } from "../../packages/cli/src/index.js";
import { ACCESS_AUD, ACCOUNT_ID, makeFleet, makeLiveAccessApp } from "./fleet.js";

const ROOT = resolve(import.meta.dirname, "..", "..");
const CLI_PACKAGE = JSON.parse(readFileSync(join(ROOT, "packages/cli/package.json"), "utf8")) as {
  bin: { appsgate: string };
};
/** The compiled binary that package.json publishes. */
export const BIN = join(ROOT, "packages/cli", CLI_PACKAGE.bin.appsgate);
const TOKEN = "stub-api-token";
const SMOKE_ID = "stub-client-id";
const SMOKE_SECRET = "stub-client-secret";
const PATH_FLAGS = ["--config", "--outdir", "--env-file"];
const execFileAsync = promisify(execFile);

export interface ShimCall {
  readonly args: string[];
  readonly cwd: string;
  readonly env: Record<string, string>;
}

/** Mutable state of the stubbed Cloudflare account and app. */
export interface StubState {
  accounts: string[];
  accessApp: LiveAccessApp | null;
  workerExists: boolean;
  workerAud: string | null;
  /** Deployment history, newest first. */
  versions: string[];
  workersDevEnabled: boolean;
  previewsEnabled: boolean;
  /** Status for an authenticated request, by live version; anything else is 200. */
  brokenVersions: Record<string, number | "drop-connection">;
  /** Paths that answer 200 without authentication. */
  openPaths: string[];
  failApiPaths: string[];
  deployFails: boolean;
  rollbackFails: boolean;
}

export interface CliResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((done) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => done(body));
  });
}

/** A `wrangler` that reports its exact arguments and environment to the stub and changes its state. */
function shimSource(stubUrl: string): string {
  return `#!${process.execPath}
const args = process.argv.slice(2);
const call = { args, cwd: process.cwd(), env: process.env };
const res = await fetch(${JSON.stringify(`${stubUrl}/__shim`)}, { method: "POST", body: JSON.stringify(call) });
const { stdout, stderr, exit } = await res.json();
process.stdout.write(stdout);
process.stderr.write(stderr);
process.exitCode = exit;
`;
}

export class CliHarness {
  readonly dir = mkdtempSync(join(tmpdir(), "appsgate-e2e-"));
  readonly manifestPath = join(this.dir, "appsgate.fleet.json");
  readonly appDir = join(this.dir, "apps", "portal");
  readonly receiptPath = join(this.dir, ".instance", "receipts", "portal.json");
  readonly fleet: FleetManifest;
  readonly state: StubState;
  readonly calls: ShimCall[] = [];
  /** Every stub interaction in order: "api GET <path>", "app <auth|anon> <path>", "wrangler <args>". */
  readonly events: string[] = [];
  private server: Server | undefined;
  private stubUrl = "";

  constructor(fleet: FleetManifest = makeFleet()) {
    this.fleet = fleet;
    this.state = {
      accounts: [ACCOUNT_ID],
      accessApp: makeLiveAccessApp(fleet),
      workerExists: true,
      workerAud: ACCESS_AUD,
      versions: ["version-1"],
      workersDevEnabled: false,
      previewsEnabled: false,
      brokenVersions: {},
      openPaths: [],
      failApiPaths: [],
      deployFails: false,
      rollbackFails: false,
    };
  }

  async start(): Promise<this> {
    this.server = createServer(async (req, res) => {
      const body = await readBody(req);
      const { status, json, headers, drop } = this.respond(req, body);
      if (drop) {
        req.socket.destroy();
        return;
      }
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(json ?? null));
    });
    await new Promise<void>((done) => this.server?.listen(0, "127.0.0.1", done));
    this.stubUrl = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;

    this.write("shims/wrangler", shimSource(this.stubUrl), 0o755);
    this.write(".gitignore", ".instance/\nnode_modules/\ndist/\nshims/\n");
    this.write("appsgate.fleet.json", JSON.stringify(this.fleet, null, 2));
    this.writeWranglerConfig({});
    this.write("apps/portal/migrations/0001_init.sql", "CREATE TABLE items (id TEXT PRIMARY KEY);\n");
    this.write("apps/portal/node_modules/@appsgate/gate/package.json", JSON.stringify({ version: "0.1.0" }));
    await this.git("init", "--quiet", "--initial-branch=main");
    await this.commit("initial");
    return this;
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise<void>((done) => {
      if (this.server) this.server.close(() => done());
      else done();
    });
    rmSync(this.dir, { recursive: true, force: true });
  }

  write(path: string, content: string, mode?: number): void {
    const full = join(this.dir, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, { mode });
  }

  writeWranglerConfig(extra: Record<string, unknown>): void {
    const isCustomDomain = this.fleet.mode === "custom-domain";
    const hostname = this.fleet.apps[0]?.hostname ?? "portal.acme.example.com";
    const config = {
      name: "acme-portal",
      main: "src/index.ts",
      workers_dev: !isCustomDomain,
      preview_urls: false,
      ...(isCustomDomain ? { routes: [{ pattern: hostname, custom_domain: true }] } : {}),
      d1_databases: [{ binding: "DB", database_name: "acme-portal-db", database_id: "local" }],
      ...extra,
    };
    this.write("apps/portal/wrangler.jsonc", `// Wrangler config\n${JSON.stringify(config, null, 2)}\n`);
  }

  /** Gives the app a package.json build script that runs the given source. */
  async addBuildScript(source: string): Promise<void> {
    const pkg = { name: "portal", private: true, scripts: { build: "node build.mjs" } };
    this.write("apps/portal/package.json", JSON.stringify(pkg));
    this.write("apps/portal/build.mjs", source);
    await this.commit("add build script");
  }

  // Asynchronous because the stub server shares this process: a blocking call here stalls its replies
  // past the CLI fetch timeouts when the host is busy.
  private async git(...args: string[]): Promise<void> {
    const identity = [
      "-c",
      "user.name=ci",
      "-c",
      "user.email=ci@acme.example.com",
      "-c",
      "commit.gpgsign=false",
    ];
    await execFileAsync("git", [...identity, ...args], {
      cwd: this.dir,
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
    });
  }

  async commit(message: string): Promise<void> {
    await this.git("add", "-A");
    await this.git("commit", "--quiet", "-m", message);
  }

  /** Runs the compiled CLI binary as a user would, with the shim first on PATH. */
  run(args: readonly string[], env: Record<string, string> = {}): Promise<CliResult> {
    return new Promise((done) => {
      const child = spawn(
        process.execPath,
        ["--import", join(ROOT, "test/helpers/route-fetch.mjs"), BIN, ...args],
        {
          cwd: tmpdir(),
          env: {
            PATH: [join(this.dir, "shims"), process.env.PATH ?? ""].join(delimiter),
            HOME: process.env.HOME ?? "",
            GIT_CONFIG_GLOBAL: "/dev/null",
            APPSGATE_TEST_STUB: this.stubUrl,
            CLOUDFLARE_API_TOKEN: TOKEN,
            CF_ACCESS_CLIENT_ID: SMOKE_ID,
            CF_ACCESS_CLIENT_SECRET: SMOKE_SECRET,
            ...env,
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      child.once("close", (status) => done({ status, stdout, stderr }));
    });
  }

  async plan(): Promise<{ planDigest: string; migrationRisk: string; migrationReasons: string[] }> {
    const res = await this.run(["plan", this.manifestPath, "--app", "portal", "--output", "json"]);
    if (res.status !== 0) throw new Error(`plan failed: ${res.stderr}`);
    return JSON.parse(res.stdout);
  }

  apply(digest: string, ...extra: string[]): Promise<CliResult> {
    const args = ["apply", this.manifestPath, "--app", "portal", "--digest", digest, "--account", ACCOUNT_ID];
    return this.run([...args, "--output", "json", ...extra]);
  }

  async planAndApply(...extra: string[]): Promise<CliResult> {
    return this.apply((await this.plan()).planDigest, ...extra);
  }

  receipt(): ApplyReceipt | null {
    return existsSync(this.receiptPath) ? JSON.parse(readFileSync(this.receiptPath, "utf8")) : null;
  }

  /** The Wrangler commands that ran, without the arguments that carry local paths. */
  wranglerCommands(): string[] {
    return this.calls.map(({ args }) =>
      args.filter((arg, i) => !PATH_FLAGS.includes(arg) && !PATH_FLAGS.includes(args[i - 1] ?? "")).join(" "),
    );
  }

  private respond(
    req: IncomingMessage,
    body: string,
  ): { status: number; json?: unknown; headers?: Record<string, string>; drop?: boolean } {
    const url = new URL(req.url ?? "/", "http://stub.example.test");
    if (url.pathname === "/__shim") return { status: 200, json: this.runShim(JSON.parse(body)) };
    if (req.headers["x-stub-host"] === "api.cloudflare.com") {
      this.events.push(`api ${req.method} ${url.pathname}`);
      return this.respondApi(req, url);
    }
    return this.respondApp(req, url);
  }

  private respondApi(req: IncomingMessage, url: URL): { status: number; json: unknown } {
    const ok = (result: unknown) => ({ status: 200, json: { success: true, errors: [], result } });
    const fail = (status: number, code: number) => ({
      status,
      json: { success: false, errors: [{ code, message: "stub" }], result: null },
    });
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return fail(403, 10000);
    if (this.state.failApiPaths.some((path) => url.pathname.endsWith(path))) return fail(500, 10001);

    const script = `/client/v4/accounts/${ACCOUNT_ID}/workers/scripts/acme-portal`;
    switch (url.pathname) {
      case "/client/v4/accounts":
        return ok(this.state.accounts.map((id) => ({ id })));
      case `/client/v4/accounts/${ACCOUNT_ID}/access/apps/${this.fleet.apps[0]?.accessAppId}`:
        return this.state.accessApp ? ok(this.state.accessApp) : fail(404, 11021);
      case `${script}/deployments`:
        if (!this.state.workerExists) return fail(404, 10007);
        return ok({
          deployments: this.state.versions.map((id) => ({ versions: [{ version_id: id, percentage: 100 }] })),
        });
      case `${script}/subdomain`:
        return ok({ enabled: this.state.workersDevEnabled, previews_enabled: this.state.previewsEnabled });
      case `${script}/settings`: {
        const aud = this.state.workerAud;
        return ok({ bindings: aud ? [{ type: "plain_text", name: "ACCESS_AUD", text: aud }] : [] });
      }
      default:
        return fail(404, 7003);
    }
  }

  private respondApp(
    req: IncomingMessage,
    url: URL,
  ): { status: number; headers?: Record<string, string>; drop?: boolean } {
    const authed =
      req.headers["cf-access-client-id"] === SMOKE_ID &&
      req.headers["cf-access-client-secret"] === SMOKE_SECRET;
    this.events.push(`app ${authed ? "auth" : "anon"} ${url.pathname}`);
    if (authed) {
      const outcome = this.state.brokenVersions[this.state.versions[0] ?? ""] ?? 200;
      return outcome === "drop-connection" ? { status: 0, drop: true } : { status: outcome };
    }
    if (this.state.openPaths.includes(url.pathname)) return { status: 200 };
    return { status: 302, headers: { location: `${this.fleet.accessTeamUrl}/cdn-cgi/access/login` } };
  }

  private runShim(call: ShimCall): { stdout: string; stderr: string; exit: number } {
    this.calls.push(call);
    this.events.push(`wrangler ${call.args[0]}${call.args.includes("--dry-run") ? " --dry-run" : ""}`);
    const [command, second] = call.args;
    if (command === "d1" && second === "time-travel") {
      return { stdout: '{ "bookmark": "bookmark-1" }\n', stderr: "", exit: 0 };
    }
    if (command === "deploy" && !call.args.includes("--dry-run")) {
      if (this.state.deployFails) return { stdout: "", stderr: "stub deploy failed\n", exit: 1 };
      const version = `version-${this.state.versions.length + 1}`;
      this.state.versions.unshift(version);
      this.state.workerExists = true;
      this.state.workerAud = ACCESS_AUD;
      return { stdout: `Uploaded acme-portal\nCurrent Version ID: ${version}\n`, stderr: "", exit: 0 };
    }
    if (command === "rollback") {
      if (this.state.rollbackFails) return { stdout: "", stderr: "stub rollback refused\n", exit: 1 };
      this.state.versions.unshift(second ?? "");
    }
    return { stdout: "", stderr: "", exit: 0 };
  }
}
