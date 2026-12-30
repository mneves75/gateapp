import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deriveRateLimitNamespaceId } from "@gateapp/gate";
import { CliError, EXIT_CODES } from "../exit-codes.js";
import { escapeHtml } from "../hub.js";
import { assertKnownFlags, formatOutput, getStringFlag, type ParsedArgs } from "../output.js";

export type ScaffoldKind = "gated-static" | "worker";

export interface ScaffoldOptions {
  readonly kind: ScaffoldKind;
  readonly id: string;
  readonly name: string;
  readonly hostname: string;
  readonly outDir: string;
  readonly accessTeamUrl?: string;
  readonly allowlistDomains?: readonly string[];
}

export interface ScaffoldResult {
  readonly outDir: string;
  readonly kind: ScaffoldKind;
  readonly appId: string;
  readonly rateLimitNamespaceId: number;
  readonly files: string[];
}

export function scaffoldApp(options: ScaffoldOptions): ScaffoldResult {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(options.id)) {
    throw new CliError("invalid_app_id", `Invalid app id: ${options.id}`, EXIT_CODES.BAD_ARGS);
  }

  const namespaceId = deriveRateLimitNamespaceId(options.id);
  const accessTeamUrl = options.accessTeamUrl ?? "https://acme.cloudflareaccess.com";
  const allowlistDomains = options.allowlistDomains ?? ["acme.example.com"];

  const writes: Array<[string, string]> = [];

  const basePkg = {
    name: options.id,
    version: "0.1.0",
    private: true,
    type: "module",
    scripts: {
      deploy: "wrangler deploy",
      dev: "wrangler dev",
    },
    dependencies: {
      "@gateapp/gate": "workspace:*",
      ...(options.kind === "worker" ? { hono: "^4.13.0" } : {}),
    },
    devDependencies: {
      wrangler: "^4.177.0",
    },
  };
  writes.push([join(options.outDir, "package.json"), `${JSON.stringify(basePkg, null, 2)}\n`]);

  const wranglerConfig: Record<string, unknown> = {
    name: options.id,
    main: "src/index.ts",
    compatibility_date: "2026-12-01",
    workers_dev: false,
    preview_urls: false,
    routes: [{ pattern: options.hostname, custom_domain: true }],
    ratelimits: [
      {
        name: "RATE_LIMITER",
        namespace_id: String(namespaceId),
        simple: { limit: 120, period: 60 },
      },
    ],
    vars: {
      ACCESS_TEAM_URL: accessTeamUrl,
      ACCESS_AUD: "SET_ACCESS_AUD",
      ALLOWLIST_DOMAINS: allowlistDomains.join(","),
      SERVICE_TOKEN_COMMON_NAMES: "",
    },
  };

  if (options.kind === "gated-static") {
    wranglerConfig.assets = {
      directory: "./public",
      binding: "ASSETS",
      run_worker_first: true,
    };
    writes.push([
      join(options.outDir, "src", "index.ts"),
      `import { createStaticGateHandler } from "@gateapp/gate";

// The allowlist comes from the ALLOWLIST_DOMAINS, ALLOWLIST_EMAILS, and ADMINS vars in wrangler.jsonc.
export default createStaticGateHandler();
`,
    ]);
    writes.push([
      join(options.outDir, "public", "index.html"),
      `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>${escapeHtml(options.name)}</title>
</head>
<body>
  <h1>${escapeHtml(options.name)}</h1>
  <p>Protected static application scaffolded with gateapp.</p>
</body>
</html>
`,
    ]);
  } else {
    writes.push([
      join(options.outDir, "src", "index.ts"),
      `import { Hono } from "hono";
import {
  applySecurityHeaders,
  isAllowedEmail,
  parseAccessConfig,
  verifyAccessIdentity,
  verifyServiceTokenIdentity,
} from "@gateapp/gate";

type Env = {
  ACCESS_TEAM_URL?: string;
  ACCESS_AUD?: string;
  ALLOWLIST_DOMAINS?: string;
  SERVICE_TOKEN_COMMON_NAMES?: string;
};

const app = new Hono<{ Bindings: Env }>();

function splitCsv(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((item) => item.replace(/^[ \\t]+|[ \\t]+$/g, ""))
    .filter(Boolean);
}

app.get("/healthz", async (c) => {
  const url = new URL(c.req.url);
  const config = parseAccessConfig(c.env.ACCESS_TEAM_URL, c.env.ACCESS_AUD, url.host);
  if (!config) return c.text("Access gate misconfigured", 500);

  const machine = await verifyServiceTokenIdentity(
    c.req.raw,
    config,
    splitCsv(c.env.SERVICE_TOKEN_COMMON_NAMES),
  );
  if (machine) return c.json({ ok: true, principal: "service" });

  const human = await verifyAccessIdentity(c.req.raw, config);
  if (!human) return c.text("Unauthorized", 401);
  if (!isAllowedEmail(human.email, { allowlistDomains: splitCsv(c.env.ALLOWLIST_DOMAINS) })) {
    return c.text("Forbidden", 403);
  }
  return c.json({ ok: true, principal: "human" });
});

app.use("*", async (c, next) => {
  const url = new URL(c.req.url);
  const config = parseAccessConfig(c.env.ACCESS_TEAM_URL, c.env.ACCESS_AUD, url.host);
  if (!config) return c.text("Access gate misconfigured", 500);

  const identity = await verifyAccessIdentity(c.req.raw, config);
  if (!identity) return c.text("Unauthorized", 401);

  if (!isAllowedEmail(identity.email, { allowlistDomains: splitCsv(c.env.ALLOWLIST_DOMAINS) })) {
    return c.text("Forbidden", 403);
  }

  await next();
  c.res = applySecurityHeaders(c.res);
});

app.get("/", (c) => c.json({ ok: true, app: ${JSON.stringify(options.id)} }));

export default app;
`,
    ]);
  }

  writes.push([join(options.outDir, "wrangler.jsonc"), `${JSON.stringify(wranglerConfig, null, 2)}\n`]);

  const existing = writes.find(([path]) => existsSync(path));
  if (existing) {
    throw new CliError(
      "target_exists",
      `Refusing to overwrite existing scaffold file: ${existing[0]}`,
      EXIT_CODES.FORBIDDEN,
    );
  }

  mkdirSync(join(options.outDir, "src"), { recursive: true });
  if (options.kind === "gated-static") {
    mkdirSync(join(options.outDir, "public"), { recursive: true });
  }

  for (const [path, content] of writes) {
    writeFileSync(path, content, "utf8");
  }

  return {
    outDir: options.outDir,
    kind: options.kind,
    appId: options.id,
    rateLimitNamespaceId: namespaceId,
    files: writes.map(([path]) => path),
  };
}

