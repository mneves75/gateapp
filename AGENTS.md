# AGENTS.md

## Project Overview

`gateapp` is an independent MIT-licensed pnpm workspace containing:

- `packages/gate` (`@gateapp/gate`): fail-closed Cloudflare Access JWT verifier, service-token verifier, security headers, `run_worker_first` static gate factory, namespace allocator, and local JWKS test issuer.
- `packages/cli` (`gateapp`): fleet manifest validator, single-account token guard, Access policy verifier, canonical plan digest, migration risk classifier, drift checker, guarded deploy/rollback runner, ejectable app scaffolder, and static Hub generator.
- `formal/`: executable state machines imported directly by the CLI, checked with `everystate` and `tla`.
- `docs/`: architecture, threat model, handover runbook, and ADRs `0001`–`0005`.
- `examples/acme-client/`: fictional reference fleet covering all five app shapes.
- `site/`: static zero-tracker landing page (`site/public/` deployed to `https://gateapp.site` with `site/public/_headers` and `site/public/version.json`).
- `init.sh`, `tests.json`, `progress.md`: repeatable harness (`fast`, `check`, `cccc`, `serve-site`) and task verification tracking.

## Non-Negotiable Rules

1. **Zero client leakage:** Never commit real emails, real Cloudflare account IDs, real Access AUDs, `.instance/` files, or real client names. Use fictional `acme` examples (`acme.example.com`, `00000000000000000000000000000000`). Run `pnpm run leak-check`. Never write a real name into the repository to detect it, encoded or not: put it in a file outside the repository and set `GATEAPP_DENYLIST_FILE`. Mark a synthetic fixture line that trips the email or hex detector with `gateapp-fixture-ok`.
2. **Fail-closed defaults:** Never read unsigned headers, cookies, or `ctx.access` for authentication. Never weaken `verifyAccessIdentity` to accept service tokens. Never add `if (dev) skipAuth`.
3. **ASCII-only email folding:** Never use Unicode-wide `.trim()` or `.toLowerCase()` on email claims.
4. **Gate before route:** Access app/policy verification must succeed before deploying or activating a gated Worker route/domain. Ownership needs positive evidence, and `activate_route` is authorized before `wrangler deploy` runs.
5. **Single-account token guard:** `apply` refuses tokens that can see more than one account or a different account than `manifest.accountId`.
6. **Never auto-restore D1:** Rollback may restore Worker code only, never across a one-way or unknown migration. Receipts record what is live, not what was intended.
7. **Conventional Commits:** No `Co-Authored-By` trailers.
8. **Full check gate:** Run `pnpm run check` before committing. It runs build, lint, typecheck, formal verification, unit + real-`workerd` tests, example manifest validation, leak check, and mutation testing.

## Commands

- `pnpm install` — installs workspace dependencies (`minimumReleaseAge: 10080`).
- `pnpm run build` — compiles `@gateapp/gate` and `gateapp` to `dist/`.
- `pnpm run check` — executes the full verification suite.
- `pnpm run test` — runs Vitest unit, CLI, and `workerd` integration tests. `test/cli.e2e.test.ts` runs the compiled binary, so run `pnpm run build` first.
- `pnpm run verify:formal` — runs `everystate` and `tla-ts` formal checks.
- `pnpm run mutate` — applies the mutants in `scripts/mutations.mjs` in memory and fails if any survives or is invalid. Set `GATEAPP_MUTATE_CONCURRENCY` to lower the load.
- `pnpm run leak-check` — verifies zero real emails, non-placeholder account IDs or AUDs, private keys, or externally denylisted terms.
- `./init.sh fast|check|cccc|serve-site` — repeatable setup and verification wrapper.
