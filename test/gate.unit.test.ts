import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  applySecurityHeaders,
  clearJwksCache,
  deriveRateLimitNamespaceId,
  foldAsciiEmail,
  isAllowedEmail,
  parseAccessConfig,
  verifyAccessIdentity,
  verifyServiceTokenIdentity,
} from "../packages/gate/src/index.js";
import { createLocalAccessIssuer, type LocalAccessIssuer } from "../packages/gate/src/testing.js";

describe("parseAccessConfig", () => {
  it("accepts valid cloudflareaccess.com HTTPS team URLs and normalizes origin", () => {
    const cfg = parseAccessConfig("https://ACME.cloudflareaccess.com/", "aud-123", "portal.acme.example.com");
    expect(cfg).toEqual({
      teamUrl: "https://acme.cloudflareaccess.com",
      aud: "aud-123",
      isLoopback: false,
    });
  });

  it("rejects missing, empty, or malformed AUD values", () => {
    expect(parseAccessConfig("https://acme.cloudflareaccess.com", "", "portal.acme.example.com")).toBeNull();
    expect(
      parseAccessConfig("https://acme.cloudflareaccess.com", undefined, "portal.acme.example.com"),
    ).toBeNull();
    expect(
      parseAccessConfig("https://acme.cloudflareaccess.com", "bad aud", "portal.acme.example.com"),
    ).toBeNull();
  });

  it("rejects non-cloudflareaccess.com domains, subdomains, ports, paths, queries, hashes, and userinfo", () => {
    const bad = [
      "https://evil.example.com",
      "https://evil.acme.cloudflareaccess.com",
      "https://acme.cloudflareaccess.com:8443",
      "https://acme.cloudflareaccess.com/login",
      "https://acme.cloudflareaccess.com/?foo=bar",
      "https://acme.cloudflareaccess.com/#frag",
      `https://${"user:pass"}@${"acme.cloudflareaccess.com"}`,
      "https://acme.cloudflareaccess.com\\",
      "http://acme.cloudflareaccess.com",
    ];
    for (const url of bad) {
      expect(parseAccessConfig(url, "aud-123", "portal.acme.example.com"), url).toBeNull();
    }
  });

  it("allows loopback HTTP team URLs ONLY when requestHost is also loopback", () => {
    expect(parseAccessConfig("http://127.0.0.1:8787", "aud-1", "127.0.0.1:8788")?.isLoopback).toBe(true);
    expect(parseAccessConfig("http://localhost:8787", "aud-1", "localhost:8788")?.isLoopback).toBe(true);
    expect(parseAccessConfig("http://[::1]:8787", "aud-1", "[::1]:8788")?.isLoopback).toBe(true);

    expect(parseAccessConfig("http://127.0.0.1:8787", "aud-1", "portal.acme.example.com")).toBeNull();
    expect(parseAccessConfig("http://evil.example.com", "aud-1", "127.0.0.1:8788")).toBeNull();
    expect(parseAccessConfig("http://localhost:8787", "aud-1", "localhost.evil.example")).toBeNull();
    expect(parseAccessConfig("http://127.0.0.1:99999", "aud-1", "127.0.0.1:8788")).toBeNull();
  });
});

describe("foldAsciiEmail & isAllowedEmail", () => {
  it("folds only ASCII uppercase and ASCII spaces/tabs", () => {
    expect(foldAsciiEmail(" \tAlice@ACME.Example.COM\t ")).toBe("alice@acme.example.com");
    expect(foldAsciiEmail("\u212Aelvin@acme.example.com")).toBe("\u212Aelvin@acme.example.com");
    expect(foldAsciiEmail("\u00a0alice@acme.example.com")).toBe("\u00a0alice@acme.example.com");
  });

  it("enforces exact domain matching and rejects suffix, multi-@, and Unicode smuggling", () => {
    const policy = {
      admins: ["admin@acme.example.org"],
      allowlistDomains: ["acme.example.com"],
      allowlistEmails: ["guest@partner.example.test"],
    };

    expect(isAllowedEmail("Alice@Acme.Example.Com", policy)).toBe(true);
    expect(isAllowedEmail("ADMIN@acme.example.org", policy)).toBe(true);
    expect(isAllowedEmail("guest@partner.example.test", policy)).toBe(true);

    expect(isAllowedEmail("eve@evil-acme.example.com", policy)).toBe(false);
    expect(isAllowedEmail("eve@sub.acme.example.com", policy)).toBe(false);
    expect(isAllowedEmail("a@b@acme.example.com", policy)).toBe(false);
    expect(isAllowedEmail("a@b@acme.example.com", { allowlistEmails: ["a@b@acme.example.com"] })).toBe(false);
    expect(isAllowedEmail("\u212Aelvin@acme.example.com", policy)).toBe(false);
    expect(isAllowedEmail("\u00a0alice@acme.example.com", policy)).toBe(false);
  });
});

