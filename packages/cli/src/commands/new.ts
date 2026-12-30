import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deriveRateLimitNamespaceId } from "@appsgate/gate";
import { CliError, EXIT_CODES } from "../exit-codes.js";
import { escapeHtml } from "../hub.js";
import { formatOutput, getStringFlag, type ParsedArgs } from "../output.js";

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

  mkdirSync(join(options.outDir, "src"), { recursive: true });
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
      "@appsgate/gate": "^0.1.0",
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
    },
  };

  if (options.kind === "gated-static") {
    mkdirSync(join(options.outDir, "public"), { recursive: true });
    wranglerConfig.assets = {
      directory: "./public",
      binding: "ASSETS",
      run_worker_first: true,
    };
    writes.push([
      join(options.outDir, "src", "index.ts"),
      `import { createStaticGateHandler } from "@appsgate/gate";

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
  <p>Protected static application scaffolded with appsgate.</p>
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
} from "@appsgate/gate";

type Env = {
  ACCESS_TEAM_URL?: string;
  ACCESS_AUD?: string;
  ALLOWLIST_DOMAINS?: string;
};

const app = new Hono<{ Bindings: Env }>();

app.use("*", async (c, next) => {
  const url = new URL(c.req.url);
  const config = parseAccessConfig(c.env.ACCESS_TEAM_URL, c.env.ACCESS_AUD, url.host);
  if (!config) return c.text("Access gate misconfigured", 500);

  const identity = await verifyAccessIdentity(c.req.raw, config);
  if (!identity) return c.text("Unauthorized", 401);

  const allowlistDomains = (c.env.ALLOWLIST_DOMAINS ?? "")
    .split(",")
    .map((d) => d.trim())
    .filter(Boolean);
  if (!isAllowedEmail(identity.email, { allowlistDomains })) {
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
  const kind = (getStringFlag(args, "kind") ?? "gated-static") as ScaffoldKind;
  const id = getStringFlag(args, "id");
  const name = getStringFlag(args, "name") ?? id;
  const hostname = getStringFlag(args, "hostname");
  const outDir = getStringFlag(args, "out");

  if ((kind !== "gated-static" && kind !== "worker") || !id || !name || !hostname || !outDir) {
    throw new CliError(
      "missing_args",
      "Usage: appsgate new --kind gated-static|worker --id <id> --name <name> --hostname <host> --out <dir>",
      EXIT_CODES.BAD_ARGS,
    );
  }

  const result = scaffoldApp({ kind, id, name, hostname, outDir });
  return {
    exitCode: EXIT_CODES.OK,
    stdout: formatOutput(args.output, { ok: true, ...result }, [
      `CREATED ${result.appId} (${result.kind}) at ${result.outDir}`,
      `  rateLimitNamespaceId: ${result.rateLimitNamespaceId}`,
      `  files: ${result.files.length}`,
    ]),
  };
}
