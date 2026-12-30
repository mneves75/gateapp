import { createRemoteJWKSet, jwtVerify } from "jose";
import type { AccessConfig } from "./config.js";

const MAX_JWT_BYTES = 8192;
const CALLER_CAUSED =
  /^ERR_(JWT_|JWS_|JOSE_ALG_NOT_ALLOWED$|JOSE_NOT_SUPPORTED$|JWKS_NO_MATCHING_KEY$|JWKS_MULTIPLE_MATCHING_KEYS$)/;

const encoder = new TextEncoder();
const keySets = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

function getKeySet(teamUrl: string): ReturnType<typeof createRemoteJWKSet> {
  let set = keySets.get(teamUrl);
  if (!set) {
    set = createRemoteJWKSet(new URL(`${teamUrl}/cdn-cgi/access/certs`));
    keySets.set(teamUrl, set);
  }
  return set;
}

/**
 * Clears the cached remote JWKS sets (useful in tests when loopback servers rotate).
 */
export function clearJwksCache(): void {
  keySets.clear();
}

/**
 * ASCII-only email folding. Never uses Unicode-wide trim() or toLowerCase(),
 * preventing homoglyph/whitespace smuggling (e.g. U+212A KELVIN SIGN, NBSP).
 */
export function foldAsciiEmail(raw: string): string {
  return raw.replace(/^[ \t]+|[ \t]+$/g, "").replace(/[A-Z]/g, (c) => c.toLowerCase());
}

function isValidAsciiEmailShape(email: string): boolean {
  if (!email || email.length > 320) return false;
  if (!/^[\x21-\x7e]+$/.test(email)) return false;
  const at = email.indexOf("@");
  if (at <= 0 || at !== email.lastIndexOf("@")) return false;
  const domain = email.slice(at + 1);
  if (!domain || domain.startsWith(".") || domain.endsWith(".") || !domain.includes(".")) return false;
  return true;
}

