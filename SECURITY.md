# Security Policy

## Scope

`gateapp` is a fail-closed Cloudflare Access verification kit and fleet deployment CLI. Security issues affecting JWT verification, audience/issuer pinning, service-token isolation, ASCII email folding, single-account token guards, policy verification, migration classification, or release/rollback safety are treated as high priority.

## Supported Versions

| Version | Supported |
| ------- | --------- |
| `0.1.x` | Yes       |

## Reporting a Vulnerability

Please report vulnerabilities privately using GitHub Security Advisories for [github.com/mneves75/gateapp](https://github.com/mneves75/gateapp/security/advisories) rather than opening a public issue. Include:

1. Affected package and version (`@gateapp/gate` or `gateapp`).
2. Minimal reproduction steps or failing test case.
3. Expected fail-closed behavior vs. observed behavior.

Please do not include real Cloudflare API tokens, Access AUD values, account IDs, or client data in reports.

## Security Design Expectations

- All verification paths fail closed (missing or invalid config returns HTTP 500; missing or invalid assertions return HTTP 401; unauthorized principals return HTTP 403).
- Human Access JWTs and service-token assertions are validated by separate functions with distinct claim requirements.
- Release applies never run before plan digest, single-account token scope, and Access policy checks succeed.
- Automated smoke-failure recovery rolls back Worker code only and never restores D1 automatically.
