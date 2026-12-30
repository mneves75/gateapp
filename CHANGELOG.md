# Changelog

All notable changes to `appsgate` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-12-29

### Added

- `@appsgate/gate`: fail-closed Cloudflare Access JWT verifier (`verifyAccessIdentity`), separate machine service-token verifier (`verifyServiceTokenIdentity`), ASCII-only email allowlist matcher (`isAllowedEmail`), strict team URL parser (`parseAccessConfig`), security header applier (`applySecurityHeaders`), static asset gate Worker factory (`createStaticGateHandler`), deterministic rate-limit namespace allocator (`deriveRateLimitNamespaceId`), and local RSA-2048 JWKS issuer test helper (`createLocalAccessIssuer`).
- `appsgate` CLI: fleet manifest schema & validator (`validate`), canonical plan digest & migration classifier (`plan`), single-account token guard & gate-before-route release executor (`apply`), live drift evaluator (`doctor`), guarded rollback command (`rollback`), ejectable app scaffolder (`new`), and zero-framework App Directory/Hub generator (`hub build`).
- Formal verification models (`formal/release-lifecycle.ts`, `formal/setup-ownership.ts`) directly imported by CLI execution paths, verified with `everystate` and `tla-ts` state-space checks.
- Mutation testing suite (`scripts/mutate.mjs`), leak guard (`scripts/leak-check.mjs`), real `workerd` integration tests, CLI unit tests, ADRs `0001`–`0005`, threat model, architecture doc, handover runbook, Acme reference fleet, and static landing site.
