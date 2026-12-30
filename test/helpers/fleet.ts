import type { AppSpec, FleetManifest, LiveAccessApp } from "../../packages/cli/src/index.js";

export const ACCOUNT_ID = "00000000000000000000000000000000";
export const OTHER_ACCOUNT_ID = "11111111111111111111111111111111";
export const ACCESS_APP_ID = "00000000-0000-0000-0000-000000000001";
export const ACCESS_AUD = "0000000000000000000000000000000000000000000000000000000000000001";

export function makeFleet(overrides: Partial<FleetManifest> = {}): FleetManifest {
  return {
    schemaVersion: 1,
    client: "Acme",
    accountId: ACCOUNT_ID,
    mode: "custom-domain",
    accessTeamUrl: "https://acme.cloudflareaccess.com",
    admins: ["admin@acme.example.com"],
    allowlistDomains: ["acme.example.com"],
    allowlistEmails: ["partner@acme-partner.example.org"],
    minGateVersion: "0.1.0",
    apps: [
      {
        id: "portal",
        name: "Acme Portal",
        description: "Main portal",
        kind: "worker",
        hostname: "portal.acme.example.com",
        workerName: "acme-portal",
        dir: "./apps/portal",
        accessAppId: ACCESS_APP_ID,
        accessAud: ACCESS_AUD,
        rateLimitNamespaceId: 200100,
        hasD1: true,
        d1DatabaseName: "acme-portal-db",
        healthPath: "/healthz",
        kitVersion: "0.1.0",
      },
    ],
    ...overrides,
  };
}

export function firstApp(fleet: FleetManifest): AppSpec {
  const app = fleet.apps[0];
  if (!app) throw new Error("Expected at least one app in test fleet");
  return app;
}

export function makeLiveAccessApp(
  fleet: FleetManifest,
  overrides: Partial<LiveAccessApp> = {},
): LiveAccessApp {
  const app = firstApp(fleet);
  return {
    id: app.accessAppId,
    type: "self_hosted",
    domain: app.hostname,
    aud: app.accessAud,
    policies: [
      {
        id: "pol-allow-1",
        name: "Acme allowlist",
        decision: "allow",
        include: [
          { email_domain: { domain: "acme.example.com" } },
          { email: { email: "admin@acme.example.com" } },
          { email: { email: "partner@acme-partner.example.org" } },
        ],
      },
    ],
    ...overrides,
  };
}
