#!/usr/bin/env node
/**
 * Mutation checks for security-critical guards.
 *
 * 1. Every targeted test file must pass unmutated, or the run aborts.
 * 2. The runner must classify three control mutants correctly (survivor, syntax error, killed).
 * 3. Every mutant must make at least one previously passing test fail. A timeout, a module that does
 *    not compile, or a crashed runner is INVALID, never KILLED.
 *
 * Mutants are applied in memory by vitest.mutant.config.mjs, so an interrupted run cannot leave a
 * mutated source file behind.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { MUTATIONS } from "./mutations.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const VITEST = join(ROOT, "node_modules", "vitest", "vitest.mjs");
const CONFIG = join(ROOT, "scripts", "vitest.mutant.config.mjs");
const CONCURRENCY = Number(process.env.GATEAPP_MUTATE_CONCURRENCY ?? 6);
const TIMEOUT_MS = 90_000;
/** Failures that show the mutant broke the program instead of a test noticing wrong behavior. */
const NOT_A_KILL =
  /SyntaxError|ReferenceError|TypeError|Transform failed|Failed to load|Cannot find module|timed out/i;
/** Positive evidence that a test assertion disagreed with the mutated code. */
const ASSERTION_FAILURE = /\b(?:AssertionError|ERR_ASSERTION)\b|expected\s+.+\s+to\b/i;

/**
 * Classifies one mutated run against the baseline of the same test file.
 * `run` is { timedOut, exitCode, report } with report = Vitest's JSON report or null.
 */
export function classifyRun(run, baselineTotal) {
  if (run.timedOut) return { verdict: "INVALID", reason: "timed out" };
  if (!run.report) return { verdict: "INVALID", reason: `no Vitest report (exit ${run.exitCode})` };

  const tests = run.report.testResults.flatMap((file) => file.assertionResults);
  if (tests.length !== baselineTotal) {
    const detail = run.report.testResults.map((file) => file.message).find(Boolean) ?? "";
    return {
      verdict: "INVALID",
      reason: `ran ${tests.length} of ${baselineTotal} tests ${detail.split("\n")[0]}`,
    };
  }
  const failed = tests.filter((test) => test.status === "failed");
  if (failed.length === 0) {
    return run.exitCode === 0
      ? { verdict: "SURVIVED", reason: "every test passed" }
      : { verdict: "INVALID", reason: `exit ${run.exitCode} without a failed test` };
  }
  const genuine = failed.find((test) => {
    const firstLine = (test.failureMessages[0] ?? "").split("\n")[0];
    return !NOT_A_KILL.test(firstLine) && ASSERTION_FAILURE.test(firstLine);
  });
  if (run.exitCode !== 1 || !genuine) {
    return { verdict: "INVALID", reason: (failed[0].failureMessages[0] ?? "").split("\n")[0] };
  }
  return { verdict: "KILLED", reason: genuine.fullName };
}

/** Running Vitest processes and the temp directory each one reports into. */
const children = new Map();

function runVitest(testFile, mutant) {
  const dir = mkdtempSync(join(tmpdir(), "gateapp-mutant-"));
  const reportPath = join(dir, "report.json");
  const args = [VITEST, "run", testFile, "--config", CONFIG, "--reporter=json", `--outputFile=${reportPath}`];
  return new Promise((done) => {
    const child = spawn(process.execPath, args, {
      cwd: ROOT,
      env: { ...process.env, GATEAPP_MUTANT: JSON.stringify(mutant) },
      stdio: "ignore",
    });
    children.set(child, dir);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, TIMEOUT_MS);
    child.once("close", (exitCode) => {
      clearTimeout(timer);
      children.delete(child);
      let report = null;
      try {
        report = JSON.parse(readFileSync(reportPath, "utf8"));
      } catch {
        // A missing or truncated report is classified as INVALID.
      }
      rmSync(dir, { recursive: true, force: true });
      done({ timedOut, exitCode, report });
    });
  });
}

async function mapLimited(items, run) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await run(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, CONCURRENCY) }, worker));
  return results;
}

/** Mutants with a known verdict, so a runner that calls everything KILLED cannot pass. */
const CONTROLS = [
  {
    expected: "SURVIVED",
    mutant: {
      file: "packages/gate/src/config.ts",
      target: "const VALID_AUD =",
      replacement: "/* no behavior change */ const VALID_AUD =",
    },
  },
  {
    expected: "INVALID",
    mutant: {
      file: "packages/gate/src/config.ts",
      target: "const VALID_AUD =",
      replacement: "const = VALID_AUD (",
    },
  },
  {
    expected: "KILLED",
    mutant: {
      file: "packages/gate/src/config.ts",
      target: "const VALID_AUD = /^[\\x21-\\x7e]+$/;",
      replacement: "const VALID_AUD = /^$/;",
    },
  },
];
const CONTROL_TEST = "test/gate.unit.test.ts";

async function main() {
  const testFiles = [...new Set([CONTROL_TEST, ...MUTATIONS.map((m) => m.test)])];
  const baselines = new Map();
  await mapLimited(testFiles, async (testFile) => {
    const run = await runVitest(testFile, null);
    const tests = run.report?.testResults.flatMap((file) => file.assertionResults) ?? [];
    const passed = !run.timedOut && run.exitCode === 0 && tests.length > 0;
    if (passed && tests.every((test) => test.status === "passed")) baselines.set(testFile, tests.length);
  });
  for (const testFile of testFiles) {
    const total = baselines.get(testFile);
    process.stdout.write(
      total ? `BASELINE PASS ${testFile} (${total} tests)\n` : `BASELINE FAIL ${testFile}\n`,
    );
  }
  if (baselines.size !== testFiles.length) {
    process.stderr.write("\nAborted: the unmutated test suite must pass before mutants mean anything.\n");
    return 1;
  }

  const controls = await mapLimited(CONTROLS, async ({ expected, mutant }) => {
    const { verdict, reason } = classifyRun(
      await runVitest(CONTROL_TEST, mutant),
      baselines.get(CONTROL_TEST),
    );
    process.stdout.write(`CONTROL  expected ${expected}, got ${verdict} (${reason})\n`);
    return verdict === expected;
  });
  if (controls.includes(false)) {
    process.stderr.write("\nAborted: the runner misclassified a control mutant.\n");
    return 1;
  }

  const counts = { KILLED: 0, SURVIVED: 0, INVALID: 0, ANCHOR_ERROR: 0 };
  await mapLimited(MUTATIONS, async ({ label, test, ...mutant }) => {
    const anchors = readFileSync(join(ROOT, mutant.file), "utf8").split(mutant.target).length - 1;
    const { verdict, reason } =
      anchors === 1
        ? classifyRun(await runVitest(test, mutant), baselines.get(test))
        : { verdict: "ANCHOR_ERROR", reason: `expected 1 occurrence in ${mutant.file}, found ${anchors}` };
    counts[verdict] += 1;
    const line = `${verdict.padEnd(8)} ${label} <- ${reason}\n`;
    (verdict === "KILLED" ? process.stdout : process.stderr).write(line);
  });

  process.stdout.write(
    `\nMutation summary: ${counts.KILLED} killed, ${counts.SURVIVED} survived, ${counts.INVALID} invalid, ${counts.ANCHOR_ERROR} anchor errors (${MUTATIONS.length} total)\n`,
  );
  return counts.KILLED === MUTATIONS.length ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => {
      for (const [child, dir] of children) {
        child.kill("SIGKILL");
        rmSync(dir, { recursive: true, force: true });
      }
      process.exit(signal === "SIGINT" ? 130 : 143);
    });
  }
  process.exitCode = await main();
}
