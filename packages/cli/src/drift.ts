import { type LiveAccessApp, verifyAccessPolicy } from "./guard.js";
import type { AppSpec, FleetManifest } from "./manifest.js";

export interface LiveAppState {
  readonly accessApp?: LiveAccessApp;
  readonly workersDevEnabled?: boolean;
  readonly previewUrlsEnabled?: boolean;
  readonly anonymousProbeStatus?: number;
  readonly expectedVersion?: string;
  readonly liveVersion?: string;
  readonly gateVersion?: string;
}

export interface DriftFinding {
  readonly code: string;
  readonly severity: "error" | "warn";
  readonly message: string;
}

export interface AppDriftReport {
  readonly appId: string;
  readonly ok: boolean;
  readonly findings: DriftFinding[];
}

function compareSemver(a: string, b: string): number {
  const pa = a.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  return 0;
}

/**
 * Evaluates live deployment state against the declared fleet manifest and flags security/config drift.
 */
export function evaluateAppDrift(
  manifestApp: AppSpec,
  fleet: FleetManifest,
  liveState: LiveAppState,
): AppDriftReport {
  const findings: DriftFinding[] = [];
  const isGated = manifestApp.kind === "worker" || manifestApp.kind === "gated-static";
  const isHosted = isGated || manifestApp.kind === "public-static";

  if (isGated) {
    if (!liveState.accessApp) {
      findings.push({
        code: "access_app_missing",
        severity: "error",
        message: `Live Access application missing for gated app "${manifestApp.id}"`,
      });
    } else {
      const policy = verifyAccessPolicy(manifestApp, fleet, liveState.accessApp);
      if (!policy.ok) {
        for (const v of policy.violations) {
          findings.push({
            code: "access_policy_drift",
            severity: "error",
            message: v,
          });
        }
      }
    }

    if (liveState.anonymousProbeStatus === 200) {
      findings.push({
        code: "anonymous_bypass",
        severity: "error",
        message: `Anonymous probe returned HTTP 200 on gated app "${manifestApp.id}"`,
      });
    }
  }

  if (isHosted) {
    if (fleet.mode === "custom-domain" && liveState.workersDevEnabled === true) {
      findings.push({
        code: "workers_dev_enabled",
        severity: "error",
        message: `workers.dev is enabled on custom-domain app "${manifestApp.id}"`,
      });
    }

    if (liveState.previewUrlsEnabled === true) {
      findings.push({
        code: "preview_urls_enabled",
        severity: "error",
        message: `preview_urls is enabled on app "${manifestApp.id}"`,
      });
    }

    if (!liveState.expectedVersion) {
      findings.push({
        code: "missing_expected_version",
        severity: "error",
        message: `Missing expectedVersion for app "${manifestApp.id}"`,
      });
    } else if (liveState.liveVersion && liveState.liveVersion !== liveState.expectedVersion) {
      findings.push({
        code: "version_mismatch",
        severity: "error",
        message: `Live version "${liveState.liveVersion}" != expected "${liveState.expectedVersion}"`,
      });
    }
  }

  const requiredGate = manifestApp.kitVersion ?? fleet.minGateVersion;
  if (isGated && requiredGate && liveState.gateVersion) {
    if (compareSemver(liveState.gateVersion, requiredGate) < 0) {
      findings.push({
        code: "stale_gate_version",
        severity: "error",
        message: `@appsgate/gate ${liveState.gateVersion} is older than required ${requiredGate}`,
      });
    }
  }

  return {
    appId: manifestApp.id,
    ok: findings.length === 0,
    findings,
  };
}
