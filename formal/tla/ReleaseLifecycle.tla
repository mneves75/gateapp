---- MODULE ReleaseLifecycle ----
EXTENDS Naturals

CONSTANTS BugVariant

VARIABLES
  phase,
  cleanTree,
  digestMatched,
  tokenOk,
  policyOk,
  hasD1,
  d1Bookmarked,
  d1Restored,
  migrationRisk,
  allowOneWay,
  deployedVersion,
  receiptWritten,
  smokePassed,
  rollbackCrossedOneWay

vars == <<phase, cleanTree, digestMatched, tokenOk, policyOk, hasD1, d1Bookmarked, d1Restored, migrationRisk, allowOneWay, deployedVersion, receiptWritten, smokePassed, rollbackCrossedOneWay>>

Phases == {"idle", "planned", "token_verified", "policy_verified", "bookmarked", "deployed", "verified", "rolled_back", "aborted"}
Risks == {"none", "additive", "one-way-do", "one-way-sql", "one-way-unknown"}
IsOneWay(r) == r \in {"one-way-do", "one-way-sql", "one-way-unknown"}

Init ==
  /\ phase = "idle"
  /\ cleanTree = FALSE
  /\ digestMatched = FALSE
  /\ tokenOk = FALSE
  /\ policyOk = FALSE
  /\ hasD1 \in {FALSE, TRUE}
  /\ d1Bookmarked = FALSE
  /\ d1Restored = FALSE
  /\ migrationRisk \in Risks
  /\ allowOneWay \in {FALSE, TRUE}
  /\ deployedVersion = 0
  /\ receiptWritten = FALSE
  /\ smokePassed = FALSE
  /\ rollbackCrossedOneWay = FALSE

Plan ==
  /\ phase = "idle"
  /\ phase' = "planned"
  /\ UNCHANGED <<cleanTree, digestMatched, tokenOk, policyOk, hasD1, d1Bookmarked, d1Restored, migrationRisk, allowOneWay, deployedVersion, receiptWritten, smokePassed, rollbackCrossedOneWay>>

CheckPreconditions(c, d) ==
  /\ phase = "planned"
  /\ ~cleanTree \/ ~digestMatched
  /\ cleanTree' = c
  /\ digestMatched' = d
  /\ phase' = IF c /\ d THEN "planned" ELSE "aborted"
  /\ UNCHANGED <<tokenOk, policyOk, hasD1, d1Bookmarked, d1Restored, migrationRisk, allowOneWay, deployedVersion, receiptWritten, smokePassed, rollbackCrossedOneWay>>

VerifyToken(ok) ==
  /\ phase = "planned"
  /\ cleanTree
  /\ digestMatched
  /\ tokenOk' = ok
  /\ phase' = IF ok THEN "token_verified" ELSE "aborted"
  /\ UNCHANGED <<cleanTree, digestMatched, policyOk, hasD1, d1Bookmarked, d1Restored, migrationRisk, allowOneWay, deployedVersion, receiptWritten, smokePassed, rollbackCrossedOneWay>>

VerifyPolicy(ok) ==
  /\ phase = "token_verified"
  /\ tokenOk
  /\ policyOk' = ok
  /\ phase' = IF ok THEN "policy_verified" ELSE "aborted"
  /\ UNCHANGED <<cleanTree, digestMatched, tokenOk, hasD1, d1Bookmarked, d1Restored, migrationRisk, allowOneWay, deployedVersion, receiptWritten, smokePassed, rollbackCrossedOneWay>>

CaptureBookmark ==
  /\ phase = "policy_verified"
  /\ phase' = "bookmarked"
  /\ d1Bookmarked' = hasD1
  /\ UNCHANGED <<cleanTree, digestMatched, tokenOk, policyOk, hasD1, d1Restored, migrationRisk, allowOneWay, deployedVersion, receiptWritten, smokePassed, rollbackCrossedOneWay>>

