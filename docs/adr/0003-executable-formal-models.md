# ADR 0003: Executable Formal Models Imported by Production Code

- **Status:** Accepted
- **Date:** 2026-12-29

## Context

Documentation diagrams and standalone TLA+ specs frequently drift from real deployment scripts. Over time, a refactored deploy script can accidentally skip a digest check, activate a route before Access verification, or auto-restore D1 on a smoke failure.

## Decision

Author `formal/release-lifecycle.ts` and `formal/setup-ownership.ts` as pure TypeScript state machines imported directly by `packages/cli/src/commands/apply.ts` and `rollback.ts`. Verify them with both `everystate` (checking `.tla` specs and intentional bug replays) and `tla-ts` (checking executable `.tla.ts` wrappers against the exact production functions).

## Consequences

- Every state transition in `apply` and `rollback` is bound to checked invariants.
- Negative-control bug replays prove the model checker detects regressions.
- Formal verification runs locally inside `pnpm run check` in seconds.
