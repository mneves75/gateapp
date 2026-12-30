import { createCloudflareReader } from "../cloudflare.js";
import { type AppDriftReport, evaluateAppDrift } from "../drift.js";
import { CliError, EXIT_CODES } from "../exit-codes.js";
import { verifySingleAccountToken } from "../guard.js";
import { collectLiveState } from "../live-state.js";
import { type AppSpec, type FleetManifest, findApp, isHostedApp, loadManifestFile } from "../manifest.js";
import { assertKnownFlags, formatOutput, getBoolFlag, getStringFlag, type ParsedArgs } from "../output.js";
import { defaultReceiptDir, readMigrationBarrier, readReceipt } from "../receipt.js";
import { resolveAppDir } from "./plan.js";

async function inspectApp(
  app: AppSpec,
  manifest: FleetManifest,
  manifestPath: string,
  apiToken: string,
): Promise<AppDriftReport & { collectionErrors: string[] }> {
  if (!isHostedApp(app.kind)) return { ...evaluateAppDrift(app, manifest, {}), collectionErrors: [] };
  const receiptDir = defaultReceiptDir(manifestPath);
  let receipt = null;
  let migrationBarrierPending = false;
  let receiptError: string | undefined;
  try {
    receipt = readReceipt(receiptDir, app, manifest);
  } catch (err) {
    receiptError = err instanceof Error ? err.message : String(err);
  }
  try {
    migrationBarrierPending = readMigrationBarrier(receiptDir, app, manifest) !== null;
  } catch (err) {
    const barrierMsg = err instanceof Error ? err.message : String(err);
    receiptError = receiptError ? `${receiptError}; ${barrierMsg}` : barrierMsg;
    migrationBarrierPending = true;
  }
  const { state, errors } = await collectLiveState(
    app,
    manifest,
    resolveAppDir(manifestPath, app),
    receipt,
    createCloudflareReader(fetch, apiToken, manifest.accountId),
    fetch,
    { migrationBarrierPending, receiptError },
  );
  return { ...evaluateAppDrift(app, manifest, state), collectionErrors: errors };
}

export async function runDoctor(args: ParsedArgs): Promise<{ exitCode: number; stdout: string }> {
  assertKnownFlags(args, ["app", "live"]);
  const manifestPath = args.positionals[0];
  if (!manifestPath) {
    throw new CliError(
      "missing_manifest",
      "Usage: gateapp doctor <manifest> [--app <appId>] [--live] [--output text|json]",
      EXIT_CODES.BAD_ARGS,
    );
  }

  const manifest = loadManifestFile(manifestPath);
  const appFilter = getStringFlag(args, "app");
  const apps = appFilter ? [findApp(manifest, appFilter)] : manifest.apps;

  if (!getBoolFlag(args, "live")) {
    return {
      exitCode: EXIT_CODES.OK,
      stdout: formatOutput(
        args.output,
        {
          mode: "static-only",
          manifestValid: true,
          liveHealth: "uncollected",
          client: manifest.client,
          reports: apps.map((app) => ({ appId: app.id, status: "uncollected" })),
        },
        [
          "STATIC-ONLY  The manifest is valid. No live state was collected; use --live to check it.",
          ...apps.map((app) => `UNCOLLECTED  ${app.id}`),
        ],
      ),
    };
  }

  const apiToken = process.env.CLOUDFLARE_API_TOKEN;
  if (!apiToken) {
    throw new CliError(
      "missing_token",
      "CLOUDFLARE_API_TOKEN environment variable is required for --live",
      EXIT_CODES.AUTH,
    );
  }
  const tokenCheck = await verifySingleAccountToken(apiToken, manifest.accountId);
  if (!tokenCheck.ok) {
    throw new CliError("token_guard_failed", tokenCheck.reason ?? "Token guard failed", EXIT_CODES.FORBIDDEN);
  }

  const reports = await Promise.all(apps.map((app) => inspectApp(app, manifest, manifestPath, apiToken)));
  const ok = reports.every((report) => report.ok);
  const labels = { healthy: "OK", drift: "DRIFT", unknown: "UNKNOWN", "not-managed": "NOT-MANAGED" } as const;
  const lines = reports.flatMap((report) => [
    `${labels[report.status].padEnd(12)} ${report.appId}`,
    ...report.findings.map((f) => `  - [${f.severity}] [${f.code}] ${f.message}`),
    ...report.collectionErrors.map((message) => `  - [collection] ${message}`),
  ]);

  return {
    exitCode: ok ? EXIT_CODES.OK : EXIT_CODES.DRIFT,
    stdout: formatOutput(args.output, { ok, mode: "live", client: manifest.client, reports }, lines),
  };
}
