import { evaluateAppDrift, type LiveAppState } from "../drift.js";
import { CliError, EXIT_CODES } from "../exit-codes.js";
import { findApp, loadManifestFile } from "../manifest.js";
import { formatOutput, getStringFlag, type ParsedArgs } from "../output.js";

export function runDoctor(
  args: ParsedArgs,
  liveStates: Readonly<Record<string, LiveAppState>> = {},
): { exitCode: number; stdout: string } {
  const manifestPath = args.positionals[0];
  if (!manifestPath) {
    throw new CliError(
      "missing_manifest",
      "Usage: appsgate doctor <manifest> [--app <appId>] [--output text|json]",
      EXIT_CODES.BAD_ARGS,
    );
  }

  const manifest = loadManifestFile(manifestPath);
  const appFilter = getStringFlag(args, "app");
  const apps = appFilter ? [findApp(manifest, appFilter)] : manifest.apps;

  const reports = apps.map((app) => evaluateAppDrift(app, manifest, liveStates[app.id] ?? {}));
  const ok = reports.every((r) => r.ok);

  const lines = reports.flatMap((r) => {
    if (r.ok) return [`OK     ${r.appId}`];
    return [`DRIFT  ${r.appId}`, ...r.findings.map((f) => `  - [${f.code}] ${f.message}`)];
  });

  return {
    exitCode: ok ? EXIT_CODES.OK : EXIT_CODES.DRIFT,
    stdout: formatOutput(args.output, { ok, client: manifest.client, reports }, lines),
  };
}