describe("applySecurityHeaders", () => {
  it("sets defensive headers and preserves existing CSP", () => {
    const base = new Response("ok", {
      headers: { "Content-Type": "text/plain" },
    });
    const secured = applySecurityHeaders(base);
    expect(secured.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(secured.headers.get("X-Frame-Options")).toBe("DENY");
    expect(secured.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(secured.headers.get("Cross-Origin-Opener-Policy")).toBe("same-origin");
    expect(secured.headers.get("Cache-Control")).toBe("private, no-store");
    expect(secured.headers.get("Content-Security-Policy")).toContain("default-src 'self'");

    const withCsp = new Response("ok", {
      headers: { "Content-Security-Policy": "default-src 'none'" },
    });
    expect(
      applySecurityHeaders(withCsp, { csp: "default-src 'self'" }).headers.get("Content-Security-Policy"),
    ).toBe("default-src 'none'");
  });
});

describe("deriveRateLimitNamespaceId", () => {
  it("produces deterministic IDs in [10000, 999999999] avoiding 1001/1002", () => {
    const a = deriveRateLimitNamespaceId("portal");
    const b = deriveRateLimitNamespaceId("PORTAL");
    const c = deriveRateLimitNamespaceId("handbook");
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    for (const id of [a, c]) {
      expect(id).toBeGreaterThanOrEqual(10_000);
      expect(id).toBeLessThanOrEqual(999_999_999);
      expect(id).not.toBe(1001);
      expect(id).not.toBe(1002);
    }
    expect(() => deriveRateLimitNamespaceId("bad id!")).toThrow();
  });
});

describe("verifyAccessIdentity & verifyServiceTokenIdentity", () => {
  let issuer: LocalAccessIssuer;

  beforeAll(async () => {
    issuer = await createLocalAccessIssuer();
    clearJwksCache();
  });

  afterAll(async () => {
    await issuer.close();
  });

  function makeReq(token?: string, extraHeaders: Record<string, string> = {}) {
    const headers = new Headers(extraHeaders);
    if (token !== undefined) headers.set("cf-access-jwt-assertion", token);
    return new Request(`${issuer.teamUrl}/`, { headers });
  }

  it("verifies valid human JWT and derives SHA-256 authorKey", async () => {
    const cfg = parseAccessConfig(issuer.teamUrl, issuer.defaultAud, "127.0.0.1:8787");
    if (!cfg) throw new Error("expected valid loopback config");
    const token = await issuer.signHumanJwt({ email: "Alice@Acme.Example.com", sub: "sub-42" });
    const identity = await verifyAccessIdentity(makeReq(token), cfg);
    expect(identity?.kind).toBe("human");
    expect(identity?.email).toBe("alice@acme.example.com");
    expect(identity?.authorKey).toMatch(/^[0-9a-f]{64}$/);
    expect(identity?.issuedAt).toBeGreaterThan(0);
  });

  it("derives distinct author keys per subject and none when the subject is missing or empty", async () => {
    const cfg = parseAccessConfig(issuer.teamUrl, issuer.defaultAud, "127.0.0.1:8787");
    if (!cfg) throw new Error("expected valid loopback config");
    const identify = async (sub: string | null) =>
      verifyAccessIdentity(makeReq(await issuer.signHumanJwt({ sub })), cfg);
    const [a, b, empty, missing] = await Promise.all(["sub-a", "sub-b", "", null].map(identify));
    expect(a?.authorKey).not.toBe(b?.authorKey);
    expect(empty).toMatchObject({ email: "operator@acme.example.com", authorKey: null });
    expect(missing).toMatchObject({ email: "operator@acme.example.com", authorKey: null });
  });

  it("rejects oversized JWT, bad alg, wrong aud/iss, expired, wrong type, foreign key, and cookie-only requests", async () => {
    const cfg = parseAccessConfig(issuer.teamUrl, issuer.defaultAud, "127.0.0.1:8787");
    if (!cfg) throw new Error("expected valid loopback config");

    const oversizedValidJwt = await issuer.signHumanJwt({
      email: "operator@acme.example.com",
      extraClaims: { pad: "x".repeat(8200) },
    });
    expect(oversizedValidJwt.length).toBeGreaterThan(8192);
    expect(await verifyAccessIdentity(makeReq(oversizedValidJwt), cfg)).toBeNull();

    const rs512Jwt = await issuer.signHumanJwt({
      email: "operator@acme.example.com",
      alg: "RS512",
    });
    expect(await verifyAccessIdentity(makeReq(rs512Jwt), cfg)).toBeNull();

    expect(await verifyAccessIdentity(makeReq(issuer.signNoneAlgJwt()), cfg)).toBeNull();
    expect(await verifyAccessIdentity(makeReq(await issuer.signHs256Jwt()), cfg)).toBeNull();
    expect(await verifyAccessIdentity(makeReq(await issuer.signWrongAudienceJwt()), cfg)).toBeNull();
    expect(await verifyAccessIdentity(makeReq(await issuer.signWrongIssuerJwt()), cfg)).toBeNull();
    expect(await verifyAccessIdentity(makeReq(await issuer.signExpiredJwt()), cfg)).toBeNull();
    expect(
      await verifyAccessIdentity(makeReq(await issuer.signWrongTypeJwt(undefined, "org")), cfg),
    ).toBeNull();
    expect(await verifyAccessIdentity(makeReq(await issuer.signForeignKeyJwt()), cfg)).toBeNull();
    expect(
      await verifyAccessIdentity(
        makeReq(undefined, {
          Cookie: `CF_Authorization=${await issuer.signHumanJwt()}`,
          "Cf-Access-Authenticated-User-Email": "admin@acme.example.com",
        }),
        cfg,
      ),
    ).toBeNull();
  });

  it("rejects Kelvin-sign email in both verifier and allowlist", async () => {
    const cfg = parseAccessConfig(issuer.teamUrl, issuer.defaultAud, "127.0.0.1:8787");
    if (!cfg) throw new Error("expected valid loopback config");
    const unicodeJwt = await issuer.signUnicodeEmailJwt("\u212Aelvin", "acme.example.com");
    const identity = await verifyAccessIdentity(makeReq(unicodeJwt), cfg);
    expect(identity).toBeNull();
    expect(
      isAllowedEmail("\u212Aelvin@acme.example.com", { allowlistEmails: ["kelvin@acme.example.com"] }),
    ).toBe(false);
  });

  it("keeps service-token verifier strictly separate from human verifier", async () => {
    const cfg = parseAccessConfig(issuer.teamUrl, issuer.defaultAud, "127.0.0.1:8787");
    if (!cfg) throw new Error("expected valid loopback config");
    const svcToken = await issuer.signServiceJwt({ commonName: "ci-bot.acme.example.com" });
    const badTypeSvc = await issuer.signServiceJwt({ commonName: "ci-bot.acme.example.com", type: "org" });
    const humanToken = await issuer.signHumanJwt({ email: "operator@acme.example.com" });

    expect(await verifyAccessIdentity(makeReq(svcToken), cfg)).toBeNull();
    expect(
      await verifyServiceTokenIdentity(makeReq(humanToken), cfg, ["ci-bot.acme.example.com"]),
    ).toBeNull();
    expect(
      await verifyServiceTokenIdentity(makeReq(badTypeSvc), cfg, ["ci-bot.acme.example.com"]),
    ).toBeNull();
    expect(await verifyServiceTokenIdentity(makeReq(svcToken), cfg, [])).toBeNull();
    expect(await verifyServiceTokenIdentity(makeReq(svcToken), cfg, ["other.acme.example.com"])).toBeNull();

    const ok = await verifyServiceTokenIdentity(makeReq(svcToken), cfg, ["ci-bot.acme.example.com"]);
    expect(ok?.kind).toBe("service");
    expect(ok?.commonName).toBe("ci-bot.acme.example.com");
  });
});
