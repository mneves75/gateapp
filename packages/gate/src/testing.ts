import { generateKeyPairSync } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { type JWK, SignJWT } from "jose";

export interface LocalAccessIssuer {
  readonly teamUrl: string;
  readonly jwksUrl: string;
  readonly kid: string;
  readonly defaultAud: string;
  signHumanJwt(options?: {
    email?: string;
    /** Pass null to sign a token without a subject. */
    sub?: string | null;
    aud?: string;
    iss?: string;
    iat?: number;
    exp?: number;
    type?: string;
    kid?: string;
    alg?: "RS256" | "RS512";
    extraClaims?: Record<string, unknown>;
  }): Promise<string>;
  signServiceJwt(options?: {
    commonName?: string;
    aud?: string;
    iss?: string;
    iat?: number;
    exp?: number;
    type?: string;
    kid?: string;
  }): Promise<string>;
  signWrongAudienceJwt(email?: string): Promise<string>;
  signWrongIssuerJwt(email?: string): Promise<string>;
  signExpiredJwt(email?: string): Promise<string>;
  signNoneAlgJwt(email?: string): string;
  signUnicodeEmailJwt(localPrefix?: string, domain?: string): Promise<string>;
  signWrongTypeJwt(email?: string, type?: string): Promise<string>;
  signHs256Jwt(email?: string): Promise<string>;
  signForeignKeyJwt(email?: string): Promise<string>;
  close(): Promise<void>;
}

function base64UrlEncode(input: string): string {
  return Buffer.from(input, "utf8").toString("base64url");
}

/**
 * Starts a local loopback HTTP JWKS server backed by a real RSA-2048 keypair and returns
 * a token minter for integration tests against real workerd (zero dev auth bypasses).
 */
export async function createLocalAccessIssuer(
  options: { defaultAud?: string; kid?: string } = {},
): Promise<LocalAccessIssuer> {
  const defaultAud = options.defaultAud ?? "0000000000000000000000000000000000000000000000000000000000000001";
  const kid = options.kid ?? "appsgate-local-test-key-1";

  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const foreignKeyPair = generateKeyPairSync("rsa", { modulusLength: 2048 });

  const exportedPublic = publicKey.export({ format: "jwk" }) as JWK;
  const jwksPayload = JSON.stringify({
    keys: [
      {
        ...exportedPublic,
        kid,
        use: "sig",
      },
    ],
  });

  const server: Server = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/cdn-cgi/access/certs") {
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      res.end(jwksPayload);
      return;
    }
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not found");
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const address = server.address() as AddressInfo;
  const teamUrl = `http://127.0.0.1:${address.port}`;
  const jwksUrl = `${teamUrl}/cdn-cgi/access/certs`;

  const nowSeconds = () => Math.floor(Date.now() / 1000);

  async function signHumanJwt(
    claims: {
      email?: string;
      /** Pass null to sign a token without a subject. */
      sub?: string | null;
      aud?: string;
      iss?: string;
      iat?: number;
      exp?: number;
      type?: string;
      kid?: string;
      alg?: "RS256" | "RS512";
      extraClaims?: Record<string, unknown>;
    } = {},
    signingKey = privateKey,
  ): Promise<string> {
    const now = nowSeconds();
    const payload: Record<string, unknown> = {
      ...claims.extraClaims,
      email: claims.email ?? "operator@acme.example.com",
      sub: claims.sub === null ? undefined : (claims.sub ?? "user-123"),
    };
    if (claims.type !== undefined) payload.type = claims.type;
    else payload.type = "app";

    return await new SignJWT(payload)
      .setProtectedHeader({ alg: claims.alg ?? "RS256", kid: claims.kid ?? kid, typ: "JWT" })
      .setIssuer(claims.iss ?? teamUrl)
      .setAudience(claims.aud ?? defaultAud)
      .setIssuedAt(claims.iat ?? now)
      .setExpirationTime(claims.exp ?? now + 300)
      .sign(signingKey);
  }

  async function signServiceJwt(
    claims: {
      commonName?: string;
      aud?: string;
      iss?: string;
      iat?: number;
      exp?: number;
      type?: string;
      kid?: string;
    } = {},
  ): Promise<string> {
    const now = nowSeconds();
    const payload: Record<string, unknown> = {
      common_name: claims.commonName ?? "ci-bot.acme.example.com",
      type: claims.type ?? "app",
    };
    return await new SignJWT(payload)
      .setProtectedHeader({ alg: "RS256", kid: claims.kid ?? kid, typ: "JWT" })
      .setIssuer(claims.iss ?? teamUrl)
      .setAudience(claims.aud ?? defaultAud)
      .setIssuedAt(claims.iat ?? now)
      .setExpirationTime(claims.exp ?? now + 300)
      .sign(privateKey);
  }

  return {
    teamUrl,
    jwksUrl,
    kid,
    defaultAud,
    signHumanJwt: (claims) => signHumanJwt(claims),
    signServiceJwt,
    signWrongAudienceJwt: (email) =>
      signHumanJwt({
        email,
        aud: "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
      }),
    signWrongIssuerJwt: (email) =>
      signHumanJwt({
        email,
        iss: "https://other-team.cloudflareaccess.com",
      }),
    signExpiredJwt: (email) =>
      signHumanJwt({
        email,
        iat: nowSeconds() - 600,
        exp: nowSeconds() - 60,
      }),
    signNoneAlgJwt: (email = "admin@acme.example.com") => {
      const now = nowSeconds();
      const header = base64UrlEncode(JSON.stringify({ alg: "none", typ: "JWT" }));
      const payload = base64UrlEncode(
        JSON.stringify({
          iss: teamUrl,
          aud: defaultAud,
          email,
          sub: "spoofed",
          type: "app",
          iat: now,
          exp: now + 300,
        }),
      );
      return `${header}.${payload}.`;
    },
    signUnicodeEmailJwt: (localPrefix = "\u212Aelvin", domain = "acme.example.com") =>
      signHumanJwt({
        email: `${localPrefix}@${domain}`,
      }),
    signWrongTypeJwt: (email, type = "org") =>
      signHumanJwt({
        email,
        type,
      }),
    signHs256Jwt: async (email = "admin@acme.example.com") => {
      const now = nowSeconds();
      const secret = new TextEncoder().encode("test-hs256-symmetric-secret-for-negative-control");
      return await new SignJWT({
        email,
        sub: "hs256-user",
        type: "app",
      })
        .setProtectedHeader({ alg: "HS256", kid, typ: "JWT" })
        .setIssuer(teamUrl)
        .setAudience(defaultAud)
        .setIssuedAt(now)
        .setExpirationTime(now + 300)
        .sign(secret);
    },
    signForeignKeyJwt: (email) => signHumanJwt({ email }, foreignKeyPair.privateKey),
    close: async () => {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    },
  };
}