function parseIssuedAt(iat: unknown): number {
  if (typeof iat !== "number") return 0;
  const ms = iat * 1000;
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

async function computeAuthorKey(teamUrl: string, sub: string): Promise<string> {
  const input = JSON.stringify([teamUrl, sub]);
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(input));
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

function logUnexpectedJwtError(err: unknown): void {
  const code = String((err as { code?: unknown } | null)?.code ?? "");
  if (!CALLER_CAUSED.test(code)) {
    console.error("appsgate:access", code || (err instanceof Error ? err.name : "error"));
  }
}

export interface AccessIdentity {
  readonly kind: "human";
  readonly email: string;
  readonly sub: string;
  /** Stable per-user key, or null when the token has no subject to derive one from. */
  readonly authorKey: string | null;
  readonly issuedAt: number;
}

export interface ServiceTokenIdentity {
  readonly kind: "service";
  readonly commonName: string;
  readonly issuedAt: number;
}

export interface AllowlistPolicy {
  readonly admins?: readonly string[];
  readonly allowlistDomains?: readonly string[];
  readonly allowlistEmails?: readonly string[];
}

/**
 * Verifies a human Cloudflare Access identity exclusively from Cf-Access-Jwt-Assertion.
 * Never reads cookies, ctx.access, or unsigned identity headers.
 */
export async function verifyAccessIdentity(
  request: Request,
  config: AccessConfig,
): Promise<AccessIdentity | null> {
  const token = request.headers.get("cf-access-jwt-assertion");
  if (!token || token.length > MAX_JWT_BYTES || encoder.encode(token).byteLength > MAX_JWT_BYTES) {
    return null;
  }

  try {
    const { payload } = await jwtVerify(token, getKeySet(config.teamUrl), {
      issuer: config.teamUrl,
      audience: config.aud,
      algorithms: ["RS256"],
      requiredClaims: ["exp", "email"],
    });

    if (payload.type !== undefined && payload.type !== "app") return null;
    if (typeof payload.email !== "string") return null;

    const email = foldAsciiEmail(payload.email);
    if (!isValidAsciiEmailShape(email)) return null;

    const sub = typeof payload.sub === "string" ? payload.sub : "";
    const authorKey = sub ? await computeAuthorKey(config.teamUrl, sub) : null;
    const issuedAt = parseIssuedAt(payload.iat);

    return {
      kind: "human",
      email,
      sub,
      authorKey,
      issuedAt,
    };
  } catch (err) {
    logUnexpectedJwtError(err);
    return null;
  }
}

export type ServiceTokenCheck =
  | { readonly status: "ok"; readonly identity: ServiceTokenIdentity }
  | { readonly status: "forbidden"; readonly commonName: string }
  | { readonly status: "invalid" };

/**
 * Verifies a machine service-token JWT from Cf-Access-Jwt-Assertion, distinguishing
 * cryptographically invalid tokens from valid service tokens whose common_name is not allowlisted.
 */
export async function verifyServiceTokenDetailed(
  request: Request,
  config: AccessConfig,
  allowedCommonNames: readonly string[],
): Promise<ServiceTokenCheck> {
  const token = request.headers.get("cf-access-jwt-assertion");
  if (!token || token.length > MAX_JWT_BYTES || encoder.encode(token).byteLength > MAX_JWT_BYTES) {
    return { status: "invalid" };
  }

  try {
    const { payload } = await jwtVerify(token, getKeySet(config.teamUrl), {
      issuer: config.teamUrl,
      audience: config.aud,
      algorithms: ["RS256"],
      requiredClaims: ["exp", "common_name"],
    });

    if (payload.type !== undefined && payload.type !== "app") {
      return { status: "invalid" };
    }
    if (typeof payload.common_name !== "string") {
      return { status: "invalid" };
    }

    const commonName = payload.common_name.replace(/^[ \t]+|[ \t]+$/g, "");
    if (!commonName || !/^[\x21-\x7e]+$/.test(commonName)) {
      return { status: "invalid" };
    }

    const allowed = new Set(allowedCommonNames);
    if (allowed.size === 0 || !allowed.has(commonName)) {
      return { status: "forbidden", commonName };
    }

    return {
      status: "ok",
      identity: {
        kind: "service",
        commonName,
        issuedAt: parseIssuedAt(payload.iat),
      },
    };
  } catch (err) {
    logUnexpectedJwtError(err);
    return { status: "invalid" };
  }
}

/**
 * Separate machine-principal verifier. Never loosens human email verification and
 * never falls back to email claims. Returns null unless common_name matches the
 * explicit exact allowlist.
 */
export async function verifyServiceTokenIdentity(
  request: Request,
  config: AccessConfig,
  allowedCommonNames: readonly string[],
): Promise<ServiceTokenIdentity | null> {
  const result = await verifyServiceTokenDetailed(request, config, allowedCommonNames);
  return result.status === "ok" ? result.identity : null;
}

/**
 * Exact ASCII email allowlist check.
 * Domain matching requires a single '@' and exact lowercase domain equality
 * (no suffix matching such as evil-acme.example matching acme.example).
 */
export function isAllowedEmail(email: string, policy: AllowlistPolicy): boolean {
  if (typeof email !== "string") return false;
  const normalized = foldAsciiEmail(email);
  if (!isValidAsciiEmailShape(normalized)) return false;

  const at = normalized.indexOf("@");
  const domain = normalized.slice(at + 1);

  for (const admin of policy.admins ?? []) {
    if (typeof admin === "string" && foldAsciiEmail(admin) === normalized) {
      return true;
    }
  }

  for (const allowedEmail of policy.allowlistEmails ?? []) {
    if (typeof allowedEmail === "string" && foldAsciiEmail(allowedEmail) === normalized) {
      return true;
    }
  }

  for (const allowedDomain of policy.allowlistDomains ?? []) {
    if (typeof allowedDomain !== "string") continue;
    const cleanDomain = foldAsciiEmail(allowedDomain);
    if (!cleanDomain || cleanDomain.includes("@") || !/^[\x21-\x7e]+$/.test(cleanDomain)) continue;
    if (domain === cleanDomain) {
      return true;
    }
  }

  return false;
}
