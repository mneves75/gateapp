export type ReleasePhase =
  | "idle"
  | "planned"
  | "token_verified"
  | "policy_verified"
  | "bookmarked"
  | "deployed"
  | "verified"
  | "rolled_back"
  | "aborted";

export type MigrationRisk = "none" | "additive" | "one-way-do" | "one-way-sql" | "one-way-unknown";

export interface ReleaseState {
  phase: ReleasePhase;
  cleanTree: boolean;
  digestMatched: boolean;
  singleAccountVerified: boolean;
  accessPolicyVerified: boolean;
  hasD1: boolean;
  d1Bookmarked: boolean;
  d1Restored: boolean;
  migrationRisk: MigrationRisk;
  allowOneWay: boolean;
  deployedVersion: string | null;
  receiptWritten: boolean;
  smokePassed: boolean;
  /** History variable written by the rollback transition itself, so a weakened guard is observable. */
  rollbackCrossedOneWay: boolean;
}

export type ReleaseEvent =
  | { type: "plan" }
  | {
      type: "verify_preconditions";
      cleanTree: boolean;
      digestMatched: boolean;
    }
  | { type: "verify_token"; singleAccountVerified: boolean }
  | { type: "verify_policy"; accessPolicyVerified: boolean }
  | { type: "capture_bookmark" }
  | { type: "deploy"; version: string }
  | { type: "smoke_result"; passed: boolean }
  | { type: "write_receipt" }
  | { type: "rollback"; targetVersion: string; crossesOneWay: boolean };

export type ReleaseTransitionResult =
  { ok: true; state: ReleaseState } | { ok: false; reason: string; state: ReleaseState };

export function initialReleaseState(options: {
  hasD1: boolean;
  migrationRisk: MigrationRisk;
  allowOneWay: boolean;
}): ReleaseState {
  return {
    phase: "idle",
    cleanTree: false,
    digestMatched: false,
    singleAccountVerified: false,
    accessPolicyVerified: false,
    hasD1: options.hasD1,
    d1Bookmarked: false,
    d1Restored: false,
    migrationRisk: options.migrationRisk,
    allowOneWay: options.allowOneWay,
    deployedVersion: null,
    receiptWritten: false,
    smokePassed: false,
    rollbackCrossedOneWay: false,
  };
}

export function isOneWayRisk(risk: MigrationRisk): boolean {
  return risk === "one-way-do" || risk === "one-way-sql" || risk === "one-way-unknown";
}

