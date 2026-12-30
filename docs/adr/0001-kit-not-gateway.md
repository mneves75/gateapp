# ADR 0001: Kit, Not Gateway

- **Status:** Accepted
- **Date:** 2026-12-29

## Context

Multi-app Cloudflare accounts often accumulate a single "auth gateway" Worker that proxies traffic to internal apps. While quick to start, a gateway becomes a single point of failure, creates shared blast radius, complicates static asset caching, and locks every app to a proprietary runtime.

## Decision

Build `gateapp` as a reusable verification kit (`@gateapp/gate`) plus a fleet CLI (`gateapp`). Each application deploys as its own isolated Cloudflare Worker with plain, ejectable `wrangler.jsonc`.

## Consequences

- Zero shared runtime single point of failure across apps.
- Every app verifies Access JWTs independently (`run_worker_first: true` for static sites).
- Teams can eject any app to standalone Wrangler at any time.
- Fleet-wide consistency is enforced by `gateapp validate` and `gateapp doctor`, not by a central proxy.
