# gateapp

Fail-closed Cloudflare Access verification kit, fleet deployment CLI, and formal verification suite for multi-app Cloudflare accounts.

Website: [gateapp.site](https://gateapp.site) · Repository: [github.com/mneves75/gateapp](https://github.com/mneves75/gateapp)

> **Non-affiliation notice:** `gateapp` is an independent open-source project released under the MIT License. It is not affiliated with, endorsed by, or sponsored by Cloudflare, Inc.

## Why a Kit, Not a Gateway

Centralizing dozens of internal apps behind a single reverse-proxy Worker creates a single point of failure, a shared blast radius, and a permanent runtime dependency. `gateapp` takes the opposite approach:

- Each app deploys as its own isolated Cloudflare Worker (or static asset Worker with `run_worker_first: true`) with an ejectable `wrangler.jsonc`.
- Every gated app verifies `Cf-Access-Jwt-Assertion` independently using `@gateapp/gate` — fail closed, pinned to `RS256`, issuer, audience, and ASCII-folded allowlist.
- The `gateapp` CLI validates the fleet manifest (`gateapp.fleet.json`), enforces single-account API tokens, verifies Access policies before deployment, computes canonical plan digests, classifies migration risk, checks live drift, and records receipts.
- If you stop using `gateapp`, every app continues running cleanly on standard Wrangler tooling.

## Packages

| Package                            | Description                                                                                                                                            |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [`@gateapp/gate`](./packages/gate) | Fail-closed Access JWT verifier, service-token verifier, security headers, static asset gate factory, namespace allocator, and local JWKS test issuer. |
| [`gateapp`](./packages/cli)        | Fleet CLI: `validate`, `plan`, `apply`, `doctor`, `rollback`, `new`, and `hub build`.                                                                  |

## Quick Start

`@gateapp/gate` and `gateapp` are currently resolved from this repository's `pnpm` workspace and are not yet published to the public npm registry.

```sh
pnpm install
pnpm run check
node packages/cli/dist/packages/cli/src/bin.js validate examples/acme-client/gateapp.fleet.json
```

### Scaffold a New App

```sh
gateapp new --kind gated-static --id billing --name "Billing Portal" --hostname billing.acme.example.com --out ./apps/billing
```

### Build the Static App Directory (Hub)

```sh
gateapp hub build examples/acme-client/gateapp.fleet.json --out ./dist/hub --lang en-US
```

### Plan and Apply

```sh
gateapp plan gateapp.fleet.json --app portal --output json
gateapp apply gateapp.fleet.json --app portal --digest <sha256> --account <accountId> --dry-run
gateapp apply gateapp.fleet.json --app portal --digest <sha256> --account <accountId>
```

`apply` recomputes the plan and exits with code `3` before any network request if the digest is stale. `--dry-run` runs every read-only check and stops before the build. App directories and receipts (`.instance/receipts/<appId>.json`, plus `<appId>.migration-barrier.json` while a one-way release is unresolved) are resolved relative to the manifest; keep `.instance/` in the fleet repository's `.gitignore`.

| Environment variable                             | Used by                                  |
| ------------------------------------------------ | ---------------------------------------- |
| `CLOUDFLARE_API_TOKEN`                           | `apply`, `rollback`, and `doctor --live` |
| `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET` | Authenticated smoke check of gated apps  |
| `CF_ACCESS_TOKEN`                                | Alternative to the service token above   |

**Local multi-account logins vs. guarded deploys:** for interactive per-project work, both `cf` (`cf auth create <client>` + `cf auth activate <client> <dir>`, GA in `cf` 1.3+) and `wrangler` (`wrangler auth create|activate`, `[experimental]` in 4.177+) support directory-bound OAuth profiles (they do not share credentials with each other). `gateapp apply` intentionally runs Wrangler with an isolated empty `HOME` and `--env-file /dev/null` and requires a single-account `CLOUDFLARE_API_TOKEN`, so an activated local profile can never silently deploy to the wrong client account.

### Check Live State and Roll Back

```sh
gateapp doctor gateapp.fleet.json --live
gateapp rollback gateapp.fleet.json --app portal --dry-run
```

Without `--live`, `doctor` only validates the manifest and says so (`mode: "static-only"`). With it, anything that could not be collected is reported as `unknown` and exits with code `5`, never as healthy. `rollback` takes its target version and migration risk from the receipt.

## Security Guarantees

- **JWT-only authentication:** Reads `cf-access-jwt-assertion` exclusively (never cookies, `ctx.access`, or unsigned headers) and rejects tokens larger than 8192 bytes.
- **Separate service-token verifier:** Human emails and machine `common_name` claims are never merged into one code path.
- **ASCII-only email folding:** Prevents Unicode case-folding and whitespace smuggling (such as Kelvin sign `U+212A` or NBSP).
- **Single-account API tokens:** `apply` refuses tokens that see more than one account or the wrong account ID.
- **Gate before route:** Access app type, hostname/destination, AUD, and policy rules are verified before deployment.
- **Positive ownership evidence:** `apply` refuses to overwrite an existing Worker unless its `ACCESS_AUD` binding or a receipt proves that it belongs to the app. An existing `public-static` Worker without a receipt therefore cannot be adopted.
- **Credential-free builds:** The build never receives the API token, and Wrangler ignores `.env` files in the app directory.
- **One-way migration guard:** Only SQL that is provably additive counts as reversible. Any other SQL, Durable Object class changes, and inputs that cannot be inspected require explicit `--allow-one-way`; rollback never crosses them and never auto-restores D1.

## What the Formal Models Cover

The models in `formal/` check state-machine transitions and invariants of the release and setup sequences over a finite state space, and the CLI imports the same transition functions. They do not prove how Cloudflare's APIs, Wrangler, or the CLI's I/O code behave. Tests cover part of that with a local Cloudflare stub and real `workerd`; no test uses a live Cloudflare account.

## Documentation

- [Architecture](./docs/ARCHITECTURE.md)
- [Threat Model](./docs/THREAT-MODEL.md)
- [Handover Runbook](./docs/HANDOVER-RUNBOOK.md)
- [ADRs](./docs/adr/)
- [Security Policy](./SECURITY.md)

## Requirements

- Node.js `>=26.0.0 <27.0.0`
- `pnpm` workspace (`minimumReleaseAge: 10080`)

## License

[MIT](./LICENSE) © gateapp contributors
