import { readFileSync } from "node:fs";
import { z } from "zod";
import { CliError, EXIT_CODES } from "./exit-codes.js";

const HEX_32 = /^[0-9a-f]{32}$/;
const APP_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const TEAM_URL = /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/;
const HOSTNAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const RESERVED_NAMESPACES = new Set([1001, 1002]);

export const ServiceTokenPolicySchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    commonNames: z.array(z.string().min(1)).min(1),
    /** Exact Cloudflare service token IDs the live non_identity policy may include. */
    tokenIds: z.array(z.string().trim().min(1)).min(1),
  })
  .strict();

export const AppKindSchema = z.enum([
  "worker",
  "gated-static",
  "public-static",
  "companion",
  "external-link",
]);

export const AppSpecSchema = z
  .object({
    id: z.string().regex(APP_ID, "app id must be lowercase alphanumeric/hyphen"),
    name: z.string().min(1).max(120),
    description: z.string().min(1).max(400),
    kind: AppKindSchema,
    hostname: z.string().regex(HOSTNAME, "invalid hostname"),
    workerName: z.string().regex(APP_ID).optional(),
    dir: z.string().min(1).optional(),
    accessAppId: z.string().trim().min(1).optional(),
    accessAud: z.string().trim().min(1).optional(),
    rateLimitNamespaceId: z.number().int().min(1).max(999_999_999).optional(),
    publicReason: z.string().min(1).optional(),
    hasD1: z.boolean().optional(),
    d1DatabaseName: z.string().min(1).optional(),
    hasDurableObjects: z.boolean().optional(),
    healthPath: z.string().startsWith("/").optional(),
    kitVersion: z.string().min(1).optional(),
    allowedIdps: z.array(z.string().min(1)).optional(),
    serviceTokenPolicies: z.array(ServiceTokenPolicySchema).optional(),
  })
  .strict();

export const FleetManifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    client: z.string().min(1).max(120),
    accountId: z.string().regex(HEX_32, "accountId must be 32 lowercase hex characters"),
    mode: z.enum(["custom-domain", "workers-dev"]),
    accessTeamUrl: z.string().regex(TEAM_URL, "accessTeamUrl must be https://<team>.cloudflareaccess.com"),
    admins: z.array(z.string().regex(EMAIL, "invalid admin email")).min(1),
    allowlistDomains: z.array(z.string().min(1).max(253)),
    allowlistEmails: z.array(z.string().regex(EMAIL, "invalid allowlist email")),
    minGateVersion: z.string().min(1).optional(),
    apps: z.array(AppSpecSchema).min(1),
  })
  .strict();

export type AppKind = z.infer<typeof AppKindSchema>;
export type AppSpec = z.infer<typeof AppSpecSchema>;
export type ServiceTokenPolicySpec = z.infer<typeof ServiceTokenPolicySchema>;
export type FleetManifest = z.infer<typeof FleetManifestSchema>;

export interface ManifestValidationIssue {
  readonly code: string;
  readonly path: string;
  readonly message: string;
}

export interface ManifestValidationResult {
  readonly ok: boolean;
  readonly manifest?: FleetManifest;
  readonly issues: ManifestValidationIssue[];
}

function isWorkersDevHostname(hostname: string): boolean {
  return hostname.toLowerCase().endsWith(".workers.dev");
}

export function isHostedApp(kind: AppKind): boolean {
  return kind === "worker" || kind === "gated-static" || kind === "public-static";
}

export function isGatedApp(kind: AppKind): boolean {
  return kind === "worker" || kind === "gated-static";
}

