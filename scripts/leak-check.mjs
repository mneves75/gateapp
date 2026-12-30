#!/usr/bin/env node
/**
 * Scans every tracked (and untracked, non-ignored) file and file name for identifying data.
 *
 * The detectors are structural, so this repository never has to name what it protects. Real names
 * belong in a denylist file outside the repository, passed with APPSGATE_DENYLIST_FILE (one term per
 * line, "#" for comments). A single line may opt out of the email and hex detectors with the marker
 * "appsgate-fixture-ok"; private keys, denylisted terms, and file names have no opt-out.
 */
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const FIXTURE_MARKER = "appsgate-fixture-ok";
const EMAIL_PATTERN = /[a-zA-Z0-9._%+-]+@([a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/g;
const ALLOWED_EMAIL_DOMAINS = ["example.com", "example.test", "example.org"];
const ALLOWED_EXACT_EMAIL_DOMAINS = ["users.noreply.github.com"];
const HEX_PATTERN = /(?<![0-9a-f])(?:[0-9a-f]{64}|[0-9a-f]{32})(?![0-9a-f])/gi;
const PRIVATE_KEY_PATTERN = /BEGIN [A-Z0-9 ]*PRIVATE KEY/;
const LOCKFILES = new Set(["pnpm-lock.yaml", "package-lock.json", "yarn.lock"]);

/** One repeated character, or zeros with a short suffix that numbers the fixture. */
function isPlaceholderHex(value) {
  return /^(.)\1+$/.test(value) || /^0+[0-9a-f]{1,2}$/i.test(value);
}

function isAllowedEmailDomain(domain) {
  const lower = domain.toLowerCase();
  return (
    ALLOWED_EXACT_EMAIL_DOMAINS.includes(lower) ||
    ALLOWED_EMAIL_DOMAINS.some((allowed) => lower === allowed || lower.endsWith(`.${allowed}`))
  );
}

function scanLine(line, { denylist, allowFixtures, isLockfile }) {
  const findings = [];
  const lower = line.toLowerCase();
  if (denylist.some((term) => lower.includes(term))) {
    findings.push({ rule: "denylisted_term", message: "Term from the external denylist" });
  }
  if (PRIVATE_KEY_PATTERN.test(line)) {
    findings.push({ rule: "private_key", message: "Private key header" });
  }
  if (allowFixtures && line.includes(FIXTURE_MARKER)) return findings;

  for (const match of line.matchAll(EMAIL_PATTERN)) {
    if (!isAllowedEmailDomain(match[1])) {
      findings.push({ rule: "non_example_email", message: "Email address outside the example domains" });
    }
  }
  if (!(isLockfile && /\b(?:integrity|resolved|checksum)\b/.test(line))) {
    for (const [value] of line.matchAll(HEX_PATTERN)) {
      if (isPlaceholderHex(value)) continue;
      findings.push(
        value.length === 32
          ? {
              rule: "account_id_hex32",
              message: `32-hex value ${value.slice(0, 4)}... looks like an account ID`,
            }
          : {
              rule: "access_aud_hex64",
              message: `64-hex value ${value.slice(0, 4)}... looks like an Access AUD`,
            },
      );
    }
  }
  return findings;
}

export function scanText(text, file = "<input>", denylist = []) {
  const options = { denylist, allowFixtures: true, isLockfile: LOCKFILES.has(basename(file)) };
  // NUL bytes are dropped so UTF-16 text cannot hide a match.
  return text
    .replaceAll("\0", "")
    .split(/\r\n|\r|\n/)
    .flatMap((line, index) =>
      scanLine(line, options).map((finding) => ({ ...finding, file: `${file}:${index + 1}` })),
    );
}

export function scanFileName(file, denylist = []) {
  const findings = scanLine(file, { denylist, allowFixtures: false, isLockfile: false });
  if (file.toLowerCase().split("/").includes(".instance")) {
    findings.push({ rule: "instance_file", message: ".instance/ files must never be tracked" });
  }
  return findings.map((finding) => ({ ...finding, file, message: `${finding.message} (in file name)` }));
}

function loadDenylist(root) {
  const path = process.env.APPSGATE_DENYLIST_FILE;
  if (!path) return [];
  const real = realpathSync(path);
  if (!relative(realpathSync(root), real).startsWith("..")) {
    throw new Error("APPSGATE_DENYLIST_FILE must be stored outside the repository");
  }
  const terms = readFileSync(real, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim().toLowerCase())
    .filter((line) => line && !line.startsWith("#"));
  if (terms.length === 0) throw new Error("APPSGATE_DENYLIST_FILE contains no terms");
  return terms;
}

function scanRepository(root, denylist) {
  const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const names = [...new Set(files.split("\0").filter(Boolean))];
  if (names.length === 0) throw new Error("git lists no files to scan");

  const findings = names.flatMap((name) => {
    const nameFindings = scanFileName(name, denylist);
    let content;
    try {
      const full = join(root, name);
      content = lstatSync(full).isSymbolicLink() ? readlinkSync(full) : readFileSync(full, "utf8");
    } catch (err) {
      const message = `Listed by git but unreadable (${err.code ?? "unknown error"})`;
      return [...nameFindings, { file: name, rule: "unreadable_file", message }];
    }
    return [...nameFindings, ...scanText(content, name, denylist)];
  });
  return { count: names.length, findings };
}

function flagValue(name) {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : (process.argv[index + 1] ?? "");
}

function main() {
  const root = resolve(flagValue("--root") ?? join(dirname(fileURLToPath(import.meta.url)), ".."));
  const denylist = loadDenylist(root);
  const sample = flagValue("--check-text");
  const { count, findings } =
    sample === undefined
      ? scanRepository(root, denylist)
      : { count: 1, findings: scanText(sample, "--check-text", denylist) };

  for (const { rule, file, message } of findings) {
    process.stderr.write(`LEAK   [${rule}] ${file}: ${message}\n`);
  }
  if (findings.length > 0) {
    process.stderr.write(`\nFAIL   leak-check found ${findings.length} violation(s).\n`);
    process.exitCode = 1;
    return;
  }
  const denylistNote = denylist.length
    ? `${denylist.length} external denylist term(s)`
    : "no external denylist";
  process.stdout.write(
    sample === undefined
      ? `PASS   leak-check scanned ${count} file(s) and their names, 0 violations (${denylistNote}).\n`
      : "CLEAN  --check-text\n",
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`FAIL   leak-check could not complete: ${err.message}\n`);
    process.exitCode = 1;
  }
}
