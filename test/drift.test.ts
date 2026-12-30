import { describe, expect, it } from "vitest";
import {
  CliError,
  type CloudflareReader,
  collectLiveState,
  evaluateAppDrift,
  type FleetManifest,
  type LiveAppState,
  type LiveProbe,
} from "../packages/cli/src/index.js";
import { firstApp, makeFleet, makeLiveAccessApp } from "./helpers/fleet.js";

const fleet = makeFleet();
const app = firstApp(fleet);
const login = (path: string): LiveProbe => ({
  path,
  status: 302,
  location: `${fleet.accessTeamUrl}/cdn-cgi/access/login`,
});
const healthy: LiveAppState = {
  accessApp: makeLiveAccessApp(fleet),
  workerExists: true,
  workersDevEnabled: false,
  previewUrlsEnabled: false,
  anonymousProbes: [login("/"), { path: "/healthz", status: 401 }],
  expectedVersion: "v2",
  liveVersion: "v2",
  gateVersion: "0.1.0",
};
const evaluate = (overrides: Partial<LiveAppState>, manifest: FleetManifest = fleet) =>
  evaluateAppDrift(firstApp(manifest), manifest, { ...healthy, ...overrides });

describe("evaluateAppDrift", () => {
  it("is healthy only with complete evidence", () => {
    expect(evaluate({})).toEqual({ appId: "portal", status: "healthy", ok: true, findings: [] });
  });

  it("flags Access drift, workers_dev, preview_urls, anonymous 200, missing expectedVersion, and stale gate", () => {
    const report = evaluate({
      accessApp: makeLiveAccessApp(fleet, { aud: "bad-aud" }),
      workersDevEnabled: true,
      previewUrlsEnabled: true,
      anonymousProbes: [{ path: "/", status: 200 }],
      expectedVersion: undefined,
      gateVersion: "0.0.9",
    });
    const codes = report.findings.map((f) => f.code);
    expect(report.ok).toBe(false);
    expect(report.status).toBe("drift");
    expect(codes).toContain("access_policy_drift");
    expect(codes).toContain("workers_dev_enabled");
    expect(codes).toContain("preview_urls_enabled");
    expect(codes).toContain("anonymous_bypass");
    expect(codes).toContain("missing_expected_version");
    expect(codes).toContain("stale_gate_version");
  });

  it("reports failed smoke and pending migration barrier as drift, and invalid receipt as unknown", () => {
    expect(evaluate({ receiptSmokePassed: false })).toMatchObject({
      status: "drift",
      findings: [expect.objectContaining({ code: "release_smoke_failed" })],
    });
    expect(evaluate({ migrationBarrierPending: true })).toMatchObject({
      status: "drift",
      findings: [expect.objectContaining({ code: "migration_barrier_pending" })],
    });
    expect(evaluate({ receiptError: "corrupt receipt" })).toMatchObject({
      status: "unknown",
      findings: [expect.objectContaining({ code: "receipt_invalid", severity: "unknown" })],
    });
  });

  it.each<[keyof LiveAppState, string]>([
    ["accessApp", "access_app_uncollected"],
    ["anonymousProbes", "probe_uncollected"],
    ["workersDevEnabled", "workers_dev_uncollected"],
    ["previewUrlsEnabled", "preview_urls_uncollected"],
    ["expectedVersion", "missing_expected_version"],
    ["liveVersion", "live_version_uncollected"],
    ["gateVersion", "gate_version_uncollected"],
  ])("reports unknown, not healthy, when %s was not collected", (field, code) => {
    const report = evaluate({ [field]: undefined });
    expect(report.ok).toBe(false);
    expect(report.status).toBe("unknown");
    expect(report.findings).toEqual([expect.objectContaining({ code, severity: "unknown" })]);
  });

  it.each<[Partial<LiveAppState>, string]>([
    [{ accessApp: null }, "access_app_missing"],
    [{ workerExists: false }, "worker_missing"],
    [{ liveVersion: "v3" }, "version_mismatch"],
    [{ anonymousProbes: [login("/"), { path: "/app.js", status: 206 }] }, "anonymous_bypass"],
    [
      { anonymousProbes: [{ path: "/", status: 302, location: "https://evil.example.com/" }] },
      "anonymous_probe_unexpected",
    ],
    [{ anonymousProbes: [{ path: "/", status: 500 }] }, "anonymous_probe_unexpected"],
  ])("reports drift for %j", (overrides, code) => {
    expect(evaluate(overrides)).toMatchObject({ status: "drift", findings: [{ code }] });
  });

  it("requires a public app to answer and never judges apps it does not deploy", () => {
    const publicFleet = makeFleet({ apps: [{ ...app, kind: "public-static", publicReason: "status page" }] });
    const up = [{ path: "/", status: 200 }];
    expect(evaluate({ accessApp: undefined, anonymousProbes: up }, publicFleet).status).toBe("healthy");
    expect(evaluate({ anonymousProbes: [login("/")] }, publicFleet).findings[0]?.code).toBe(
      "public_probe_failed",
    );

    const linkFleet = makeFleet({ apps: [{ ...app, kind: "external-link" }] });
    expect(evaluateAppDrift(firstApp(linkFleet), linkFleet, {}).status).toBe("not-managed");
  });

  it("requires workers.dev enabled in workers-dev mode", () => {
    const workersDevHost = "acme-portal.acme-team.workers.dev";
    const workersDevFleet = makeFleet({
      mode: "workers-dev",
      apps: [{ ...app, hostname: workersDevHost }],
    });
    const accessApp = makeLiveAccessApp(workersDevFleet, {
      destinations: [{ type: "public", uri: workersDevHost }],
    });
    const disabled = evaluate(
      { accessApp, accountSubdomain: "acme-team", workersDevEnabled: false },
      workersDevFleet,
    );
    expect(disabled).toMatchObject({ status: "drift", ok: false });
    expect(disabled.findings.map((f) => f.code)).toContain("workers_dev_disabled");

    const enabled = evaluate(
      { accessApp, accountSubdomain: "acme-team", workersDevEnabled: true },
      workersDevFleet,
    );
    expect(enabled).toMatchObject({ status: "healthy", ok: true, findings: [] });
  });
});

describe("collectLiveState", () => {
  const reader: CloudflareReader = {
    accessApp: async () => null,
    accountSubdomain: async () => "acme-team",
    workerSubdomain: async () => ({ enabled: false, previewsEnabled: false }),
    workerAccessAud: async () => null,
    workerDeployments: async () => {
      throw new CliError("cloudflare_api_error", "deployments unavailable", 8);
    },
  };

  it("keeps API failures and unreachable hosts apart from confirmed absence", async () => {
    const { state, errors } = await collectLiveState(app, fleet, "/nonexistent", null, reader, () =>
      Promise.reject(new Error("ENOTFOUND")),
    );
    expect(state.accessApp).toBeNull();
    expect(state.workerExists).toBeUndefined();
    expect(state.liveVersion).toBeUndefined();
    expect(state.anonymousProbes).toEqual(
      ["/", "/healthz", "/favicon.ico"].map((path) => ({ path, status: null })),
    );
    expect(errors).toEqual(["deployments unavailable"]);
  });
});