export function validateManifest(input: unknown): ManifestValidationResult {
  const parsed = FleetManifestSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      issues: parsed.error.issues.map((issue) => ({
        code: "schema_invalid",
        path: issue.path.join("."),
        message: issue.message,
      })),
    };
  }

  const manifest = parsed.data;
  const issues: ManifestValidationIssue[] = [];
  const seenIds = new Set<string>();
  const seenHosts = new Set<string>();
  const seenWorkers = new Set<string>();
  const seenNamespaces = new Set<number>();

  if (manifest.allowlistDomains.length === 0 && manifest.allowlistEmails.length === 0) {
    issues.push({
      code: "empty_allowlist",
      path: "allowlistDomains",
      message: "At least one allowlist domain or email must be configured",
    });
  }

  for (const domain of manifest.allowlistDomains) {
    if (domain.includes("*") || domain.includes("@") || !HOSTNAME.test(domain)) {
      issues.push({
        code: "invalid_allowlist_domain",
        path: "allowlistDomains",
        message: `Allowlist domain must be an exact hostname with no wildcard: ${domain}`,
      });
    }
  }

  for (let i = 0; i < manifest.apps.length; i += 1) {
    const app = manifest.apps[i];
    if (!app) continue;
    const prefix = `apps[${i}]`;

    if (seenIds.has(app.id)) {
      issues.push({ code: "duplicate_id", path: `${prefix}.id`, message: `Duplicate app id: ${app.id}` });
    }
    seenIds.add(app.id);

    const lowerHost = app.hostname.toLowerCase();
    if (seenHosts.has(lowerHost)) {
      issues.push({
        code: "duplicate_hostname",
        path: `${prefix}.hostname`,
        message: `Duplicate hostname: ${app.hostname}`,
      });
    }
    seenHosts.add(lowerHost);

    const effectiveWorker = isHostedApp(app.kind) ? (app.workerName ?? app.id) : app.workerName;
    if (effectiveWorker) {
      if (seenWorkers.has(effectiveWorker)) {
        issues.push({
          code: "duplicate_worker_name",
          path: `${prefix}.workerName`,
          message: `Duplicate Worker name: ${effectiveWorker}`,
        });
      }
      seenWorkers.add(effectiveWorker);
    }

    if (app.rateLimitNamespaceId !== undefined) {
      if (app.kind !== "companion" && RESERVED_NAMESPACES.has(app.rateLimitNamespaceId)) {
        issues.push({
          code: "reserved_namespace_id",
          path: `${prefix}.rateLimitNamespaceId`,
          message: `Namespace ID ${app.rateLimitNamespaceId} is reserved and forbidden for non-companion apps`,
        });
      }
      if (app.kind !== "companion" && app.rateLimitNamespaceId < 10_000) {
        issues.push({
          code: "namespace_id_too_low",
          path: `${prefix}.rateLimitNamespaceId`,
          message: `Namespace ID ${app.rateLimitNamespaceId} must be >= 10000 for non-companion apps`,
        });
      }
      if (seenNamespaces.has(app.rateLimitNamespaceId)) {
        issues.push({
          code: "duplicate_namespace_id",
          path: `${prefix}.rateLimitNamespaceId`,
          message: `Duplicate rateLimitNamespaceId: ${app.rateLimitNamespaceId}`,
        });
      }
      seenNamespaces.add(app.rateLimitNamespaceId);
    }

    if (isGatedApp(app.kind)) {
      if (!app.accessAppId) {
        issues.push({
          code: "missing_access_app_id",
          path: `${prefix}.accessAppId`,
          message: `Gated app "${app.id}" requires accessAppId`,
        });
      }
      if (!app.accessAud) {
        issues.push({
          code: "missing_access_aud",
          path: `${prefix}.accessAud`,
          message: `Gated app "${app.id}" requires accessAud`,
        });
      }
    }

    if (app.kind === "public-static" && !app.publicReason?.trim()) {
      issues.push({
        code: "missing_public_reason",
        path: `${prefix}.publicReason`,
        message: `Public static app "${app.id}" requires explicit publicReason`,
      });
    }

    if (app.hasD1 && !app.d1DatabaseName) {
      issues.push({
        code: "missing_d1_database_name",
        path: `${prefix}.d1DatabaseName`,
        message: `App "${app.id}" sets hasD1 without d1DatabaseName`,
      });
    }

    if (isHostedApp(app.kind)) {
      if (manifest.mode === "custom-domain" && isWorkersDevHostname(app.hostname)) {
        issues.push({
          code: "workers_dev_in_custom_domain_mode",
          path: `${prefix}.hostname`,
          message: `workers.dev hostname "${app.hostname}" is disallowed in custom-domain mode`,
        });
      }
      if (manifest.mode === "workers-dev" && !isWorkersDevHostname(app.hostname)) {
        issues.push({
          code: "custom_domain_in_workers_dev_mode",
          path: `${prefix}.hostname`,
          message: `Non-workers.dev hostname "${app.hostname}" is disallowed in workers-dev mode`,
        });
      }
    }
  }

  return {
    ok: issues.length === 0,
    manifest: issues.length === 0 ? manifest : undefined,
    issues,
  };
}

export function loadManifestFile(manifestPath: string): FleetManifest {
  let raw: string;
  try {
    raw = readFileSync(manifestPath, "utf8");
  } catch (err) {
    throw new CliError(
      "manifest_not_found",
      `Unable to read manifest at ${manifestPath}: ${err instanceof Error ? err.message : String(err)}`,
      EXIT_CODES.NOT_FOUND,
    );
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch (err) {
    throw new CliError(
      "manifest_invalid_json",
      `Invalid JSON in manifest ${manifestPath}: ${err instanceof Error ? err.message : String(err)}`,
      EXIT_CODES.BAD_ARGS,
    );
  }

  const result = validateManifest(parsedJson);
  if (!result.ok || !result.manifest) {
    throw new CliError(
      "manifest_invalid",
      `Manifest validation failed with ${result.issues.length} issue(s)`,
      EXIT_CODES.BAD_ARGS,
      result.issues,
    );
  }

  return result.manifest;
}

/** Finds an app that this fleet deploys; companion and external-link entries are only listed. */
export function findDeployableApp(manifest: FleetManifest, appId: string): AppSpec {
  const app = findApp(manifest, appId);
  if (!isHostedApp(app.kind)) {
    throw new CliError(
      "not_deployable",
      `App "${appId}" has kind "${app.kind}", which gateapp does not deploy`,
      EXIT_CODES.BAD_ARGS,
    );
  }
  return app;
}

export function findApp(manifest: FleetManifest, appId: string): AppSpec {
  const app = manifest.apps.find((entry) => entry.id === appId);
  if (!app) {
    throw new CliError("app_not_found", `App "${appId}" not found in fleet manifest`, EXIT_CODES.NOT_FOUND);
  }
  return app;
}
