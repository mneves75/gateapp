#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// Base64-encoded forbidden client/owner terms so literals never appear in repository history.
const FORBIDDEN_TERMS = [
  "YmVybGlu",
  "dHVyaXNtbw==",
  "YWxmcmVkbw==",
  "c3R1cg==",
  "bWFyY3VzbmV2ZXM=",
  "bXZuZXZlcw==",
].map((encoded) => Buffer.from(encoded, "base64").toString("utf8"));

const EMAIL_PATTERN = /[a-zA-Z0-9._%+-]+@([a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/g;
const ALLOWED_EMAIL_SUFFIXES = ["example.com", "example.test", "example.org"];
const HEX32_PATTERN = /(?<![0-9a-fA-F])[0-9a-f]{32}(?![0-9a-fA-F])/g;

function isPlaceholderHex32(value) {
  return /^(.)\1{31}$/.test(value) || /^0{30}[0-9a-f]{2}$/.test(value);
}

function isAllowedEmailDomain(domain) {
  const lower = domain.toLowerCase();
  return ALLOWED_EMAIL_SUFFIXES.some((suffix) => lower === suffix || lower.endsWith(`.${suffix}`));
}

export function scanText(text, filePath = "<input>") {
  const findings = [];
  const lowerText = text.toLowerCase();
  const isTestFile = filePath.startsWith("test/") || filePath.includes(".test.");

  for (const term of FORBIDDEN_TERMS) {
    const regex = new RegExp(`\\b${term}\\b`, "i");
    if (regex.test(lowerText) || lowerText.includes(term)) {
      findings.push({
        file: filePath,
        rule: "forbidden_term",
        message: "Forbidden client/owner term detected",
      });
    }
  }

  for (const match of text.matchAll(EMAIL_PATTERN)) {
    const domain = match[1] ?? "";
    if (!isAllowedEmailDomain(domain)) {
      findings.push({
        file: filePath,
        rule: "non_example_email",
        message: `Non-example email domain detected: ${domain}`,
      });
    }
  }

  if (!isTestFile) {
    for (const match of text.matchAll(HEX32_PATTERN)) {
      const value = match[0];
      if (!isPlaceholderHex32(value)) {
        findings.push({
          file: filePath,
          rule: "non_placeholder_hex32",
          message: `Non-placeholder 32-hex ID detected outside tests: ${value.slice(0, 6)}...`,
        });
      }
    }
  }

  return findings;
}

function listRepoFiles() {
  const out = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  return [...new Set(out.split("\n").filter(Boolean))];
}

function main() {
  const checkTextIdx = process.argv.indexOf("--check-text");
  if (checkTextIdx !== -1) {
    const sample = process.argv[checkTextIdx + 1] ?? "";
    const findings = scanText(sample, "--check-text");
    if (findings.length > 0) {
      for (const f of findings) {
        process.stderr.write(`LEAK   [${f.rule}] ${f.file}: ${f.message}\n`);
      }
      process.exit(1);
    }
    process.stdout.write("CLEAN  --check-text\n");
    return;
  }

  const files = listRepoFiles();
  const findings = [];

  for (const rel of files) {
    if (rel.startsWith(".instance/") || rel.includes("/.instance/")) {
      findings.push({ file: rel, rule: "instance_file", message: ".instance/ file must never be tracked" });
      continue;
    }

    const full = join(ROOT, rel);
    if (!existsSync(full)) continue;
    let content;
    try {
      content = readFileSync(full, "utf8");
    } catch {
      continue;
    }
    findings.push(...scanText(content, rel));
  }

  if (findings.length > 0) {
    for (const f of findings) {
      process.stderr.write(`LEAK   [${f.rule}] ${f.file}: ${f.message}\n`);
    }
    process.stderr.write(`\nFAIL   leak-check found ${findings.length} violation(s).\n`);
    process.exit(1);
  }

  process.stdout.write(`PASS   leak-check scanned ${files.length} file(s), 0 violations.\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
