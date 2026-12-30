import { createHash } from "node:crypto";
import type { MigrationRisk } from "../../../formal/release-lifecycle.js";
import type { AppSpec, FleetManifest } from "./manifest.js";

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface AccountCheckResult {
  readonly ok: boolean;
  readonly reason?: string;
  readonly accountId?: string;
  readonly accountCount?: number;
}

/**
 * Verifies that a Cloudflare API token can see EXACTLY ONE account matching expectedAccountId.
 */
export async function verifySingleAccountToken(
  token: string,
  expectedAccountId: string,
  fetchFn: FetchLike = fetch,
): Promise<AccountCheckResult> {
  if (!token?.trim()) {
    return { ok: false, reason: "Missing Cloudflare API token" };
  }

  let response: Response;
  try {
    response = await fetchFn("https://api.cloudflare.com/client/v4/accounts?per_page=5", {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
      },
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return { ok: false, reason: "Network error querying Cloudflare accounts API" };
  }

  if (!response.ok) {
    return { ok: false, reason: `Cloudflare accounts API returned HTTP ${response.status}` };
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { ok: false, reason: "Malformed JSON from Cloudflare accounts API" };
  }

  const record = body as { success?: unknown; result?: unknown };
  if (record.success !== true || !Array.isArray(record.result)) {
    return { ok: false, reason: "Unexpected response shape from Cloudflare accounts API" };
  }

  if (record.result.length !== 1) {
    return {
      ok: false,
      reason: `Token must be scoped to exactly 1 account, saw ${record.result.length}`,
      accountCount: record.result.length,
    };
  }

  const account = record.result[0] as { id?: unknown };
  const id = typeof account?.id === "string" ? account.id.toLowerCase() : "";
  if (id !== expectedAccountId.toLowerCase()) {
    return {
      ok: false,
      reason: `Token account mismatch: expected ${expectedAccountId}, saw ${id || "unknown"}`,
      accountId: id,
      accountCount: 1,
    };
  }

  return { ok: true, accountId: id, accountCount: 1 };
}

export interface LiveAccessRule {
  readonly email?: { readonly email?: string };
  readonly email_domain?: { readonly domain?: string };
  readonly everyone?: Record<string, unknown>;
  readonly [key: string]: unknown;
}

export interface LiveAccessPolicy {
  readonly id?: string;
  readonly name?: string;
  readonly decision?: string;
  readonly include?: readonly LiveAccessRule[];
  readonly require?: readonly LiveAccessRule[];
  readonly exclude?: readonly LiveAccessRule[];
}

export interface LiveAccessDestination {
  readonly type?: string;
  readonly uri?: string;
}

export interface LiveAccessApp {
  readonly id?: string;
  readonly type?: string;
  readonly domain?: string;
  readonly destinations?: readonly LiveAccessDestination[];
  readonly aud?: string;
  readonly allowed_idps?: readonly string[];
  readonly policies?: readonly LiveAccessPolicy[];
}

export interface PolicyVerificationResult {
  readonly ok: boolean;
  readonly violations: string[];
}

function foldAscii(raw: string): string {
  return raw.replace(/^[ \t]+|[ \t]+$/g, "").replace(/[A-Z]/g, (c) => c.toLowerCase());
}

function hasSameStringSet(actual: readonly string[], expected: readonly string[]): boolean {
  const a = new Set(actual.map(foldAscii));
  const b = new Set(expected.map(foldAscii));
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

function matchesAppDomain(appSpec: AppSpec, liveApp: LiveAccessApp, expectedSubdomain?: string): boolean {
  const expectedHost = foldAscii(expectedSubdomain ?? appSpec.hostname);
  if (typeof liveApp.domain === "string" && foldAscii(liveApp.domain) === expectedHost) {
    return true;
  }

  if (Array.isArray(liveApp.destinations)) {
    for (const dest of liveApp.destinations) {
      if (typeof dest.uri !== "string") continue;
      const uri = foldAscii(dest.uri);
      if (uri === expectedHost || uri === `https://${expectedHost}`) {
        return true;
      }
      if (appSpec.workerName && dest.type === "worker" && uri === foldAscii(appSpec.workerName)) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Verifies a live Cloudflare Access self-hosted application and its policies against the fleet manifest.
 * Works identically for BOTH custom-domain AND workers.dev deployments.
 */
export function verifyAccessPolicy(
  appSpec: AppSpec,
  fleet: FleetManifest,
  liveApp: LiveAccessApp,
  expectedSubdomain?: string,
): PolicyVerificationResult {
  const violations: string[] = [];

  if (liveApp.type !== "self_hosted") {
    violations.push(`Expected Access app type "self_hosted", got "${String(liveApp.type)}"`);
  }

  if (!appSpec.accessAud || liveApp.aud !== appSpec.accessAud) {
    violations.push(
      `Access AUD mismatch: expected "${appSpec.accessAud ?? ""}", got "${String(liveApp.aud ?? "")}"`,
    );
  }

  if (!matchesAppDomain(appSpec, liveApp, expectedSubdomain)) {
    violations.push(`Access domain/destination does not match "${expectedSubdomain ?? appSpec.hostname}"`);
  }

  if (appSpec.allowedIdps !== undefined) {
    const liveIdps = Array.isArray(liveApp.allowed_idps) ? liveApp.allowed_idps : [];
    if (!hasSameStringSet(liveIdps, appSpec.allowedIdps)) {
      violations.push("Access allowed_idps does not match manifest allowlist");
    }
  }

  const policies = Array.isArray(liveApp.policies) ? liveApp.policies : [];
  const allowPolicies = policies.filter((p) => p.decision === "allow");
  const nonIdentityPolicies = policies.filter((p) => p.decision === "non_identity");
  const otherPolicies = policies.filter((p) => p.decision !== "allow" && p.decision !== "non_identity");

  if (otherPolicies.length > 0) {
    violations.push(
      `Unexpected Access policy decision(s): ${otherPolicies.map((p) => String(p.decision)).join(", ")}`,
    );
  }

  if (allowPolicies.length !== 1) {
    violations.push(`Expected exactly 1 "allow" policy, got ${allowPolicies.length}`);
  } else {
    const allow = allowPolicies[0];
    if (allow) {
      if (Array.isArray(allow.require) && allow.require.length > 0) {
        violations.push('Unexpected "require" rules on allow policy');
      }
      if (Array.isArray(allow.exclude) && allow.exclude.length > 0) {
        violations.push('Unexpected "exclude" rules on allow policy');
      }

      const expectedDomains = new Set(fleet.allowlistDomains.map(foldAscii));
      const expectedEmails = new Set([...fleet.admins, ...fleet.allowlistEmails].map(foldAscii));
      const seenDomains = new Set<string>();
      const seenEmails = new Set<string>();

      const includeRules = Array.isArray(allow.include) ? allow.include : [];
      if (includeRules.length === 0) {
        violations.push('Allow policy has empty "include" rules');
      }

      for (const rule of includeRules) {
        const keys = Object.keys(rule);
        if (keys.includes("everyone")) {
          violations.push('Allow policy contains forbidden "everyone" rule');
          continue;
        }
        if (keys.length !== 1) {
          violations.push(`Unexpected composite rule in allow policy: ${keys.join(",")}`);
          continue;
        }
        const key = keys[0];
        if (key === "email_domain") {
          const dom =
            typeof rule.email_domain?.domain === "string" ? foldAscii(rule.email_domain.domain) : "";
          if (!dom || dom.includes("*") || !expectedDomains.has(dom)) {
            violations.push(`Unapproved email_domain rule in allow policy: "${dom}"`);
          } else {
            seenDomains.add(dom);
          }
        } else if (key === "email") {
          const email = typeof rule.email?.email === "string" ? foldAscii(rule.email.email) : "";
          if (!email || email.includes("*") || !expectedEmails.has(email)) {
            violations.push(`Unapproved email rule in allow policy: "${email}"`);
          } else {
            seenEmails.add(email);
          }
        } else {
          violations.push(`Unsupported rule type in allow policy: "${String(key)}"`);
        }
      }

      for (const dom of expectedDomains) {
        if (!seenDomains.has(dom)) {
          violations.push(`Missing configured allowlist domain in Access policy: "${dom}"`);
        }
      }
      for (const email of expectedEmails) {
        if (!seenEmails.has(email)) {
          violations.push(`Missing configured allowlist email/admin in Access policy: "${email}"`);
        }
      }
    }
  }

  const declaredServicePolicies = appSpec.serviceTokenPolicies ?? [];
  if (nonIdentityPolicies.length > 0 && declaredServicePolicies.length === 0) {
    violations.push('Undeclared "non_identity" service-token policy present on Access app');
  } else if (nonIdentityPolicies.length !== declaredServicePolicies.length) {
    violations.push(
      `Expected ${declaredServicePolicies.length} declared "non_identity" policy(ies), got ${nonIdentityPolicies.length}`,
    );
  } else {
    const declaredIds = new Set(declaredServicePolicies.map((p) => p.id));
    for (const pol of nonIdentityPolicies) {
      if (!pol.id || !declaredIds.has(pol.id)) {
        violations.push(`Undeclared non_identity policy id: "${String(pol.id ?? "")}"`);
      }
    }
  }

  return {
    ok: violations.length === 0,
    violations,
  };
}

export interface PlanDigestInput {
  readonly commitSha: string;
  readonly cleanTree: boolean;
  readonly accountId: string;
  readonly appId: string;
  readonly workerName: string;
  readonly hostname: string;
  readonly accessAud: string;
  readonly pendingMigrations: readonly string[];
  readonly migrationRisk: MigrationRisk;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value !== null && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[key] = canonicalize((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return value;
}

/**
 * Computes a deterministic canonical key-sorted JSON SHA-256 digest of a deployment plan.
 */
export function computePlanDigest(input: PlanDigestInput): string {
  const payload: PlanDigestInput = {
    commitSha: input.commitSha,
    cleanTree: input.cleanTree,
    accountId: input.accountId,
    appId: input.appId,
    workerName: input.workerName,
    hostname: input.hostname,
    accessAud: input.accessAud,
    pendingMigrations: [...input.pendingMigrations].sort(),
    migrationRisk: input.migrationRisk,
  };
  const canonicalJson = JSON.stringify(canonicalize(payload));
  return createHash("sha256").update(canonicalJson).digest("hex");
}

export interface SqlMigrationFile {
  readonly name: string;
  readonly content: string;
}

export interface MigrationClassification {
  readonly risk: MigrationRisk;
  readonly reasons: string[];
}

function stripSqlComments(sql: string): string {
  return sql.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--[^\n]*/g, " ");
}

const DESTRUCTIVE_SQL_PATTERNS: readonly { readonly pattern: RegExp; readonly label: string }[] = [
  { pattern: /\bDROP\s+TABLE\b/i, label: "DROP TABLE" },
  { pattern: /\bDROP\s+COLUMN\b/i, label: "DROP COLUMN" },
  { pattern: /\bALTER\s+TABLE\b[\s\S]*?\bRENAME\b/i, label: "ALTER TABLE ... RENAME" },
  { pattern: /\bDELETE\s+FROM\b/i, label: "DELETE FROM" },
];

const ONE_WAY_DO_PATTERNS: readonly { readonly pattern: RegExp; readonly label: string }[] = [
  { pattern: /["']?deleted_classes["']?\s*:/i, label: "Durable Object deleted_classes" },
  { pattern: /["']?renamed_classes["']?\s*:/i, label: "Durable Object renamed_classes" },
  { pattern: /^-\s*.*class_name/m, label: "Removed Durable Object class_name binding" },
];

/**
 * Classifies pending SQL migrations and Wrangler config diffs.
 * Durable Object destructive changes return "one-way-do"; destructive SQL returns "one-way-sql".
 */
export function classifyMigrations(
  sqlFiles: readonly SqlMigrationFile[],
  wranglerConfigDiff = "",
): MigrationClassification {
  const reasons: string[] = [];

  for (const { pattern, label } of ONE_WAY_DO_PATTERNS) {
    if (pattern.test(wranglerConfigDiff)) {
      reasons.push(label);
    }
  }
  if (reasons.length > 0) {
    return { risk: "one-way-do", reasons };
  }

  for (const file of sqlFiles) {
    const clean = stripSqlComments(file.content);
    for (const { pattern, label } of DESTRUCTIVE_SQL_PATTERNS) {
      if (pattern.test(clean)) {
        reasons.push(`${file.name}: ${label}`);
      }
    }
  }
  if (reasons.length > 0) {
    return { risk: "one-way-sql", reasons };
  }

  if (sqlFiles.length > 0) {
    return { risk: "additive", reasons: sqlFiles.map((f) => `${f.name}: additive migration`) };
  }

  return { risk: "none", reasons: [] };
}
