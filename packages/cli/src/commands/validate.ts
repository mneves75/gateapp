import { CliError, EXIT_CODES } from "../exit-codes.js";
import { loadManifestFile } from "../manifest.js";
import { assertKnownFlags, formatOutput, type ParsedArgs } from "../output.js";

export function runValidate(args: ParsedArgs): { exitCode: number; stdout: string } {
  assertKnownFlags(args, []);
  const manifestPath = args.positionals[0];
  if (!manifestPath) {
    throw new CliError("missing_manifest", "Usage: gateapp validate <manifest>", EXIT_CODES.BAD_ARGS);
  }

  const manifest = loadManifestFile(manifestPath);
  const payload = {
    ok: true,
    client: manifest.client,
    mode: manifest.mode,
    appCount: manifest.apps.length,
    manifestPath,
  };

  return {
    exitCode: EXIT_CODES.OK,
    stdout: formatOutput(args.output, payload, [
      `VALID  ${manifest.client} (${manifest.mode}) — ${manifest.apps.length} app(s) verified.`,
    ]),
  };
}
