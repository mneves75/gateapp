import { CliError, EXIT_CODES } from "./exit-codes.js";
import type { FetchLike, LiveAccessApp } from "./guard.js";

const API_BASE = "https://api.cloudflare.com/client/v4";
const WORKER_NOT_FOUND = 10007;

export interface WorkerDeployments {
  /** False only when Cloudflare explicitly reports that the Worker does not exist. */
  readonly exists: boolean;
  /** The version serving 100% of traffic, or null when there is none or traffic is split. */
  readonly activeVersion: string | null;
  readonly trafficSplit: boolean;
  readonly versionIds: readonly string[];
}

export interface CloudflareReader {
  accessApp(accessAppId: string): Promise<LiveAccessApp | null>;
  accountSubdomain(): Promise<string>;
  workerSubdomain(workerName: string): Promise<{ enabled: boolean; previewsEnabled: boolean }>;
  /** The ACCESS_AUD plain-text binding of the live Worker, or null when it has none. */
  workerAccessAud(workerName: string): Promise<string | null>;
  workerDeployments(workerName: string): Promise<WorkerDeployments>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function apiError(what: string, detail: string): CliError {
  return new CliError("cloudflare_api_error", `Cloudflare API: ${what}: ${detail}`, EXIT_CODES.NETWORK);
}

/** Read-only Cloudflare API access. Anything but the expected shape throws; absence is never guessed. */
export function createCloudflareReader(
  fetchFn: FetchLike,
  apiToken: string,
  accountId: string,
): CloudflareReader {
  async function get(path: string): Promise<{ status: number; codes: number[]; result: unknown }> {
    let response: Response;
    try {
      response = await fetchFn(`${API_BASE}/accounts/${accountId}/${path}`, {
        headers: { Authorization: `Bearer ${apiToken}`, Accept: "application/json" },
        redirect: "manual",
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw apiError(path, "network error");
    }
    const body: unknown = await response.json().catch(() => null);
    const errors = isRecord(body) && Array.isArray(body.errors) ? body.errors : [];
    const codes = errors.flatMap((e) => (isRecord(e) && typeof e.code === "number" ? [e.code] : []));
    if (response.status === 404) return { status: 404, codes, result: null };
    if (!response.ok || !isRecord(body) || body.success !== true) {
      throw apiError(path, `HTTP ${response.status}${codes.length ? ` (code ${codes.join(", ")})` : ""}`);
    }
    return { status: response.status, codes, result: body.result };
  }

  async function getRecord(path: string): Promise<Record<string, unknown>> {
    const { status, result } = await get(path);
    if (!isRecord(result)) throw apiError(path, status === 404 ? "not found" : "unexpected response shape");
    return result;
  }

  const script = (workerName: string) => `workers/scripts/${encodeURIComponent(workerName)}`;

  return {
    async accessApp(accessAppId) {
      const path = `access/apps/${encodeURIComponent(accessAppId)}`;
      const { status, result } = await get(path);
      if (status === 404) return null;
      if (!isRecord(result)) throw apiError(path, "unexpected response shape");
      return result as LiveAccessApp;
    },

    async accountSubdomain() {
      const { subdomain } = await getRecord("workers/subdomain");
      if (typeof subdomain !== "string" || !subdomain) throw apiError("workers/subdomain", "no subdomain");
      return subdomain;
    },

    async workerSubdomain(workerName) {
      const path = `${script(workerName)}/subdomain`;
      const { enabled, previews_enabled } = await getRecord(path);
      if (typeof enabled !== "boolean" || typeof previews_enabled !== "boolean") {
        throw apiError(path, "unexpected response shape");
      }
      return { enabled, previewsEnabled: previews_enabled };
    },

    async workerAccessAud(workerName) {
      const path = `${script(workerName)}/settings`;
      const { bindings } = await getRecord(path);
      if (!Array.isArray(bindings)) throw apiError(path, "unexpected response shape");
      const aud = bindings.find((b) => isRecord(b) && b.type === "plain_text" && b.name === "ACCESS_AUD");
      return isRecord(aud) && typeof aud.text === "string" ? aud.text : null;
    },

    async workerDeployments(workerName) {
      const path = `${script(workerName)}/deployments`;
      const { status, codes, result } = await get(path);
      if (status === 404) {
        if (!codes.includes(WORKER_NOT_FOUND))
          throw apiError(path, "HTTP 404 without a Worker-not-found code");
        return { exists: false, activeVersion: null, trafficSplit: false, versionIds: [] };
      }
      if (!isRecord(result) || !Array.isArray(result.deployments)) {
        throw apiError(path, "unexpected response shape");
      }
      const deployments = result.deployments.map((deployment) => {
        const versions =
          isRecord(deployment) && Array.isArray(deployment.versions) ? deployment.versions : [];
        return versions.map((version) => {
          if (!isRecord(version) || typeof version.version_id !== "string") {
            throw apiError(path, "unexpected version shape");
          }
          return { id: version.version_id, percentage: version.percentage };
        });
      });
      // Cloudflare lists the deployment that currently serves traffic first.
      const latest = deployments[0] ?? [];
      const only = latest.length === 1 && latest[0]?.percentage === 100 ? latest[0].id : null;
      return {
        exists: true,
        activeVersion: only,
        trafficSplit: latest.length > 0 && only === null,
        versionIds: [...new Set(deployments.flat().map((version) => version.id))],
      };
    },
  };
}
