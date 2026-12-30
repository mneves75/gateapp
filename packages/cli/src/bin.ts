#!/usr/bin/env node
import { runApply } from "./commands/apply.js";
import { runDoctor } from "./commands/doctor.js";
import { runHub } from "./commands/hub.js";
import { runNew } from "./commands/new.js";
import { runPlan } from "./commands/plan.js";
import { runRollback } from "./commands/rollback.js";
import { runValidate } from "./commands/validate.js";
import { CliError, EXIT_CODES } from "./exit-codes.js";
import { formatOutput, parseArgs } from "./output.js";

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  const command = rawArgs[0];
  const rest = parseArgs(rawArgs.slice(1));

  if (!command || command === "--help" || command === "-h") {
    process.stdout.write(
      [
        "gateapp v0.1.0 — Fail-closed Cloudflare Access fleet CLI",
        "",
        "Commands:",
        "  validate <manifest>",
        "  plan <manifest> --app <id>",
        "  apply <manifest> --app <id> --digest <sha256> --account <accountId> [--allow-one-way] [--dry-run]",
        "  doctor <manifest> [--app <id>] [--live]",
        "  rollback <manifest> --app <id> [--dry-run]",
        "  new --kind gated-static|worker --id <id> --name <name> --hostname <host> --out <dir>",
        "  hub build <manifest> --out <dir> [--lang en-US|pt-BR]",
        "",
        "Options:",
        "  --output text|json",
        "",
      ].join("\n"),
    );
    return;
  }

  let result: { exitCode: number; stdout: string };
  switch (command) {
    case "validate":
      result = runValidate(rest);
      break;
    case "plan":
      result = runPlan(rest);
      break;
    case "apply":
      result = await runApply(rest);
      break;
    case "doctor":
      result = await runDoctor(rest);
      break;
    case "rollback":
      result = await runRollback(rest);
      break;
    case "new":
      result = runNew(rest);
      break;
    case "hub":
      result = runHub(rest);
      break;
    default:
      throw new CliError("unknown_command", `Unknown command: ${command}`, EXIT_CODES.BAD_ARGS);
  }

  process.stdout.write(result.stdout);
  process.exitCode = result.exitCode;
}

main().catch((err: unknown) => {
  const args = process.argv.slice(2);
  const outputFlag =
    args.includes("--output=json") ||
    args.some((arg: string, i: number) => arg === "--output" && args[i + 1] === "json")
      ? "json"
      : "text";
  if (err instanceof CliError) {
    const issueLines =
      err.code === "manifest_invalid" && Array.isArray(err.details)
        ? err.details.map(
            (issue: { path?: string; message?: string }) =>
              `  - ${issue.path || "<root>"}: ${issue.message ?? "invalid"}`,
          )
        : [];
    process.stderr.write(
      formatOutput(outputFlag, { ok: false, code: err.code, message: err.message, details: err.details }, [
        `ERROR [${err.code}]: ${err.message}`,
        ...issueLines,
      ]),
    );
    process.exitCode = err.exitCode;
    return;
  }
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(
    formatOutput(outputFlag, { ok: false, code: "internal", message }, [`ERROR: ${message}`]),
  );
  process.exitCode = EXIT_CODES.NETWORK;
});
