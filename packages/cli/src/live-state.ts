import { readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { CloudflareReader } from "./cloudflare.js";
import type { LiveAppState, LiveProbe } from "./drift.js";
import { CliError } from "./exit-codes.js";
import type { FetchLike } from "./guard.js";
import { type AppSpec, type FleetManifest, isGatedApp, isHostedApp } from "./manifest.js";
import type { ApplyReceipt } from "./receipt.js";
import { loadWranglerConfig } from "./wrangler-config.js";

/** A path that Cloudflare serves as a static asset, to catch assets that bypass the Worker's gate. */
function findAssetPath(appDir: string): string {
  try {
    const directory = loadWranglerConfig(appDir)?.assetsDirectory;
    if (directory) {
      const root = join(appDir, directory);
      const files = readdirSync(root, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile() && !entry.name.startsWith(".") && !entry.name.startsWith("_"))
        .map((entry) => relative(root, join(entry.parentPath, entry.name)))
        .sort();
      const asset = files.find((file) => !file.endsWith(".html"));
      if (asset) return `/${asset.split(sep).map(encodeURIComponent).join("/")}`;
    }
  } catch {
    // No local checkout of the app; the generic asset path below still exercises the gate.
  }
  return "/favicon.ico";
}

async function probe(fetchFn: FetchLike, hostname: string, path: string): Promise<LiveProbe> {
  try {
    const response = await fetchFn(`https://${hostname}${path}`, {
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
    await response.body?.cancel();
    return { path, status: response.status, location: response.headers.get("location") };
  } catch {
    return { path, status: null };
  }
}

/**
 * Collects live evidence for one hosted app. A Cloudflare API failure leaves its field undefined, so
 * the drift evaluation reports it as unknown; the messages come back in `errors`.
 */
export async function collectLiveState(
  app: AppSpec,
  manifest: FleetManifest,
  appDir: string,
  receipt: ApplyReceipt | null,
  reader: CloudflareReader,
  fetchFn: FetchLike,
  extras: { readonly migrationBarrierPending?: boolean; readonly receiptError?: string } = {},
): Promise<{ state: LiveAppState; errors: string[] }> {
  const workerName = app.workerName ?? app.id;
  const isGated = isGatedApp(app.kind);
  const errors: string[] = [];
  const attempt = async <T>(read: Promise<T>): Promise<T | undefined> => {
    try {
      return await read;
    } catch (err) {
      if (!(err instanceof CliError)) throw err;
      errors.push(err.message);
      return undefined;
    }
  };

  const paths = new Set(["/", app.healthPath ?? "/"]);
  if (isHostedApp(app.kind)) paths.add(findAssetPath(appDir));

  const [accessApp, accountSubdomain, subdomain, deployments, anonymousProbes] = await Promise.all([
    isGated && app.accessAppId ? attempt(reader.accessApp(app.accessAppId)) : undefined,
    manifest.mode === "workers-dev" ? attempt(reader.accountSubdomain()) : undefined,
    attempt(reader.workerSubdomain(workerName)),
    attempt(reader.workerDeployments(workerName)),
    Promise.all([...paths].map((path) => probe(fetchFn, app.hostname, path))),
  ]);

  const liveVersion = deployments?.activeVersion ?? undefined;
  // The gate version is not visible in the live Worker; the receipt proves it only for its own version.
  const receiptIsLive = receipt !== null && receipt.deployedVersion === liveVersion;

  return {
    errors,
    state: {
      accessApp,
      accountSubdomain,
      workerExists: deployments?.exists,
      workersDevEnabled: subdomain?.enabled,
      previewUrlsEnabled: subdomain?.previewsEnabled,
      anonymousProbes,
      expectedVersion: receipt?.deployedVersion,
      liveVersion,
      gateVersion: receiptIsLive ? (receipt.gateVersion ?? undefined) : undefined,
      receiptSmokePassed: receiptIsLive ? receipt.smokePassed : undefined,
      migrationBarrierPending: extras.migrationBarrierPending,
      receiptError: extras.receiptError,
    },
  };
}
