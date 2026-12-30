# ADR 0005: Rate-Limit Namespace Allocation and Single-Account Boundary

- **Status:** Accepted
- **Date:** 2026-12-29

## Context

Cloudflare Rate Limiting bindings share counters per `namespace_id` across Workers within an account. Hardcoding `1001` or `1002` across scaffolded apps causes cross-app throttling collisions and interferes with companion apps. Likewise, multi-account API tokens risk deploying to the wrong client account.

## Decision

- Deterministically derive `rateLimitNamespaceId` in `[10000, 999999999]` from `appId` using `deriveRateLimitNamespaceId()`, rejecting `1001` and `1002` for non-companion apps and rejecting duplicate namespace IDs in `validateManifest()`.
- Require `verifySingleAccountToken()` to query `GET /client/v4/accounts?per_page=5` and fail unless `result.length === 1 && result[0].id === manifest.accountId`.

## Consequences

- Zero silent rate-limit bucket collisions between apps.
- Wrong-account or over-scoped API tokens are blocked before any policy or deploy action runs.
