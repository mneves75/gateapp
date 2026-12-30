import { type LiveAccessApp, verifyAccessPolicy } from "./guard.js";
import { type AppSpec, type FleetManifest, isGatedApp, isHostedApp } from "./manifest.js";

export interface LiveProbe {
  readonly path: string;
  /** Null when the request failed before any HTTP response. */
  readonly status: number | null;
  readonly location?: string | null;
}

/** Evidence about a live app. An omitted field means "not collected" and is reported as unknown. */
export interface LiveAppState {
  /** Null when Cloudflare confirmed that the Access app does not exist. */
  readonly accessApp?: LiveAccessApp | null;
  readonly accountSubdomain?: string;
  readonly workerExists?: boolean;
  readonly workersDevEnabled?: boolean;
  readonly previewUrlsEnabled?: boolean;
  readonly anonymousProbes?: readonly LiveProbe[];
  readonly expectedVersion?: string;
  readonly liveVersion?: string;
  readonly gateVersion?: string;
  readonly receiptSmokePassed?: boolean;
  readonly migrationBarrierPending?: boolean;
  readonly receiptError?: string;
}

export interface DriftFinding {
  readonly code: string;
  /** "unknown" means evidence is missing: neither healthy nor proven to be drift. */
  readonly severity: "error" | "unknown";
  readonly message: string;
}

export interface AppDriftReport {
  readonly appId: string;
  readonly status: "healthy" | "drift" | "unknown" | "not-managed";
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

function isBlockedByGate(probe: LiveProbe, teamUrl: string): boolean {
  if (probe.status === 401 || probe.status === 403) return true;
  return probe.status === 302 && (probe.location ?? "").startsWith(`${teamUrl}/`);
}

function evaluateProbes(app: AppSpec, fleet: FleetManifest, probes: readonly LiveProbe[]): DriftFinding[] {
  const findings: DriftFinding[] = [];
  for (const probe of probes) {
    const { path, status } = probe;
    if (status === null) {
      findings.push({
        code: "probe_uncollected",
        severity: "unknown",
        message: `Anonymous probe of ${path} got no HTTP response`,
      });
    } else if (!isGatedApp(app.kind)) {
      if (status !== 200) {
        findings.push({
          code: "public_probe_failed",
          severity: "error",
          message: `Public app returned HTTP ${status} for ${path}`,
        });
      }
    } else if (status >= 200 && status < 300) {
      findings.push({
        code: "anonymous_bypass",
        severity: "error",
        message: `Anonymous probe of ${path} returned HTTP ${status} on gated app "${app.id}"`,
      });
    } else if (!isBlockedByGate(probe, fleet.accessTeamUrl)) {
      findings.push({
        code: "anonymous_probe_unexpected",
        severity: "error",
        message: `Anonymous probe of ${path} returned HTTP ${status} instead of an Access login redirect, 401, or 403`,
      });
    }
  }
  return findings;
}

/**
 * Evaluates live deployment state against the declared fleet manifest. An app is healthy only when
 * every piece of evidence was collected and none of it shows drift.
 */
export function evaluateAppDrift(
  manifestApp: AppSpec,
  fleet: FleetManifest,
  liveState: LiveAppState,
): AppDriftReport {
  if (!isHostedApp(manifestApp.kind)) {
    return { appId: manifestApp.id, status: "not-managed", ok: true, findings: [] };
  }

  const findings: DriftFinding[] = [];
  const error = (code: string, message: string) => findings.push({ code, severity: "error", message });
  const unknown = (code: string, message: string) => findings.push({ code, severity: "unknown", message });
  const isGated = isGatedApp(manifestApp.kind);

  if (isGated) {
    if (liveState.accessApp === undefined) {
      unknown("access_app_uncollected", "Live Access application was not collected");
    } else if (liveState.accessApp === null) {
      error("access_app_missing", `Live Access application missing for gated app "${manifestApp.id}"`);
    } else {
      const policy = verifyAccessPolicy(manifestApp, fleet, liveState.accessApp, liveState.accountSubdomain);
      for (const violation of policy.violations) error("access_policy_drift", violation);
    }
  }

  if (!liveState.anonymousProbes?.length) {
    unknown("probe_uncollected", "No anonymous HTTP probe was collected");
  } else {
    findings.push(...evaluateProbes(manifestApp, fleet, liveState.anonymousProbes));
  }

  if (liveState.workerExists === false) {
    error("worker_missing", `Worker "${manifestApp.workerName ?? manifestApp.id}" does not exist`);
  }

  if (liveState.workersDevEnabled === undefined) {
    unknown("workers_dev_uncollected", "workers.dev state was not collected");
  } else if (fleet.mode === "custom-domain" && liveState.workersDevEnabled === true) {
    error("workers_dev_enabled", `workers.dev is enabled on custom-domain app "${manifestApp.id}"`);
  } else if (fleet.mode === "workers-dev" && liveState.workersDevEnabled === false) {
    error("workers_dev_disabled", `workers.dev is disabled on workers-dev app "${manifestApp.id}"`);
  }

  if (liveState.previewUrlsEnabled === undefined) {
    unknown("preview_urls_uncollected", "preview_urls state was not collected");
  } else if (liveState.previewUrlsEnabled === true) {
    error("preview_urls_enabled", `preview_urls is enabled on app "${manifestApp.id}"`);
  }

  if (liveState.receiptError) {
    unknown("receipt_invalid", liveState.receiptError);
  }
  if (liveState.migrationBarrierPending === true) {
    error("migration_barrier_pending", `Unresolved one-way migration barrier exists for "${manifestApp.id}"`);
  }
  if (liveState.receiptSmokePassed === false) {
    error("release_smoke_failed", `Last release smoke check failed for live version of "${manifestApp.id}"`);
  }

  if (!liveState.expectedVersion) {
    unknown("missing_expected_version", `Missing expectedVersion for app "${manifestApp.id}"`);
  }
  if (!liveState.liveVersion) {
    unknown("live_version_uncollected", "The version serving traffic was not determined");
  } else if (liveState.expectedVersion && liveState.liveVersion !== liveState.expectedVersion) {
    error(
      "version_mismatch",
      `Live version "${liveState.liveVersion}" != expected "${liveState.expectedVersion}"`,
    );
  }

  const requiredGate = manifestApp.kitVersion ?? fleet.minGateVersion;
  if (isGated && requiredGate) {
    if (!liveState.gateVersion) {
      unknown("gate_version_uncollected", "The live @gateapp/gate version was not determined");
    } else if (compareSemver(liveState.gateVersion, requiredGate) < 0) {
      error(
        "stale_gate_version",
        `@gateapp/gate ${liveState.gateVersion} is older than required ${requiredGate}`,
      );
    }
  }

  const status = findings.some((f) => f.severity === "error")
    ? "drift"
    : findings.length > 0
      ? "unknown"
      : "healthy";
  return { appId: manifestApp.id, status, ok: status === "healthy", findings };
}