Deploy ==
  /\ (phase = IF hasD1 THEN "bookmarked" ELSE "policy_verified")
  /\ (BugVariant = "skip-digest" \/ (digestMatched /\ cleanTree))
  /\ tokenOk
  /\ policyOk
  /\ IF IsOneWay(migrationRisk) /\ ~allowOneWay /\ BugVariant # "ignore-one-way"
     THEN /\ phase' = "aborted"
          /\ UNCHANGED <<deployedVersion, receiptWritten>>
     ELSE /\ phase' = "deployed"
          /\ deployedVersion' = 1
          /\ receiptWritten' = FALSE
  /\ UNCHANGED <<cleanTree, digestMatched, tokenOk, policyOk, hasD1, d1Bookmarked, d1Restored, migrationRisk, allowOneWay, smokePassed, rollbackCrossedOneWay>>

SkipDigestDeployBug ==
  /\ BugVariant = "skip-digest"
  /\ phase = "planned"
  /\ ~digestMatched
  /\ phase' = "deployed"
  /\ deployedVersion' = 1
  /\ receiptWritten' = FALSE
  /\ UNCHANGED <<cleanTree, digestMatched, tokenOk, policyOk, hasD1, d1Bookmarked, d1Restored, migrationRisk, allowOneWay, smokePassed, rollbackCrossedOneWay>>

Smoke(ok) ==
  /\ phase = "deployed"
  /\ smokePassed' = ok
  /\ UNCHANGED <<phase, cleanTree, digestMatched, tokenOk, policyOk, hasD1, d1Bookmarked, d1Restored, migrationRisk, allowOneWay, deployedVersion, receiptWritten, rollbackCrossedOneWay>>

WriteReceipt ==
  /\ phase = "deployed"
  /\ deployedVersion > 0
  /\ receiptWritten' = TRUE
  /\ phase' = IF smokePassed THEN "verified" ELSE "deployed"
  /\ UNCHANGED <<cleanTree, digestMatched, tokenOk, policyOk, hasD1, d1Bookmarked, d1Restored, migrationRisk, allowOneWay, deployedVersion, smokePassed, rollbackCrossedOneWay>>

Rollback ==
  /\ phase \in {"deployed", "verified"}
  /\ (BugVariant = "rollback-one-way" \/ ~IsOneWay(migrationRisk))
  /\ phase' = "rolled_back"
  /\ deployedVersion' = 0
  /\ receiptWritten' = FALSE
  /\ rollbackCrossedOneWay' = IsOneWay(migrationRisk)
  /\ d1Restored' = (BugVariant = "auto-restore-d1" /\ hasD1)
  /\ UNCHANGED <<cleanTree, digestMatched, tokenOk, policyOk, hasD1, d1Bookmarked, migrationRisk, allowOneWay, smokePassed>>

Next ==
  \/ Plan
  \/ \E c \in {FALSE, TRUE}, d \in {FALSE, TRUE} : CheckPreconditions(c, d)
  \/ \E ok \in {FALSE, TRUE} : VerifyToken(ok)
  \/ \E ok \in {FALSE, TRUE} : VerifyPolicy(ok)
  \/ CaptureBookmark
  \/ Deploy
  \/ SkipDigestDeployBug
  \/ \E ok \in {FALSE, TRUE} : Smoke(ok)
  \/ WriteReceipt
  \/ Rollback

StaleDigestNeverApplies ==
  deployedVersion > 0 => (digestMatched /\ cleanTree)

GateBeforeRoute ==
  deployedVersion > 0 => policyOk

OneWayRequiresOptIn ==
  (deployedVersion > 0 /\ IsOneWay(migrationRisk)) => allowOneWay

RollbackNeverCrossesOneWay ==
  ~rollbackCrossedOneWay

NeverAutoRestoresD1 ==
  ~d1Restored

VerifiedVersionHasReceipt ==
  phase = "verified" => (deployedVersion > 0 /\ receiptWritten)

TypeOK ==
  /\ phase \in Phases
  /\ migrationRisk \in Risks
  /\ cleanTree \in {FALSE, TRUE}
  /\ digestMatched \in {FALSE, TRUE}
  /\ tokenOk \in {FALSE, TRUE}
  /\ policyOk \in {FALSE, TRUE}
  /\ hasD1 \in {FALSE, TRUE}
  /\ d1Bookmarked \in {FALSE, TRUE}
  /\ d1Restored \in {FALSE, TRUE}
  /\ allowOneWay \in {FALSE, TRUE}
  /\ receiptWritten \in {FALSE, TRUE}
  /\ smokePassed \in {FALSE, TRUE}
  /\ rollbackCrossedOneWay \in {FALSE, TRUE}
====
