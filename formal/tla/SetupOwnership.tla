---- MODULE SetupOwnership ----
CONSTANTS BugVariant

VARIABLES
  phase,
  targetOwned,
  accessAppCreated,
  audVerified,
  policyVerified,
  routeActive,
  foreignResourceMutated

vars == <<phase, targetOwned, accessAppCreated, audVerified, policyVerified, routeActive, foreignResourceMutated>>

Phases == {"uninitialized", "ownership_checked", "access_configured", "policy_verified", "route_active", "failed"}

Init ==
  /\ phase = "uninitialized"
  /\ targetOwned = FALSE
  /\ accessAppCreated = FALSE
  /\ audVerified = FALSE
  /\ policyVerified = FALSE
  /\ routeActive = FALSE
  /\ foreignResourceMutated = FALSE

CheckOwnership(owned) ==
  /\ phase = "uninitialized"
  /\ targetOwned' = owned
  /\ phase' = IF owned THEN "ownership_checked" ELSE "failed"
  /\ UNCHANGED <<accessAppCreated, audVerified, policyVerified, routeActive, foreignResourceMutated>>

ConfigureAccess(created) ==
  /\ phase = "ownership_checked"
  /\ targetOwned
  /\ accessAppCreated' = created
  /\ phase' = IF created THEN "access_configured" ELSE "failed"
  /\ UNCHANGED <<targetOwned, audVerified, policyVerified, routeActive, foreignResourceMutated>>

VerifyAccess(audOk, polOk) ==
  /\ phase = "access_configured"
  /\ accessAppCreated
  /\ audVerified' = audOk
  /\ policyVerified' = polOk
  /\ phase' = IF audOk /\ polOk THEN "policy_verified" ELSE "failed"
  /\ UNCHANGED <<targetOwned, accessAppCreated, routeActive, foreignResourceMutated>>

ActivateRoute ==
  /\ phase = "policy_verified"
  /\ targetOwned
  /\ audVerified
  /\ policyVerified
  /\ phase' = "route_active"
  /\ routeActive' = TRUE
  /\ UNCHANGED <<targetOwned, accessAppCreated, audVerified, policyVerified, foreignResourceMutated>>

ActivateRouteEarlyBug ==
  /\ BugVariant = "route-before-access"
  /\ phase = "ownership_checked"
  /\ phase' = "route_active"
  /\ routeActive' = TRUE
  /\ UNCHANGED <<targetOwned, accessAppCreated, audVerified, policyVerified, foreignResourceMutated>>

MutateForeignBug ==
  /\ BugVariant = "mutate-foreign"
  /\ phase = "uninitialized"
  /\ phase' = "failed"
  /\ foreignResourceMutated' = TRUE
  /\ UNCHANGED <<targetOwned, accessAppCreated, audVerified, policyVerified, routeActive>>

Next ==
  \/ \E owned \in {FALSE, TRUE} : CheckOwnership(owned)
  \/ \E created \in {FALSE, TRUE} : ConfigureAccess(created)
  \/ \E a \in {FALSE, TRUE}, p \in {FALSE, TRUE} : VerifyAccess(a, p)
  \/ ActivateRoute
  \/ ActivateRouteEarlyBug
  \/ MutateForeignBug

NeverActivateRouteBeforeAccessVerified ==
  routeActive => (audVerified /\ policyVerified)

NeverMutateForeignResource ==
  ~foreignResourceMutated

RouteRequiresOwnedTarget ==
  routeActive => targetOwned

TypeOK ==
  /\ phase \in Phases
  /\ targetOwned \in {FALSE, TRUE}
  /\ accessAppCreated \in {FALSE, TRUE}
  /\ audVerified \in {FALSE, TRUE}
  /\ policyVerified \in {FALSE, TRUE}
  /\ routeActive \in {FALSE, TRUE}
  /\ foreignResourceMutated \in {FALSE, TRUE}
====
