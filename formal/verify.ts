#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const EVERYSTATE = join(ROOT, "node_modules", ".bin", "everystate");
const TLA = join(ROOT, "node_modules", ".bin", "tla");

const MODELS = [
  {
    name: "ReleaseLifecycle",
    tla: "formal/tla/ReleaseLifecycle.tla",
    cfg: "formal/tla/ReleaseLifecycle.cfg",
    snapshot: "formal/everystate/release-lifecycle.json",
    tlaTs: "formal/tla/ReleaseLifecycle.tla.ts",
    tlaTsReplay: {
      source: "release-lifecycle.ts",
      target: "if (event.crossesOneWay || isOneWayRisk(state.migrationRisk)) {",
      replacement: "if (event.crossesOneWay) {",
      expectedInvariant: "rollbackNeverCrossesOneWay",
    },
    bugReplays: [
      { variant: "skip-digest", expectedInvariant: "StaleDigestNeverApplies" },
      { variant: "rollback-one-way", expectedInvariant: "RollbackNeverCrossesOneWay" },
      { variant: "auto-restore-d1", expectedInvariant: "NeverAutoRestoresD1" },
      { variant: "ignore-one-way", expectedInvariant: "OneWayRequiresOptIn" },
    ],
  },
  {
    name: "SetupOwnership",
    tla: "formal/tla/SetupOwnership.tla",
    cfg: "formal/tla/SetupOwnership.cfg",
    snapshot: "formal/everystate/setup-ownership.json",
    tlaTs: "formal/tla/SetupOwnership.tla.ts",
    tlaTsReplay: {
      source: "setup-ownership.ts",
      target:
        'state.phase !== "policy_verified" ||\n        !state.targetOwned ||\n        !state.audVerified ||\n        !state.policyVerified\n',
      replacement: "!state.targetOwned\n",
      expectedInvariant: "routeNeverActivatesBeforeAccessVerified",
    },
    bugReplays: [
      { variant: "route-before-access", expectedInvariant: "NeverActivateRouteBeforeAccessVerified" },
      { variant: "mutate-foreign", expectedInvariant: "NeverMutateForeignResource" },
    ],
  },
] as const;

interface EverystateResult {
  ok: boolean;
  states?: number;
  distinctStates?: number;
  generated?: number;
  violation?: { name?: string; invariant?: string; message?: string };
  error?: { name?: string; invariant?: string; message?: string };
  raw: string;
}

function runEverystate(tlaPath: string, cfgPath: string): EverystateResult {
  let stdout = "";
  let exitOk = true;
  try {
    stdout = execFileSync(EVERYSTATE, ["-deadlock", "-json", "-config", cfgPath, tlaPath], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 120_000,
    });
  } catch (err: unknown) {
    exitOk = false;
    const e = err as { stdout?: string; stderr?: string };
    stdout = `${e.stdout ?? ""}\n${e.stderr ?? ""}`.trim();
  }

  try {
    const parsed = JSON.parse(stdout) as Record<string, unknown>;
    const distinctStates =
      typeof parsed.distinct === "number"
        ? parsed.distinct
        : typeof parsed.distinctStates === "number"
          ? parsed.distinctStates
          : typeof parsed.states_distinct === "number"
            ? parsed.states_distinct
            : undefined;
    const generated =
      typeof parsed.generated === "number"
        ? parsed.generated
        : typeof parsed.states_generated === "number"
          ? parsed.states_generated
          : typeof parsed.states === "number"
            ? parsed.states
            : undefined;
    return {
      ok:
        exitOk && parsed.result !== "violation" && parsed.ok !== false && !parsed.error && !parsed.violation,
      distinctStates,
      generated,
      violation: parsed.violation as EverystateResult["violation"],
      error: parsed.error as EverystateResult["error"],
      raw: stdout,
    };
  } catch {
    return { ok: exitOk && stdout.includes("No error"), raw: stdout };
  }
}

function runTlaTs(full: string): { ok: boolean; summary: string; raw: string } {
  try {
    const stdout = execFileSync(TLA, ["-workers", "1", full], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 120_000,
    });
    const ok = stdout.includes("Model checking completed. No error has been found.");
    const stats = /(\d+)\s+states generated,\s+(\d+)\s+distinct states found/.exec(stdout);
    return {
      ok,
      raw: stdout,
      summary: ok
        ? `${stats?.[2] ?? "?"} distinct states, ${stats?.[1] ?? "?"} generated, 0 invariant violations.`
        : stdout.trim().split("\n").slice(-3).join(" | "),
    };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    const raw = `${e.stdout ?? ""}\n${e.stderr ?? ""}`.trim();
    return { ok: false, raw, summary: raw.split("\n").slice(0, 6).join(" | ") || String(e.message) };
  }
}

