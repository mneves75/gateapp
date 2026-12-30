# ADR 0004: Safe Releases, Canonical Plan Digests, and No Auto-Restore of D1

- **Status:** Accepted
- **Date:** 2026-12-29

## Context

Automated deployment pipelines can accidentally apply stale plans, deploy across destructive SQL or Durable Object class removals, or trigger catastrophic data loss by automatically restoring a database after a transient smoke check failure.

## Decision

- Bind `apply` to a canonical key-sorted JSON SHA-256 plan digest computed from commit SHA, clean-tree status, account ID, app ID, worker name, hostname, Access AUD, sorted pending migrations, and migration risk.
- Classify destructive SQL (`DROP TABLE`, `DROP COLUMN`, `ALTER ... RENAME`, `DELETE FROM`) as `one-way-sql` and Durable Object class removals/renames as `one-way-do`, blocking deploy and rollback unless explicitly overridden (`--allow-one-way` on deploy; never auto-rollback across one-way).
- Capture a D1 Time-Travel bookmark before deploy, but NEVER automatically restore D1 on smoke failure; roll back Worker code only.

## Consequences

- Stale or drifted plans fail closed before any Cloudflare mutation.
- Operators retain explicit human control over stateful database recovery.
