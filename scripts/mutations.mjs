/**
 * Mutants of security-critical guards. Each must make a test in `test` fail.
 * `target` must occur exactly once in `file`.
 */
const define = (file, test, mutants) =>
  mutants.map(([label, target, replacement]) => ({ label, file, test, target, replacement }));

export const MUTATIONS = [
  ...define("packages/gate/src/config.ts", "test/gate.unit.test.ts", [
    [
      "config allows missing aud check",
      "if (!teamUrlInput || !aud || !VALID_AUD.test(aud)) return null;",
      "if (!teamUrlInput) return null;",
    ],
    [
      "config skips forbidden URL syntax check",
      "if (hasForbiddenUrlSyntax(teamUrlInput)) return null;",
      "if (false) return null;",
    ],
    [
      "config allows non-empty pathname",
      'if (parsed.pathname !== "/") return null;',
      "if (false) return null;",
    ],
    [
      "config allows arbitrary https domain",
      "if (!CLOUDFLARE_ACCESS_HOST.test(lowerHost)) return null;",
      "if (false) return null;",
    ],
    [
      "config allows loopback teamUrl on non-loopback host",
      "if (!isLoopbackHost(requestHost)) return null;",
      "if (false) return null;",
    ],
    ["config allows https port override", 'if (parsed.port !== "") return null;', "if (false) return null;"],
    [
      "config allows non-loopback http teamUrl on loopback host",
      "if (!isLoopbackHost(parsed.host)) return null;",
      "if (false) return null;",
    ],
  ]),

  ...define("packages/gate/src/access.ts", "test/gate.unit.test.ts", [
    [
      "access drops MAX_JWT_BYTES cap",
      "if (!token || token.length > MAX_JWT_BYTES || encoder.encode(token).byteLength > MAX_JWT_BYTES) {\n    return null;\n  }",
      "if (!token) {\n    return null;\n  }",
    ],
    [
      "access allows non-RS256 algorithm",
      'algorithms: ["RS256"],\n      requiredClaims: ["exp", "email"],',
      'requiredClaims: ["exp", "email"],',
    ],
    [
      "access skips audience check on human JWT",
      'audience: config.aud,\n      algorithms: ["RS256"],\n      requiredClaims: ["exp", "email"],',
      'algorithms: ["RS256"],\n      requiredClaims: ["exp", "email"],',
    ],
    [
      "access skips issuer check on human JWT",
      'issuer: config.teamUrl,\n      audience: config.aud,\n      algorithms: ["RS256"],\n      requiredClaims: ["exp", "email"],',
      'audience: config.aud,\n      algorithms: ["RS256"],\n      requiredClaims: ["exp", "email"],',
    ],
    [
      "access accepts non-app type claim",
      'if (payload.type !== undefined && payload.type !== "app") return null;',
      "if (false) return null;",
    ],
    [
      "access uses Unicode-wide toLowerCase",
      'return raw.replace(/^[ \\t]+|[ \\t]+$/g, "").replace(/[A-Z]/g, (c) => c.toLowerCase());',
      "return raw.trim().toLowerCase();",
    ],
    [
      "access drops exact domain match in allowlist",
      "if (domain === cleanDomain) {",
      "if (domain.endsWith(cleanDomain)) {",
    ],
    [
      "access skips multiple-@ check",
      'if (at <= 0 || at !== email.lastIndexOf("@")) return false;',
      "if (at <= 0) return false;",
    ],
    [
      "access hashes an empty subject into a shared author key",
      "sub ? await computeAuthorKey(config.teamUrl, sub) : null",
      "await computeAuthorKey(config.teamUrl, sub)",
    ],
    [
      "service token skips common_name allowlist",
      "if (allowed.size === 0 || !allowed.has(commonName)) {",
      "if (false) {",
    ],
    [
      "service token skips type check",
      'if (payload.type !== undefined && payload.type !== "app") {\n      return { status: "invalid" };\n    }',
      'if (false) {\n      return { status: "invalid" };\n    }',
    ],
  ]),

  ...define("packages/cli/src/guard.ts", "test/guard.test.ts", [
    [
      "guard allows multi-account token",
      "if (record.result.length !== 1) {",
      "if (record.result.length < 1) {",
    ],
    ["guard skips token accountId equality", "if (id !== expectedAccountId.toLowerCase()) {", "if (false) {"],
    [
      "guard skips Access app id equality",
      "if (!appSpec.accessAppId || liveApp.id !== appSpec.accessAppId) {",
      "if (false) {",
    ],
    ["guard allows non-self_hosted Access app", 'if (liveApp.type !== "self_hosted") {', "if (false) {"],
    [
      "guard skips Access AUD equality",
      "if (!appSpec.accessAud || liveApp.aud !== appSpec.accessAud) {",
      "if (false) {",
    ],
    [
      "guard accepts a non-public destination as the hostname",
      'if (dest.type !== undefined && dest.type !== "public") return false;',
      "",
    ],
    [
      "guard skips hostname verification in custom-domain mode",
      "return coversHost(hostname) ? [] :",
      "return true ? [] :",
    ],
    [
      "guard ignores an unverified workers.dev subdomain",
      "if (hostname !== workersDevHost) {",
      "if (false) {",
    ],
    [
      "guard skips the workers-dev destination check",
      "if (!coversHost(workersDevHost) && !coversWorker) {",
      "if (false) {",
    ],
    ["guard allows everyone Access rule", 'if (keys.includes("everyone")) {', "if (false) {"],
    [
      "guard allows undeclared non_identity policy",
      "if (nonIdentityPolicies.length > 0 && declaredServicePolicies.length === 0) {",
      "if (false) {",
    ],
    ["guard allows an undeclared service token", "if (!declaredTokenIds.has(tokenId)) {", "if (false) {"],
    [
      "guard ignores deleted_classes DO classification",
      '{ pattern: /["\']?deleted_classes["\']?\\s*:/i, label: "Durable Object deleted_classes" },',
      "",
    ],
    [
      "guard ignores uninspectable inputs",
      'if (unknownReasons.length > 0) return { risk: "one-way-unknown", reasons };',
      "",
    ],
    [
      "guard leaves migration contents out of the digest",
      "    migrationDigests: input.migrationDigests,\n",
      "",
    ],
  ]),

  ...define("packages/cli/src/sql.ts", "test/guard.test.ts", [
    [
      "sql treats every ALTER TABLE as additive",
      "/^ALTER TABLE \\S+ ADD COLUMN\\b/i,",
      "/^ALTER TABLE\\b/i,",
    ],
    ["sql treats DROP as additive", "/^PRAGMA\\b/i,", "/^(?:PRAGMA|DROP)\\b/i,"],
    [
      "sql accepts an unterminated comment",
      'if (statements === null) return ["unterminated quote or comment"];',
      "if (statements === null) return [];",
    ],
    ["sql does not mask quoted text", "if (closing) {", "if (false) {"],
  ]),

  ...define("packages/cli/src/ownership.ts", "test/guard.test.ts", [
    ["ownership defaults to true", "owned: false,", "owned: true,"],
    [
      "ownership trusts a receipt whose version was never live",
      "receipt !== null && worker.versionIds.includes(receipt.deployedVersion)",
      "receipt !== null",
    ],
  ]),

  ...define("packages/cli/src/manifest.ts", "test/guard.test.ts", [
    [
      "manifest compares only explicit worker names",
      "isHostedApp(app.kind) ? (app.workerName ?? app.id) : app.workerName",
      "app.workerName",
    ],
  ]),

  ...define("packages/cli/src/commands/plan.ts", "test/guard.test.ts", [
    ["plan ignores edited applied migrations", "if (current.get(name) !== hash) {", "if (false) {"],
    [
      "plan accepts binding-alias D1 match",
      "if (!binding || binding.database_name !== app.d1DatabaseName) {",
      "if (!binding) {",
    ],
    ["plan ignores custom migrations_table", "if (binding.migrations_table !== undefined) {", "if (false) {"],
  ]),

  ...define("packages/cli/src/wrangler-config.ts", "test/guard.test.ts", [
    [
      "wrangler route guard allows workers_dev in custom-domain mode",
      "if (config.workersDev !== false) {",
      "if (false) {",
    ],
    [
      "wrangler route guard allows unrelated route host",
      "if (parsed.host !== expectedHost) {",
      "if (false) {",
    ],
    [
      "wrangler route guard allows preview_urls enabled",
      "if (config.previewUrls !== false) {",
      "if (false) {",
    ],
    [
      "wrangler route guard skips run_worker_first on gated workers with assets",
      "if (isGatedApp(app.kind) && config.assetsDirectory !== null && config.runWorkerFirst !== true) {",
      "if (false) {",
    ],
    [
      "wrangler route guard ignores ACCESS_AUD mismatch",
      "if (config.vars.ACCESS_AUD !== undefined && config.vars.ACCESS_AUD !== app.accessAud) {",
      "if (false) {",
    ],
  ]),

  ...define("packages/cli/src/commands/apply.ts", "test/release.test.ts", [
    [
      "apply ignores a stale digest",
      "const digestMatched = plan.planDigest === options.expectedPlanDigest;",
      "const digestMatched = true;",
    ],
    [
      "apply assumes Worker ownership",
      "evidence.workerNotOwnedByAnotherApp === true && (!isGated",
      "(evidence.workerNotOwnedByAnotherApp ?? true) && (!isGated",
    ],
    [
      "apply ignores missing Access app evidence",
      "(!isGated || evidence.accessAppVerified === true)",
      "true",
    ],
    [
      "apply skips the one-way opt-in",
      "if (isOneWayRisk(plan.migrationRisk) && !options.allowOneWay) {",
      "if (false) {",
    ],
    [
      "apply claims a rollback that did not happen",
      "rolledBack = result.ok && result.restoredVersion === target;",
      "rolledBack = true;",
    ],
    [
      "apply accepts an anonymous 200 on a gated app",
      "[302, 401, 403].includes(unauthStatus)",
      "[200, 302, 401, 403].includes(unauthStatus)",
    ],
    [
      "apply skips migration barrier before one-way mutation",
      "if (isOneWayRisk(plan.migrationRisk)) {\n      writeMigrationBarrier(deps.receiptDir, {",
      "if (false) {\n      writeMigrationBarrier(deps.receiptDir, {",
    ],
    [
      "apply allows incomplete migration discovery",
      "if (context.migrationDiscoveryIncomplete === true) {",
      "if (false) {",
    ],
    [
      "apply skips Wrangler route violations",
      "if ((context.wranglerRouteViolations?.length ?? 0) > 0) {",
      "if (false) {",
    ],
  ]),

  ...define("packages/cli/src/commands/rollback.ts", "test/release.test.ts", [
    [
      "rollback ignores pending one-way migration barrier",
      "if (barrier && isOneWayRisk(barrier.migrationRisk)) {",
      "if (false) {",
    ],
    [
      "rollback keeps stale previousVersion on unexpected live version",
      "previousVersion: observedUnchanged || rolledBack ? receipt.previousVersion : null,",
      "previousVersion: receipt.previousVersion,",
    ],
  ]),

  ...define("formal/release-lifecycle.ts", "test/release.test.ts", [
    [
      "lifecycle rolls back across a one-way migration",
      "if (event.crossesOneWay || isOneWayRisk(state.migrationRisk)) {",
      "if (event.crossesOneWay) {",
    ],
    ["lifecycle treats one-way-unknown as reversible", ' || risk === "one-way-unknown"', ""],
  ]),

  ...define("packages/cli/src/drift.ts", "test/drift.test.ts", [
    [
      "drift ignores anonymous 2xx bypass",
      "} else if (status >= 200 && status < 300) {",
      "} else if (false) {",
    ],
    [
      "drift accepts a redirect to any host as the Access login",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: source text to match, not a template
      '(probe.location ?? "").startsWith(`${teamUrl}/`)',
      "true",
    ],
    [
      "drift ignores workers_dev enabled in custom-domain mode",
      'if (fleet.mode === "custom-domain" && liveState.workersDevEnabled === true) {',
      "if (false) {",
    ],
    [
      "drift ignores workers_dev disabled in workers-dev mode",
      'if (fleet.mode === "workers-dev" && liveState.workersDevEnabled === false) {',
      "if (false) {",
    ],
    [
      "drift ignores pending migration barrier",
      "if (liveState.migrationBarrierPending === true) {",
      "if (false) {",
    ],
    [
      "drift ignores failed release smoke check",
      "if (liveState.receiptSmokePassed === false) {",
      "if (false) {",
    ],
    ["drift ignores preview_urls enabled", "if (liveState.previewUrlsEnabled === true) {", "if (false) {"],
    ["drift treats a missing live version as healthy", "if (!liveState.liveVersion) {", "if (false) {"],
    ["drift treats a missing gate version as healthy", "if (!liveState.gateVersion) {", "if (false) {"],
    [
      "drift ignores stale gate version",
      "if (compareSemver(liveState.gateVersion, requiredGate) < 0) {",
      "if (false) {",
    ],
  ]),
];
