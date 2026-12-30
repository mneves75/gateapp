export type SetupPhase =
  "uninitialized" | "ownership_checked" | "access_configured" | "policy_verified" | "route_active" | "failed";

export interface SetupState {
  phase: SetupPhase;
  targetOwned: boolean;
  accessAppCreated: boolean;
  audVerified: boolean;
  policyVerified: boolean;
  routeActive: boolean;
  foreignResourceMutated: boolean;
}

export type SetupEvent =
  | { type: "check_ownership"; targetOwned: boolean }
  | { type: "configure_access"; appCreated: boolean }
  | { type: "verify_access"; audMatches: boolean; policyMatches: boolean }
  | { type: "activate_route" };

export type SetupTransitionResult =
  { ok: true; state: SetupState } | { ok: false; reason: string; state: SetupState };

export function initialSetupState(): SetupState {
  return {
    phase: "uninitialized",
    targetOwned: false,
    accessAppCreated: false,
    audVerified: false,
    policyVerified: false,
    routeActive: false,
    foreignResourceMutated: false,
  };
}

export function transitionSetup(state: SetupState, event: SetupEvent): SetupTransitionResult {
  switch (event.type) {
    case "check_ownership":
      if (state.phase !== "uninitialized") {
        return { ok: false, reason: "ownership check requires uninitialized phase", state };
      }
      if (!event.targetOwned) {
        return {
          ok: false,
          reason: "refusing to adopt or mutate foreign Cloudflare resource",
          state: { ...state, phase: "failed", targetOwned: false },
        };
      }
      return {
        ok: true,
        state: { ...state, phase: "ownership_checked", targetOwned: true },
      };

    case "configure_access":
      if (state.phase !== "ownership_checked" || !state.targetOwned) {
        return { ok: false, reason: "Access configuration requires verified ownership", state };
      }
      if (!event.appCreated) {
        return { ok: false, reason: "Access app creation failed", state: { ...state, phase: "failed" } };
      }
      return {
        ok: true,
        state: { ...state, phase: "access_configured", accessAppCreated: true },
      };

    case "verify_access":
      if (state.phase !== "access_configured" || !state.accessAppCreated) {
        return { ok: false, reason: "Access verification requires configured Access app", state };
      }
      if (!event.audMatches || !event.policyMatches) {
        return {
          ok: false,
          reason: "Access AUD or policy does not match fleet manifest",
          state: {
            ...state,
            phase: "failed",
            audVerified: event.audMatches,
            policyVerified: event.policyMatches,
          },
        };
      }
      return {
        ok: true,
        state: {
          ...state,
          phase: "policy_verified",
          audVerified: true,
          policyVerified: true,
        },
      };

    case "activate_route":
      if (
        state.phase !== "policy_verified" ||
        !state.targetOwned ||
        !state.audVerified ||
        !state.policyVerified
      ) {
        return {
          ok: false,
          reason: "cannot activate route before ownership, AUD, and Access policy are verified",
          state,
        };
      }
      return {
        ok: true,
        state: { ...state, phase: "route_active", routeActive: true },
      };
  }
}

export function checkSetupInvariants(state: SetupState): string[] {
  const violations: string[] = [];
  if (state.routeActive && (!state.audVerified || !state.policyVerified)) {
    violations.push("NeverActivateRouteBeforeAccessVerified");
  }
  if (state.foreignResourceMutated) {
    violations.push("NeverMutateForeignResource");
  }
  if (state.routeActive && !state.targetOwned) {
    violations.push("RouteRequiresOwnedTarget");
  }
  return violations;
}