const writeSnapshots = process.argv.includes("--write-snapshots");
let allOk = true;

for (const model of MODELS) {
  const tlaAbs = join(ROOT, model.tla);
  const cfgAbs = join(ROOT, model.cfg);
  const res = runEverystate(tlaAbs, cfgAbs);
  if (!res.ok) {
    allOk = false;
    console.error(`FAIL  everystate ${model.name}: ${res.raw}`);
  } else {
    console.log(
      `PASS  everystate ${model.name}: ${res.distinctStates ?? "?"} distinct states, ${res.generated ?? "?"} generated, 0 violations.`,
    );
  }

  if (writeSnapshots && res.ok) {
    mkdirSync(dirname(join(ROOT, model.snapshot)), { recursive: true });
    writeFileSync(
      join(ROOT, model.snapshot),
      `${JSON.stringify(
        {
          model: model.name,
          spec: model.tla,
          config: model.cfg,
          result: "pass",
          distinctStates: res.distinctStates ?? null,
          generatedStates: res.generated ?? null,
          raw: JSON.parse(res.raw),
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
  } else {
    const snap = JSON.parse(readFileSync(join(ROOT, model.snapshot), "utf8")) as {
      result?: string;
      distinctStates?: number | null;
    };
    if (
      snap.result !== "pass" ||
      (res.distinctStates !== undefined && snap.distinctStates !== res.distinctStates)
    ) {
      allOk = false;
      console.error(
        `FAIL  snapshot mismatch ${model.snapshot}: expected ${snap.distinctStates}, got ${res.distinctStates}`,
      );
    }
  }

  // Negative-control bug replays
  const tmpDir = mkdtempSync(join(tmpdir(), "gateapp-formal-"));
  try {
    const baseCfg = readFileSync(cfgAbs, "utf8");
    for (const replay of model.bugReplays) {
      const bugCfg = join(tmpDir, `${model.name}-${replay.variant}.cfg`);
      writeFileSync(
        bugCfg,
        baseCfg.replace('BugVariant = "none"', `BugVariant = "${replay.variant}"`),
        "utf8",
      );
      const replayRes = runEverystate(tlaAbs, bugCfg);
      const caught = !replayRes.ok && replayRes.raw.includes(replay.expectedInvariant);
      if (!caught) {
        allOk = false;
        console.error(
          `MISSED replay ${model.name}/${replay.variant}: expected ${replay.expectedInvariant}, got ${replayRes.raw}`,
        );
      } else {
        console.log(`CAUGHT replay ${model.name}/${replay.variant} -> ${replay.expectedInvariant}`);
      }
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  const tsRes = runTlaTs(join(ROOT, model.tlaTs));
  if (!tsRes.ok) {
    allOk = false;
    console.error(`FAIL  tla-ts ${model.tlaTs}: ${tsRes.summary}`);
  } else {
    console.log(`PASS  tla-ts ${model.tlaTs}: ${tsRes.summary}`);
  }

  // Negative control for the TypeScript models: weaken the real production guard in a throwaway copy.
  const { source, target, replacement, expectedInvariant } = model.tlaTsReplay;
  const copyDir = mkdtempSync(join(tmpdir(), "gateapp-formal-ts-"));
  try {
    cpSync(join(ROOT, "formal"), join(copyDir, "formal"), { recursive: true });
    const sourcePath = join(copyDir, "formal", source);
    const original = readFileSync(sourcePath, "utf8");
    if (original.split(target).length !== 2) {
      throw new Error(`tla-ts replay anchor must occur exactly once in ${source}: ${target}`);
    }
    writeFileSync(sourcePath, original.replace(target, replacement), "utf8");
    const weakened = runTlaTs(join(copyDir, model.tlaTs));
    if (weakened.ok || !weakened.raw.includes(`Invariant ${expectedInvariant} is violated`)) {
      allOk = false;
      console.error(
        `MISSED tla-ts replay ${model.name}: expected ${expectedInvariant}, got ${weakened.summary}`,
      );
    } else {
      console.log(`CAUGHT tla-ts replay ${model.name} -> ${expectedInvariant}`);
    }
  } finally {
    rmSync(copyDir, { recursive: true, force: true });
  }
}

process.exit(allOk ? 0 : 1);