export function transitionRelease(state: ReleaseState, event: ReleaseEvent): ReleaseTransitionResult {
  switch (event.type) {
    case "plan":
      if (state.phase !== "idle") {
        return { ok: false, reason: "plan requires idle phase", state };
      }
      return { ok: true, state: { ...state, phase: "planned" } };

    case "verify_preconditions":
      if (state.phase !== "planned") {
        return { ok: false, reason: "preconditions require planned phase", state };
      }
      if (!event.cleanTree) {
        return {
          ok: false,
          reason: "working tree is dirty",
          state: { ...state, phase: "aborted", cleanTree: false },
        };
      }
      if (!event.digestMatched) {
        return {
          ok: false,
          reason: "plan digest mismatch",
          state: { ...state, phase: "aborted", cleanTree: true, digestMatched: false },
        };
      }
      return {
        ok: true,
        state: { ...state, cleanTree: true, digestMatched: true },
      };

    case "verify_token":
      if (state.phase !== "planned" || !state.cleanTree || !state.digestMatched) {
        return { ok: false, reason: "token check requires clean tree and matched digest", state };
      }
      if (!event.singleAccountVerified) {
        return {
          ok: false,
          reason: "token is not scoped strictly to the target account",
          state: { ...state, phase: "aborted", singleAccountVerified: false },
        };
      }
      return {
        ok: true,
        state: { ...state, phase: "token_verified", singleAccountVerified: true },
      };

    case "verify_policy":
      if (state.phase !== "token_verified" || !state.singleAccountVerified) {
        return { ok: false, reason: "policy check requires verified single-account token", state };
      }
      if (!event.accessPolicyVerified) {
        return {
          ok: false,
          reason: "Access policy verification failed",
          state: { ...state, phase: "aborted", accessPolicyVerified: false },
        };
      }
      return {
        ok: true,
        state: { ...state, phase: "policy_verified", accessPolicyVerified: true },
      };

    case "capture_bookmark":
      if (state.phase !== "policy_verified") {
        return { ok: false, reason: "D1 bookmark requires verified Access policy", state };
      }
      return {
        ok: true,
        state: { ...state, phase: "bookmarked", d1Bookmarked: state.hasD1 },
      };

    case "deploy": {
      const readyPhase = state.hasD1 ? "bookmarked" : "policy_verified";
      if (state.phase !== readyPhase && !(state.hasD1 && state.phase === "bookmarked")) {
        return { ok: false, reason: `deploy requires ${readyPhase} phase`, state };
      }
      if (
        !state.digestMatched ||
        !state.cleanTree ||
        !state.singleAccountVerified ||
        !state.accessPolicyVerified
      ) {
        return { ok: false, reason: "pre-deploy security invariants not satisfied", state };
      }
      if (isOneWayRisk(state.migrationRisk) && !state.allowOneWay) {
        return {
          ok: false,
          reason: `one-way migration (${state.migrationRisk}) requires --allow-one-way`,
          state: { ...state, phase: "aborted" },
        };
      }
      return {
        ok: true,
        state: {
          ...state,
          phase: "deployed",
          deployedVersion: event.version,
          receiptWritten: false,
        },
      };
    }

    case "smoke_result":
      if (state.phase !== "deployed") {
        return { ok: false, reason: "smoke check requires deployed phase", state };
      }
      if (event.passed) {
        return { ok: true, state: { ...state, smokePassed: true } };
      }
      return { ok: true, state: { ...state, smokePassed: false } };

    case "write_receipt":
      if (state.phase !== "deployed" || !state.deployedVersion) {
        return { ok: false, reason: "receipt requires deployed version", state };
      }
      return {
        ok: true,
        state: {
          ...state,
          phase: state.smokePassed ? "verified" : "deployed",
          receiptWritten: true,
        },
      };

    case "rollback":
      if (state.phase !== "deployed" && state.phase !== "verified") {
        return { ok: false, reason: "rollback requires a deployed or verified release", state };
      }
      if (event.crossesOneWay || isOneWayRisk(state.migrationRisk)) {
        return {
          ok: false,
          reason: `rollback cannot cross a one-way migration (${state.migrationRisk})`,
          state,
        };
      }
      return {
        ok: true,
        state: {
          ...state,
          phase: "rolled_back",
          deployedVersion: event.targetVersion,
          d1Restored: false,
          receiptWritten: false,
          rollbackCrossedOneWay: event.crossesOneWay || isOneWayRisk(state.migrationRisk),
        },
      };
  }
}

export function canRollbackSafely(risk: MigrationRisk, crossesOneWay: boolean): boolean {
  return !crossesOneWay && !isOneWayRisk(risk);
}

export function checkReleaseInvariants(state: ReleaseState): string[] {
  const violations: string[] = [];
  if (state.deployedVersion !== null && (!state.digestMatched || !state.cleanTree)) {
    violations.push("StaleDigestNeverApplies");
  }
  if (state.deployedVersion !== null && !state.accessPolicyVerified) {
    violations.push("GateBeforeRoute");
  }
  if (state.deployedVersion !== null && isOneWayRisk(state.migrationRisk) && !state.allowOneWay) {
    violations.push("OneWayRequiresExplicitOptIn");
  }
  if (state.d1Restored) {
    violations.push("NeverAutoRestoreD1");
  }
  if (state.rollbackCrossedOneWay) {
    violations.push("RollbackNeverCrossesOneWay");
  }
  if (state.phase === "verified" && (!state.deployedVersion || !state.receiptWritten)) {
    violations.push("VerifiedVersionHasReceipt");
  }
  return violations;
}
