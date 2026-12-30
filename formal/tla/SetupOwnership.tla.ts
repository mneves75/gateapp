import { initialSetupState, type SetupState, transitionSetup } from "../setup-ownership.ts";

let state: SetupState = initialSetupState();

export function checkOwnership(targetOwned: boolean) {
  const res = transitionSetup(state, { type: "check_ownership", targetOwned });
  state = res.state;
}

export function configureAccess(appCreated: boolean) {
  const res = transitionSetup(state, { type: "configure_access", appCreated });
  state = res.state;
}

export function verifyAccess(audMatches: boolean, policyMatches: boolean) {
  const res = transitionSetup(state, { type: "verify_access", audMatches, policyMatches });
  state = res.state;
}

export function activateRoute() {
  const res = transitionSetup(state, { type: "activate_route" });
  if (res.ok) state = res.state;
}

export const routeNeverActivatesBeforeAccessVerified = (): boolean =>
  !state.routeActive || (state.audVerified && state.policyVerified);

export const neverMutatesForeignResource = (): boolean => !state.foreignResourceMutated;

export const routeRequiresOwnedTarget = (): boolean => !state.routeActive || state.targetOwned;
