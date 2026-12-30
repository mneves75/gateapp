# ADR 0002: Fail-Closed JWT Verification and Principal Separation

- **Status:** Accepted
- **Date:** 2026-12-29

## Context

Mixing human emails and machine service tokens into a single verifier invites subtle bypasses (such as optional `email` claims or spoofing `common_name`). Similarly, reading cookies, `ctx.access`, or unsigned headers creates exposure on public or misrouted paths.

## Decision

- Read exclusively `cf-access-jwt-assertion` and reject assertions larger than 8192 bytes.
- Pin `jose.jwtVerify` to `RS256`, exact `issuer`, exact `audience`, and reject `type` when defined and `!== "app"`.
- Keep `verifyAccessIdentity` (human, requires `exp` + `email`, ASCII-only folding) strictly separate from `verifyServiceTokenIdentity` (machine, requires `exp` + `common_name` in an explicit exact allowlist).
- Allow loopback HTTP team URLs ONLY when `requestHost` is also loopback so real `workerd` tests run without any `if (dev) skipAuth` branch.

## Consequences

- Zero dev-mode authentication bypasses exist in production code.
- Unicode case-folding tricks (`U+212A` Kelvin sign, NBSP) cannot match ASCII allowlist entries.
- Domain suffix tricks (`evil-acme.example`) cannot match `acme.example`.
