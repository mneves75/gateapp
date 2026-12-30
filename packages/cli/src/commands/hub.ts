import { CliError, EXIT_CODES } from "../exit-codes.js";
import { buildHub, type HubLanguage } from "../hub.js";
import { loadManifestFile } from "../manifest.js";
import { formatOutput, getStringFlag, type ParsedArgs } from "../output.js";

export function runHub(args: ParsedArgs): { exitCode: number; stdout: string } {
  const subcommand = args.positionals[0];
  const manifestPath = args.positionals[1];
  const outDir = getStringFlag(args, "out");
  const rawLang = getStringFlag(args, "lang") ?? "en-US";

  if (subcommand !== "build" || !manifestPath || !outDir) {
    throw new CliError(
      "missing_args",
      "Usage: appsgate hub build <manifest> --out <dir> [--lang en-US|pt-BR]",
      EXIT_CODES.BAD_ARGS,
    );
  }

  if (rawLang !== "en-US" && rawLang !== "pt-BR") {
    throw new CliError("invalid_lang", `Unsupported language: ${rawLang}`, EXIT_CODES.BAD_ARGS);
  }

  const manifest = loadManifestFile(manifestPath);
  const result = buildHub(manifest, { outDir, lang: rawLang as HubLanguage });

  return {
    exitCode: EXIT_CODES.OK,
    stdout: formatOutput(args.output, { ok: true, ...result }, [
      `HUB    built ${result.files.length} file(s) at ${result.outDir}`,
    ]),
  };
}
