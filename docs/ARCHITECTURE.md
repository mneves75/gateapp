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
validate manifest
  -> clean git tree check
  -> recompute canonical plan digest (abort on mismatch)
  -> verify single-account API token (GET /accounts?per_page=5)
  -> verify Access app ownership, type, AUD, domain/destination, and policy rules
  -> capture D1 Time-Travel bookmark (if hasD1)
  -> run build in credential-free environment
  -> apply additive D1 migrations + wrangler deploy in clean temp HOME
  -> run unauthenticated + authenticated smoke probes
  -> write receipt (.instance/receipts/<appId>.json)
  -> on smoke failure with reversible release: roll back Worker code only (never D1)
```

## Falsification Protocol

Every safety claim is paired with an executable negative control:

- **JWT & config guards:** tested against real `workerd` using `createLocalAccessIssuer()` (RSA-2048 JWKS) and mutated by `scripts/mutate.mjs`.
- **State machines:** checked exhaustively with `everystate` and `tla-ts`, plus bug-variant replays that must fail on the exact expected invariant.
- **Zero leakage:** enforced by `scripts/leak-check.mjs` with an automated negative-control self-test inside Vitest.

## 2031 Retrospective

Five years from now, the fleet may run dozens of apps across multiple maintainers and rotated API tokens. What kept it boring and recoverable:

- Explicit fleet manifests in Git with zero hidden dashboard state.
- Distinct `rateLimitNamespaceId` values derived deterministically from `appId`.
- Ejectable `wrangler.jsonc` files requiring no proprietary runtime daemon.
- Receipts capturing exact commit SHA, plan digest, D1 bookmark, and deployed version.

## Kill Criteria

Revisit or retire parts of `appsgate` if:

1. Cloudflare introduces native Worker-level cryptographic identity bindings that eliminate the need for manual `Cf-Access-Jwt-Assertion` verification in static asset Workers.
2. Maintaining formal models drifts from CLI execution paths (mitigated by direct import, zero duplication).
3. Any release bypasses `verifySingleAccountToken` or `verifyAccessPolicy` in practice.
