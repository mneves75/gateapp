import {
  type AllowlistPolicy,
  isAllowedEmail,
  verifyAccessIdentity,
  verifyServiceTokenDetailed,
} from "./access.js";
import { parseAccessConfig } from "./config.js";
import { applySecurityHeaders, type SecurityHeaderOptions } from "./headers.js";

export interface StaticGateEnv {
  ASSETS: Fetcher;
  ACCESS_TEAM_URL?: string;
  ACCESS_AUD?: string;
  ALLOWLIST_DOMAINS?: string;
  ALLOWLIST_EMAILS?: string;
  ADMINS?: string;
  SERVICE_TOKEN_COMMON_NAMES?: string;
}

export interface StaticGateOptions extends SecurityHeaderOptions {
  readonly allowlist?: AllowlistPolicy;
  readonly allowedServiceCommonNames?: readonly string[];
}

function splitList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((item) => item.replace(/^[ \t]+|[ \t]+$/g, ""))
    .filter((item) => item.length > 0);
}

function textError(status: number, message: string, options: SecurityHeaderOptions): Response {
  return applySecurityHeaders(new Response(message, { status }), {
    cacheControl: "private, no-store",
    csp: options.csp,
  });
}

/**
 * Creates a fail-closed Worker handler for run_worker_first: true static asset sites.
 * Returns 500 on invalid config, 401 on missing/invalid JWT, 403 on unauthorized principal,
 * and proxies authorized requests to env.ASSETS.fetch(request) with security headers applied.
 */
export function createStaticGateHandler(options: StaticGateOptions = {}): ExportedHandler<StaticGateEnv> {
  return {
    async fetch(request: Request, env: StaticGateEnv): Promise<Response> {
      const url = new URL(request.url);
      const config = parseAccessConfig(env.ACCESS_TEAM_URL, env.ACCESS_AUD, url.host);
      if (!config) {
        return textError(500, "Access gate misconfigured", options);
      }

      const policy: AllowlistPolicy = options.allowlist ?? {
        admins: splitList(env.ADMINS),
        allowlistDomains: splitList(env.ALLOWLIST_DOMAINS),
        allowlistEmails: splitList(env.ALLOWLIST_EMAILS),
      };
      const serviceCommonNames =
        options.allowedServiceCommonNames ?? splitList(env.SERVICE_TOKEN_COMMON_NAMES);

      const hasAnyRule =
        (policy.admins?.length ?? 0) > 0 ||
        (policy.allowlistDomains?.length ?? 0) > 0 ||
        (policy.allowlistEmails?.length ?? 0) > 0 ||
        serviceCommonNames.length > 0;
      if (!hasAnyRule) {
        return textError(500, "Access allowlist misconfigured", options);
      }

      const token = request.headers.get("cf-access-jwt-assertion");
      if (!token) {
        return textError(401, "Missing Access assertion", options);
      }

      const human = await verifyAccessIdentity(request, config);
      if (human) {
        if (!isAllowedEmail(human.email, policy)) {
          return textError(403, "Forbidden", options);
        }
        const upstream = await env.ASSETS.fetch(request);
        return applySecurityHeaders(upstream, options);
      }

      if (serviceCommonNames.length > 0) {
        const service = await verifyServiceTokenDetailed(request, config, serviceCommonNames);
        if (service.status === "ok") {
          const upstream = await env.ASSETS.fetch(request);
          return applySecurityHeaders(upstream, options);
        }
        if (service.status === "forbidden") {
          return textError(403, "Forbidden", options);
        }
      }

      return textError(401, "Invalid Access assertion", options);
    },
  };
}
