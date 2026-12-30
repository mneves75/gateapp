import type { AppSpec, FleetManifest } from "./manifest.js";
import type { ApplyReceipt } from "./receipt.js";

export interface LiveWorkerIdentity {
  readonly exists: boolean;
  readonly versionIds: readonly string[];
  readonly accessAud: string | null;
}

export interface OwnershipAssessment {
  readonly owned: boolean;
  readonly evidence: string;
}

/**
 * Decides whether deploying to this Worker name can overwrite another app. Ownership is only granted
 * on positive evidence: the name is unused, the live Worker enforces this app's own Access AUD, or a
 * receipt for this app names a version in the Worker's live deployment history.
 */
export function assessWorkerOwnership(
  app: AppSpec,
  manifest: FleetManifest,
  receipt: ApplyReceipt | null,
  worker: LiveWorkerIdentity,
): OwnershipAssessment {
  const workerName = app.workerName ?? app.id;
  if (!worker.exists) {
    return { owned: true, evidence: `Worker name "${workerName}" is unused in the account` };
  }

  if (worker.accessAud !== null) {
    const sharers = manifest.apps.filter((other) => other.accessAud === worker.accessAud);
    if (sharers.length === 1 && sharers[0]?.id === app.id) {
      return { owned: true, evidence: `Live Worker "${workerName}" enforces this app's Access AUD` };
    }
  }

  const receiptIsLive = receipt !== null && worker.versionIds.includes(receipt.deployedVersion);
  if (receiptIsLive && (worker.accessAud === null || worker.accessAud === receipt.accessAud)) {
    return { owned: true, evidence: `Receipt version ${receipt.deployedVersion} is in the live history` };
  }

  return {
    owned: false,
    evidence: `Worker "${workerName}" already exists and neither its ACCESS_AUD binding nor a receipt proves it belongs to "${app.id}"`,
  };
}
