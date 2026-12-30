# appsgate

Fail-closed Cloudflare Access verification kit, fleet deployment CLI, and formal verification suite for multi-app Cloudflare accounts.

> **Non-affiliation notice:** `appsgate` is an independent open-source project released under the MIT License. It is not affiliated with, endorsed by, or sponsored by Cloudflare, Inc. or Appgate, Inc.

## Why a Kit, Not a Gateway

Centralizing dozens of internal apps behind a single reverse-proxy Worker creates a single point of failure, a shared blast radius, and a permanent runtime dependency. `appsgate` takes the opposite approach:

- Each app deploys as its own isolated Cloudflare Worker (or static asset Worker with `run_worker_first: true`) with an ejectable `wrangler.jsonc`.
- Every gated app verifies `Cf-Access-Jwt-Assertion` independently using `@appsgate/gate` — fail closed, pinned to `RS256`, issuer, audience, and ASCII-folded allowlist.
- The `appsgate` CLI validates the fleet manifest (`appsgate.fleet.json`), enforces single-account API tokens, verifies Access policies before deployment, computes canonical plan digests, classifies migration risk, checks live drift, and records receipts.
- If you stop using `appsgate`, every app continues running cleanly on standard Wrangler tooling.

## Packages

| Package                             | Description                                                                                                                                            |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [`@appsgate/gate`](./packages/gate) | Fail-closed Access JWT verifier, service-token verifier, security headers, static asset gate factory, namespace allocator, and local JWKS test issuer. |
| [`appsgate`](./packages/cli)        | Fleet CLI: `validate`, `plan`, `apply`, `doctor`, `rollback`, `new`, and `hub build`.                                                                  |

## Quick Start

```sh
pnpm install
pnpm run check
node packages/cli/dist/bin.js validate examples/acme-client/appsgate.fleet.json
```

### Scaffold a New App

```sh
appsgate new --kind gated-static --id billing --name "Billing Portal" --hostname billing.acme.example.com --out ./apps/billing
```

### Build the Static App Directory (Hub)

```sh
appsgate hub build examples/acme-client/appsgate.fleet.json --out ./dist/hub --lang en-US
```

### Plan and Apply

```sh
appsgate plan examples/acme-client/appsgate.fleet.json --app portal --output json
appsgate apply examples/acme-client/appsgate.fleet.json --app portal --plan-digest <sha256>
```

## Security Guarantees

- **JWT-only authentication:** Reads `cf-access-jwt-assertion` exclusively (never cookies, `ctx.access`, or unsigned headers) and rejects tokens larger than 8192 bytes.
- **Separate service-token verifier:** Human emails and machine `common_name` claims are never merged into one code path.
- **ASCII-only email folding:** Prevents Unicode case-folding and whitespace smuggling (such as Kelvin sign `U+212A` or NBSP).
- **Single-account API tokens:** `apply` refuses tokens that see more than one account or the wrong account ID.
- **Gate before route:** Access app type, hostname/destination, AUD, and policy rules are verified before deployment.
- **One-way migration guard:** Destructive SQL and Durable Object class changes require explicit `--allow-one-way`; automated rollback never crosses them and never auto-restores D1.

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

[MIT](./LICENSE) © appsgate contributors
