import { CliError, EXIT_CODES } from "./exit-codes.js";

export type OutputFormat = "text" | "json";

export interface ParsedArgs {
  readonly positionals: string[];
  readonly flags: Map<string, string | boolean>;
  readonly output: OutputFormat;
}

/** Flags that never take a value, so a following positional is not swallowed. */
const BOOLEAN_FLAGS = new Set(["allow-one-way", "dry-run", "live"]);

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;

    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }

    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        flags.set(arg.slice(2, eq), arg.slice(eq + 1));
      } else {
        const name = arg.slice(2);
        const next = argv[i + 1];
        if (!BOOLEAN_FLAGS.has(name) && next !== undefined && !next.startsWith("--")) {
          flags.set(name, next);
          i += 1;
        } else {
          flags.set(name, true);
        }
      }
      continue;
    }

    positionals.push(arg);
  }

  const rawOutput = flags.get("output");
  let output: OutputFormat = "text";
  if (rawOutput !== undefined) {
    if (rawOutput !== "text" && rawOutput !== "json") {
      throw new CliError("bad_output", `Invalid --output value: ${String(rawOutput)}`, EXIT_CODES.BAD_ARGS);
    }
    output = rawOutput;
  }

  return { positionals, flags, output };
}

export function getStringFlag(args: ParsedArgs, name: string): string | undefined {
  const val = args.flags.get(name);
  return typeof val === "string" ? val : undefined;
}

export function getBoolFlag(args: ParsedArgs, name: string): boolean {
  const val = args.flags.get(name);
  if (val === undefined || val === "false") return false;
  if (val === true || val === "true") return true;
  throw new CliError("bad_flag", `--${name} does not take the value "${val}"`, EXIT_CODES.BAD_ARGS);
}

/** Rejects misspelled flags, so a typo such as --dryrun cannot turn a preflight into a deploy. */
export function assertKnownFlags(args: ParsedArgs, known: readonly string[]): void {
  const unknown = [...args.flags.keys()].filter((name) => name !== "output" && !known.includes(name));
  if (unknown.length > 0) {
    throw new CliError(
      "unknown_flag",
      `Unknown flag(s): ${unknown.map((name) => `--${name}`).join(", ")}`,
      EXIT_CODES.BAD_ARGS,
    );
  }
}

export function formatOutput(format: OutputFormat, payload: unknown, textLines: readonly string[]): string {
  if (format === "json") {
    return `${JSON.stringify(payload, null, 2)}\n`;
  }
  return `${textLines.join("\n")}\n`;
}