export function runNew(args: ParsedArgs): { exitCode: number; stdout: string } {
  assertKnownFlags(args, ["kind", "id", "name", "hostname", "out", "team-url", "allowlist-domain"]);
  const kind = (getStringFlag(args, "kind") ?? "gated-static") as ScaffoldKind;
  const id = getStringFlag(args, "id");
  const name = getStringFlag(args, "name") ?? id;
  const hostname = getStringFlag(args, "hostname");
  const outDir = getStringFlag(args, "out");
  const accessTeamUrl = getStringFlag(args, "team-url");
  const allowlistDomain = getStringFlag(args, "allowlist-domain");

  if ((kind !== "gated-static" && kind !== "worker") || !id || !name || !hostname || !outDir) {
    throw new CliError(
      "missing_args",
      "Usage: gateapp new --kind gated-static|worker --id <id> --name <name> --hostname <host> --out <dir> [--team-url <url>] [--allowlist-domain <domain>]",
      EXIT_CODES.BAD_ARGS,
    );
  }

  const result = scaffoldApp({
    kind,
    id,
    name,
    hostname,
    outDir,
    accessTeamUrl,
    allowlistDomains: allowlistDomain ? [allowlistDomain] : undefined,
  });
  return {
    exitCode: EXIT_CODES.OK,
    stdout: formatOutput(args.output, { ok: true, ...result }, [
      `CREATED ${result.appId} (${result.kind}) at ${result.outDir}`,
      `  rateLimitNamespaceId: ${result.rateLimitNamespaceId}`,
      `  files: ${result.files.length}`,
    ]),
  };
}
