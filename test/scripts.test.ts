import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, onTestFinished } from "vitest";

const ROOT = resolve(import.meta.dirname, "..");
const LEAK_CHECK = join(ROOT, "scripts", "leak-check.mjs");
const HEX32 = "4f3c2a1b9d8e7f605142332415069788"; // gateapp-fixture-ok
const HEX64 = `${HEX32}${HEX32}`;
const EMAIL = ["ops", "not-example.net"].join("@");

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "gateapp-scripts-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function leakCheck(args: string[], env: Record<string, string> = {}) {
  return spawnSync(process.execPath, [LEAK_CHECK, ...args], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", ...env },
  });
}

function repoWith(files: Record<string, string>): string {
  const dir = tempDir();
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" };
  execFileSync("git", ["init", "--quiet"], { cwd: dir, env });
  execFileSync("git", ["add", "-A", "-f"], { cwd: dir, env });
  return dir;
}

describe("leak-check", () => {
  it("negative control catches non-example email, account IDs, AUDs, and private keys in any case", () => {
    const text = [
      `contact=${EMAIL}`,
      `account=${HEX32.toUpperCase()}`,
      `aud=${HEX64}`,
      ["-----BEGIN RSA", "PRIVATE KEY-----"].join(" "),
    ].join("\n");
    const bad = leakCheck(["--check-text", text]);
    expect(bad.status).toBe(1);
    for (const [line, rule] of [
      [1, "non_example_email"],
      [2, "account_id_hex32"],
      [3, "access_aud_hex64"],
      [4, "private_key"],
    ]) {
      expect(bad.stderr).toContain(`[${rule}] --check-text:${line}`);
    }
    expect(bad.stderr).not.toContain(EMAIL);
  });

  it("accepts example data, placeholders, Git hashes, and single marked fixture lines", () => {
    const ok = leakCheck([
      "--check-text",
      [
        "client=acme email=ops@acme.example.com id=00000000000000000000000000000000",
        "1234+user@users.noreply.github.com",
        `aud=${"0".repeat(63)}1 sha=${"ab12".repeat(10)}`,
        `synthetic=${HEX32} gateapp-fixture-ok`,
      ].join("\n"),
    ]);
    expect(ok.stderr).toBe("");
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain("CLEAN");

    const unmarked = leakCheck(["--check-text", `gateapp-fixture-ok\n${HEX32}`]);
    expect(unmarked.stderr).toContain("--check-text:2");
  });

  it("scans tests and file names, and refuses tracked .instance/ files", () => {
    const res = leakCheck([
      "--root",
      repoWith({
        "test/a.test.ts": `const id = "${HEX32}";`,
        [`docs/${EMAIL}.md`]: "",
        "fleet/.instance/receipts/a.json": "{}",
        "ok.txt": "fine",
      }),
    ]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("[account_id_hex32] test/a.test.ts:1");
    expect(res.stderr).toContain("[non_example_email] docs/");
    expect(res.stderr).toContain("[instance_file] fleet/.instance/");
    expect(res.stderr).not.toContain("ok.txt");
  });

  it("fails closed on a file it cannot read and scans symlink targets", () => {
    const dir = repoWith({ "gone.txt": "secret", "ok.txt": "fine" });
    expect(leakCheck(["--root", dir]).status).toBe(0);
    rmSync(join(dir, "gone.txt"));
    symlinkSync(`/home/${EMAIL}`, join(dir, "link"));
    const res = leakCheck(["--root", dir]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("[unreadable_file] gone.txt");
    expect(res.stderr).toContain("[non_example_email] link:1");
  });

  it("applies an external denylist without echoing its terms, and fails closed when it is unusable", () => {
    const repo = repoWith({ "a.txt": "Built for ZEBRACORP gateapp-fixture-ok", "ok.txt": "fine" });
    const list = join(tempDir(), "denylist.txt");
    writeFileSync(list, "# clients\nZebraCorp\n");
    const denied = leakCheck(["--root", repo], { GATEAPP_DENYLIST_FILE: list });
    expect(denied.status).toBe(1);
    expect(denied.stderr).toContain("[denylisted_term] a.txt:1");
    expect(denied.stderr.toLowerCase()).not.toContain("zebracorp");
    expect(leakCheck(["--root", repo]).status).toBe(0);

    writeFileSync(join(repo, "inside.txt"), "ZebraCorp\n");
    const empty = join(tempDir(), "empty.txt");
    writeFileSync(empty, "# nothing\n");
    for (const path of [`${list}.missing`, join(repo, "inside.txt"), empty]) {
      const res = leakCheck(["--root", repo], { GATEAPP_DENYLIST_FILE: path });
      expect(res.status, path).toBe(1);
      expect(res.stderr).toContain("could not complete");
    }
  });
});

describe("mutation runner classification", async () => {
  const { classifyRun } = await import(pathToFileURL(join(ROOT, "scripts/mutate.mjs")).href);
  const verdict = (tests: [string, string?][], run: Record<string, unknown> = {}) =>
    classifyRun(
      {
        timedOut: false,
        exitCode: 1,
        report: {
          testResults: [
            {
              message: "",
              assertionResults: tests.map(([status, message]) => ({
                status,
                fullName: "t",
                failureMessages: message ? [message] : [],
              })),
            },
          ],
        },
        ...run,
      },
      2,
    ).verdict;
  const assertion: [string, string] = ["failed", "AssertionError: expected true to be false"];

  it("counts only a genuine test failure as a kill", () => {
    expect(verdict([assertion, ["passed"]])).toBe("KILLED");
    expect(verdict([["passed"], ["passed"]], { exitCode: 0 })).toBe("SURVIVED");
  });

  it("calls timeouts, crashes, lost tests, and compile errors invalid", () => {
    expect(verdict([assertion, ["passed"]], { timedOut: true })).toBe("INVALID");
    expect(verdict([], { report: null })).toBe("INVALID");
    expect(verdict([assertion])).toBe("INVALID");
    expect(verdict([assertion, ["passed"]], { exitCode: 134 })).toBe("INVALID");
    expect(verdict([["passed"], ["passed"]])).toBe("INVALID");
    expect(verdict([["failed", "ReferenceError: x is not defined"], ["passed"]])).toBe("INVALID");
    expect(verdict([["failed", "TypeError: Cannot read properties of undefined"], ["passed"]])).toBe(
      "INVALID",
    );
    expect(verdict([["failed", "Error: Test timed out in 30000ms."], ["passed"]])).toBe("INVALID");
  });

  it("leaves every source file untouched when interrupted while mutants run", async () => {
    const files = ["packages/gate/src/config.ts", "packages/gate/src/access.ts", "packages/cli/src/guard.ts"];
    const read = () => files.map((file) => readFileSync(join(ROOT, file), "utf8"));
    const before = read();
    const tempRoot = tempDir();
    const child = spawn(process.execPath, [join(ROOT, "scripts/mutate.mjs")], {
      env: { ...process.env, TMPDIR: tempRoot },
      stdio: ["ignore", "pipe", "ignore"],
    });
    // The first CONTROL line means mutated runs are in flight.
    await new Promise<void>((started) => {
      child.stdout.on("data", (chunk) => String(chunk).includes("CONTROL") && started());
    });
    const exit = new Promise((done) => child.once("close", done));
    child.kill("SIGTERM");
    expect(await exit).toBe(143);
    expect(read()).toEqual(before);
    expect(readdirSync(tempRoot).filter((name) => name.startsWith("gateapp-mutant-"))).toEqual([]);
  });
});
