# Changelog

All notable changes to `gateapp` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-12-30

### Added

- `@gateapp/gate`: fail-closed Cloudflare Access JWT verifier (`verifyAccessIdentity`), separate machine service-token verifier (`verifyServiceTokenIdentity`), ASCII-only email allowlist matcher (`isAllowedEmail`), strict team URL parser (`parseAccessConfig`), security header applier (`applySecurityHeaders`), static asset gate Worker factory (`createStaticGateHandler`), deterministic rate-limit namespace allocator (`deriveRateLimitNamespaceId`), and local RSA-2048 JWKS issuer test helper (`createLocalAccessIssuer`).
- `gateapp` CLI: strict-schema fleet manifest validator (`validate`), canonical plan digest with unambiguous D1 ledger (`database_name`, `database_id`, `migrations_table`) and Durable Object migration discovery (`plan`), single-account token guard & gate-before-route release pipeline verifying Wrangler routes, `workers_dev`, `preview_urls: false`, `assets.run_worker_first: true` for all gated apps, `vars.ACCESS_AUD`/`ACCESS_TEAM_URL`, durable one-way migration barriers, and live post-deploy version confirmation (`apply`), live drift evaluator reporting failed releases, pending barriers, public asset probes, and isolated receipt errors (`doctor --live`), receipt-driven rollback invalidating stale targets on unexpected live versions (`rollback`), ejectable app scaffolder with separate `/healthz` service-token verification (`new`), and mobile-hardened zero-framework App Directory/Hub generator (`hub build`).
- Formal verification models (`formal/release-lifecycle.ts`, `formal/setup-ownership.ts`) directly imported by CLI execution paths, checked with `everystate` and `tla-ts` over their finite state spaces.
- Mutation testing suite requiring positive assertion-failure evidence (`scripts/mutate.mjs`), structural leak guard with optional external denylist (`scripts/leak-check.mjs`), real `workerd` integration tests, CLI unit and compiled-binary E2E tests, ADRs `0001`–`0005`, threat model, architecture doc, handover runbook, Acme reference fleet, `init.sh`, and static `gateapp.site` landing site under `site/public/` with edge security headers and `version.json`.
