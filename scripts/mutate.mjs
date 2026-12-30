#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const VITEST = join(ROOT, "node_modules", ".bin", "vitest");

/**
 * Targeted mutation anchors across security-critical verification, config, guard, and drift logic.
 * Every mutation MUST cause its targeted test file to fail (exit code !== 0).
 */
const MUTATIONS = [
  // packages/gate/src/config.ts
  [
    "config allows missing aud check",
    "packages/gate/src/config.ts",
    "if (!teamUrlInput || !aud || !VALID_AUD.test(aud)) return null;",
    "if (!teamUrlInput) return null;",
    "test/gate.unit.test.ts",
  ],
  [
    "config skips forbidden URL syntax check",
    "packages/gate/src/config.ts",
    "if (hasForbiddenUrlSyntax(teamUrlInput)) return null;",
    "if (false) return null;",
    "test/gate.unit.test.ts",
  ],
  [
    "config allows non-empty pathname",
    "packages/gate/src/config.ts",
    'if (parsed.pathname !== "/") return null;',
    "if (false) return null;",
    "test/gate.unit.test.ts",
  ],
  [
    "config allows arbitrary https domain",
    "packages/gate/src/config.ts",
    "if (!CLOUDFLARE_ACCESS_HOST.test(lowerHost)) return null;",
    "if (false) return null;",
    "test/gate.unit.test.ts",
  ],
  [
    "config allows loopback teamUrl on non-loopback host",
    "packages/gate/src/config.ts",
    "if (!isLoopbackHost(requestHost)) return null;",
    "if (false) return null;",
    "test/gate.unit.test.ts",
  ],
  [
    "config allows https port override",
    "packages/gate/src/config.ts",
    'if (parsed.port !== "") return null;',
    "if (false) return null;",
    "test/gate.unit.test.ts",
  ],
  [
    "config allows non-loopback http teamUrl on loopback host",
    "packages/gate/src/config.ts",
    "if (!isLoopbackHost(parsed.host)) return null;",
    "if (false) return null;",
    "test/gate.unit.test.ts",
  ],

  // packages/gate/src/access.ts
  [
    "access drops MAX_JWT_BYTES cap",
    "packages/gate/src/access.ts",
    "if (!token || token.length > MAX_JWT_BYTES || encoder.encode(token).byteLength > MAX_JWT_BYTES) {\n    return null;\n  }",
    "if (!token) {\n    return null;\n  }",
    "test/gate.unit.test.ts",
  ],
  [
    "access allows non-RS256 algorithm",
    "packages/gate/src/access.ts",
    'algorithms: ["RS256"],\n      requiredClaims: ["exp", "email"],',
    'requiredClaims: ["exp", "email"],',
    "test/gate.unit.test.ts",
  ],
  [
    "access skips audience check on human JWT",
    "packages/gate/src/access.ts",
    'audience: config.aud,\n      algorithms: ["RS256"],\n      requiredClaims: ["exp", "email"],',
    'algorithms: ["RS256"],\n      requiredClaims: ["exp", "email"],',
    "test/gate.unit.test.ts",
  ],
  [
    "access skips issuer check on human JWT",
    "packages/gate/src/access.ts",
    'issuer: config.teamUrl,\n      audience: config.aud,\n      algorithms: ["RS256"],\n      requiredClaims: ["exp", "email"],',
    'audience: config.aud,\n      algorithms: ["RS256"],\n      requiredClaims: ["exp", "email"],',
    "test/gate.unit.test.ts",
  ],
  [
    "access accepts non-app type claim",
    "packages/gate/src/access.ts",
    'if (payload.type !== undefined && payload.type !== "app") return null;',
    "if (false) return null;",
    "test/gate.unit.test.ts",
  ],
  [
    "access uses Unicode-wide toLowerCase",
    "packages/gate/src/access.ts",
    'return raw.replace(/^[ \\t]+|[ \\t]+$/g, "").replace(/[A-Z]/g, (c) => c.toLowerCase());',
    "return raw.trim().toLowerCase();",
    "test/gate.unit.test.ts",
  ],
  [
    "access drops exact domain match in allowlist",
    "packages/gate/src/access.ts",
    "if (domain === cleanDomain) {",
    "if (domain.endsWith(cleanDomain)) {",
    "test/gate.unit.test.ts",
  ],
  [
    "access skips multiple-@ check",
    "packages/gate/src/access.ts",
    'if (at <= 0 || at !== email.lastIndexOf("@")) return false;',
    "if (at <= 0) return false;",
    "test/gate.unit.test.ts",
  ],
  [
    "service token skips common_name allowlist",
    "packages/gate/src/access.ts",
    "if (allowed.size === 0 || !allowed.has(commonName)) {",
    "if (false) {",
    "test/gate.unit.test.ts",
  ],
  [
    "service token skips type check",
    "packages/gate/src/access.ts",
    'if (payload.type !== undefined && payload.type !== "app") {\n      return { status: "invalid" };\n    }',
    'if (false) {\n      return { status: "invalid" };\n    }',
    "test/gate.unit.test.ts",
  ],

  // packages/cli/src/guard.ts
  [
    "guard allows multi-account token",
    "packages/cli/src/guard.ts",
    "if (record.result.length !== 1) {",
    "if (record.result.length < 1) {",
    "test/cli.test.ts",
  ],
  [
    "guard skips token accountId equality",
    "packages/cli/src/guard.ts",
    "if (id !== expectedAccountId.toLowerCase()) {",
    "if (false) {",
    "test/cli.test.ts",
  ],
  [
    "guard allows non-self_hosted Access app",
    "packages/cli/src/guard.ts",
    'if (liveApp.type !== "self_hosted") {',
    "if (false) {",
    "test/cli.test.ts",
  ],
  [
    "guard skips Access AUD equality",
    "packages/cli/src/guard.ts",
    "if (!appSpec.accessAud || liveApp.aud !== appSpec.accessAud) {",
    "if (false) {",
    "test/cli.test.ts",
  ],
  [
    "guard allows everyone Access rule",
    "packages/cli/src/guard.ts",
    'if (keys.includes("everyone")) {',
    "if (false) {",
    "test/cli.test.ts",
  ],
  [
    "guard allows undeclared non_identity policy",
    "packages/cli/src/guard.ts",
    "if (nonIdentityPolicies.length > 0 && declaredServicePolicies.length === 0) {",
    "if (false) {",
    "test/cli.test.ts",
  ],
  [
    "guard ignores DROP TABLE classification",
    "packages/cli/src/guard.ts",
    '{ pattern: /\\bDROP\\s+TABLE\\b/i, label: "DROP TABLE" },',
    "",
    "test/cli.test.ts",
  ],
  [
    "guard ignores deleted_classes DO classification",
    "packages/cli/src/guard.ts",
    '{ pattern: /["\']?deleted_classes["\']?\\s*:/i, label: "Durable Object deleted_classes" },',
    "",
    "test/cli.test.ts",
  ],

  // packages/cli/src/drift.ts
  [
    "drift ignores anonymous 200 bypass",
    "packages/cli/src/drift.ts",
    "if (liveState.anonymousProbeStatus === 200) {",
    "if (false) {",
    "test/cli.test.ts",
  ],
  [
    "drift ignores workers_dev enabled in custom-domain mode",
    "packages/cli/src/drift.ts",
    'if (fleet.mode === "custom-domain" && liveState.workersDevEnabled === true) {',
    "if (false) {",
    "test/cli.test.ts",
  ],
  [
    "drift ignores preview_urls enabled",
    "packages/cli/src/drift.ts",
    "if (liveState.previewUrlsEnabled === true) {",
    "if (false) {",
    "test/cli.test.ts",
  ],
  [
    "drift ignores stale gate version",
    "packages/cli/src/drift.ts",
    "if (compareSemver(liveState.gateVersion, requiredGate) < 0) {",
    "if (false) {",
    "test/cli.test.ts",
  ],
];

let killed = 0;
let survived = 0;
let skipped = 0;

for (const [label, relFile, target, replacement, testFile] of MUTATIONS) {
  const absFile = join(ROOT, relFile);
  const original = readFileSync(absFile, "utf8");
  const occurrences = original.split(target).length - 1;
  if (occurrences !== 1) {
    process.stderr.write(
      `ANCHOR_ERROR [${label}] expected 1 occurrence in ${relFile}, found ${occurrences}\n`,
    );
    skipped += 1;
    continue;
  }

  const mutated = original.replace(target, replacement);
  try {
    writeFileSync(absFile, mutated, "utf8");
    const res = spawnSync(VITEST, ["run", testFile], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30_000,
    });
    if (res.status !== 0) {
      killed += 1;
      process.stdout.write(`KILLED   ${label}\n`);
    } else {
      survived += 1;
      process.stderr.write(`SURVIVED ${label} (${relFile} -> ${testFile})\n`);
    }
  } finally {
    writeFileSync(absFile, original, "utf8");
  }
}

process.stdout.write(
  `\nMutation summary: ${killed} killed, ${survived} survived, ${skipped} anchor errors (${MUTATIONS.length} total)\n`,
);
process.exit(survived === 0 && skipped === 0 ? 0 : 1);
