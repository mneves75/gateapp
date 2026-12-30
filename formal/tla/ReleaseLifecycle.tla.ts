import {
  initialReleaseState,
  isOneWayRisk,
  type MigrationRisk,
  type ReleaseState,
  transitionRelease,
} from "../release-lifecycle.ts";

let state: ReleaseState = initialReleaseState({
  hasD1: true,
  migrationRisk: "none",
  allowOneWay: false,
});

export function startPlan(hasD1: boolean, risk: MigrationRisk, allowOneWay: boolean) {
  if (state.phase !== "idle") return;
  const fresh = initialReleaseState({ hasD1, migrationRisk: risk, allowOneWay });
  const res = transitionRelease(fresh, { type: "plan" });
  if (res.ok) state = res.state;
}

export function checkPreconditions(cleanTree: boolean, digestMatched: boolean) {
  const res = transitionRelease(state, { type: "verify_preconditions", cleanTree, digestMatched });
  state = res.state;
}

export function checkToken(singleAccountVerified: boolean) {
  const res = transitionRelease(state, { type: "verify_token", singleAccountVerified });
  state = res.state;
}

export function checkPolicy(accessPolicyVerified: boolean) {
  const res = transitionRelease(state, { type: "verify_policy", accessPolicyVerified });
  state = res.state;
}

export function bookmarkD1() {
  const res = transitionRelease(state, { type: "capture_bookmark" });
  if (res.ok) state = res.state;
}

export function deployRelease() {
  const res = transitionRelease(state, { type: "deploy", version: "v1" });
  state = res.state;
}

export function recordSmoke(passed: boolean) {
  const res = transitionRelease(state, { type: "smoke_result", passed });
  if (res.ok) state = res.state;
}

export function writeReceipt() {
  const res = transitionRelease(state, { type: "write_receipt" });
  if (res.ok) state = res.state;
}

export function rollbackRelease(crossesOneWay: boolean) {
  const res = transitionRelease(state, { type: "rollback", targetVersion: "v0", crossesOneWay });
  if (res.ok) state = res.state;
}

export const staleDigestNeverApplies = (): boolean =>
  state.deployedVersion === null || (state.digestMatched && state.cleanTree);

export const gateBeforeRoute = (): boolean => state.deployedVersion === null || state.accessPolicyVerified;

export const oneWayRequiresOptIn = (): boolean =>
  state.deployedVersion === null || !isOneWayRisk(state.migrationRisk) || state.allowOneWay;

export const neverAutoRestoresD1 = (): boolean => !state.d1Restored;

/**
 * Checks the history variable written by the transition and, independently of isOneWayRisk(),
 * that no rolled-back state carries a one-way migration.
 */
export const rollbackNeverCrossesOneWay = (): boolean =>
  !state.rollbackCrossedOneWay &&
  (state.phase !== "rolled_back" || state.migrationRisk === "none" || state.migrationRisk === "additive");

export const verifiedVersionHasReceipt = (): boolean =>
  state.phase !== "verified" || (state.deployedVersion !== null && state.receiptWritten);
