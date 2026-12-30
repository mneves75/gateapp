# ADR 0004: Safe Releases, Canonical Plan Digests, and No Auto-Restore of D1

- **Status:** Accepted
- **Date:** 2026-12-29

## Context

Automated deployment pipelines can accidentally apply stale plans, deploy across destructive SQL or Durable Object class removals, or trigger catastrophic data loss by automatically restoring a database after a transient smoke check failure.

## Decision

- Bind `apply` to a canonical key-sorted JSON SHA-256 plan digest computed from commit SHA, clean-tree status, account ID, app ID, worker name, hostname, Access AUD, sorted pending migrations, the content hash of every migration file, the Wrangler config hash, and migration risk.
- Classify SQL by allowlist: any statement that is not provably additive is `one-way-sql`. Durable Object class removals, renames, and transfers are `one-way-do`, and inputs that cannot be inspected are `one-way-unknown`. All three block deploy without `--allow-one-way`, and no flag lets a rollback cross them.
- Take the rollback target and its migration risk only from the app's receipt, and only while the receipt describes the live version.
- Capture a D1 Time-Travel bookmark before deploy, but NEVER automatically restore D1 on smoke failure; roll back Worker code only.

## Consequences

- Stale or drifted plans fail closed before any Cloudflare mutation.
- Operators retain explicit human control over stateful database recovery.
