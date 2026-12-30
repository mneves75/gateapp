# Architecture

## First Principles

`appsgate` exists to keep multi-app Cloudflare fleets safe, isolated, and ejectable without introducing a centralized proxy or hidden control plane.

1. **Isolation over convenience:** Every application is its own Cloudflare Worker with its own `wrangler.jsonc`, bindings, Access application (`AUD`), and rate-limit namespace. A bug or outage in one app cannot take down or read the state of another.
2. **Defense in depth:** Cloudflare Access protects the edge, and `@appsgate/gate` re-verifies the cryptographic `Cf-Access-Jwt-Assertion` inside the Worker. Misconfigured routes or accidental `workers.dev` exposure fail closed.
3. **Ejectability:** Every scaffolded app and generated Hub outputs plain Wrangler configuration and standard TypeScript. Teams can remove `appsgate` at any time without breaking production traffic.
4. **Executable safety invariants:** Release ordering, gate-before-route activation, one-way migration blocking, and receipt recording are implemented as pure state machines in `formal/` and directly imported by the CLI.

## Origin and Isolation Matrix

| App Kind        | Runtime                                  | Edge Auth                        | Origin Auth                            | Data / State          | Failure Blast Radius      |
| --------------- | ---------------------------------------- | -------------------------------- | -------------------------------------- | --------------------- | ------------------------- |
| `worker`        | Dedicated Worker                         | Access self-hosted app           | `@appsgate/gate` RS256 JWT + allowlist | Own D1/R2/DO bindings | Single app only           |
| `gated-static`  | Static assets + `run_worker_first: true` | Access self-hosted app           | `createStaticGateHandler`              | None (static bundle)  | Single app only           |
| `public-static` | Static assets                            | Public (explicit `publicReason`) | Security headers only                  | None (static bundle)  | Single app only           |
| `companion`     | External/sibling Worker                  | Managed by companion repo        | Companion repo contract                | Companion storage     | External to fleet deploys |
| `external-link` | External SaaS/service                    | Provider auth                    | Provider auth                          | Provider              | Zero Cloudflare impact    |

## Deployment Sequence

```
validate manifest and --account
  -> clean git tree check
  -> recompute canonical plan digest (exit 3 on mismatch, before any network request)
  -> verify single-account API token (GET /accounts?per_page=5)
  -> verify Worker ownership from live evidence (unused name, ACCESS_AUD binding, or receipt)
  -> verify Access app identity, type, AUD, domain/destination, and policy rules
  -> require --allow-one-way for one-way or uninspectable migrations
     (--dry-run stops here)
  -> capture D1 Time Travel bookmark (if hasD1)
  -> run build in credential-free environment, then recompute the digest again
  -> setup model authorizes the route (gated apps), release model authorizes the deploy
  -> apply D1 migrations + wrangler deploy in clean temp HOME
  -> run unauthenticated + authenticated smoke probes
  -> on smoke failure with reversible release: roll back Worker code only (never D1)
     and re-read the live version to confirm it
  -> write receipt (.instance/receipts/<appId>.json) with the real outcome
```

A smoke request that throws counts as a failed smoke check. A rollback that fails is recorded as `rolledBack: false` with its `rollbackError`.

## Migration Discovery

`plan` reads the app's Wrangler config (`wrangler.json`, `.jsonc`, or `.toml`) and its D1 migrations directory, and compares both with the last receipt:

- SQL migrations absent from the receipt are pending. A statement is additive only if it matches a short allowlist (`CREATE TABLE`, `CREATE INDEX`, `ALTER TABLE ... ADD COLUMN`, `PRAGMA`); everything else is `one-way-sql`.
- Removing, renaming, or transferring a Durable Object class is `one-way-do`.
- A missing config or migrations directory, a changed already-applied migration, or a setting the CLI does not inspect is `one-way-unknown`.

## Live Drift

`doctor --live` compares Cloudflare with the manifest and the receipt: Access app and policy, `workers.dev` and preview URL exposure, the serving version, and anonymous probes of `/`, the health path, and an asset path. Each app is `healthy`, `drift`, `unknown`, or `not-managed` (companion apps and external links). Missing evidence is `unknown`, which exits with code `5` just like drift.

## Falsification Protocol

Every safety claim is paired with an executable negative control:

- **JWT & config guards:** tested against real `workerd` using `createLocalAccessIssuer()` (RSA-2048 JWKS) and mutated by `scripts/mutate.mjs`.
- **CLI pipeline:** `test/cli.e2e.test.ts` runs the compiled binary against a local Cloudflare stub and a Wrangler shim, including stale digests, failed smoke checks, and failed rollbacks. No test runs against a live Cloudflare account.
- **State machines:** every reachable state of the finite models is checked with `everystate` and `tla-ts`, plus bug-variant replays that must fail on the exact expected invariant. This covers state-machine transitions and invariants only, not the behavior of Cloudflare's APIs, Wrangler, or the CLI's I/O code.
- **Mutation runner:** `scripts/mutate.mjs` requires a passing baseline, then uses three controls to show that it can tell killed, surviving, and invalid mutants apart. Only an assertion failure counts as killed.
- **Zero leakage:** `scripts/leak-check.mjs` detects emails, account IDs, AUDs, and private keys by structure. Real names belong in a denylist file outside the repository (`APPSGATE_DENYLIST_FILE`). Vitest runs it against planted violations.

## 2031 Retrospective

Five years from now, the fleet may run dozens of apps across multiple maintainers and rotated API tokens. What kept it boring and recoverable:

- Explicit fleet manifests in Git with zero hidden dashboard state.
- Distinct `rateLimitNamespaceId` values derived deterministically from `appId`.
- Ejectable `wrangler.jsonc` files requiring no proprietary runtime daemon.
- Receipts capturing exact commit SHA, plan digest, D1 bookmark, and deployed version.

## Kill Criteria

Revisit or retire parts of `appsgate` if:

1. Cloudflare introduces native Worker-level cryptographic identity bindings that eliminate the need for manual `Cf-Access-Jwt-Assertion` verification in static asset Workers.
2. Maintaining formal models drifts from CLI execution paths (mitigated by importing the transition functions directly).
3. Any release bypasses `verifySingleAccountToken` or `verifyAccessPolicy` in practice.
