export interface AccessConfig {
  readonly teamUrl: string;
  readonly aud: string;
  readonly isLoopback: boolean;
}

const CLOUDFLARE_ACCESS_HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/;
const LOOPBACK_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\]|::1)(?::([1-9][0-9]{0,4}))?$/;
const VALID_AUD = /^[\x21-\x7e]+$/;

function isValidPort(rawPort: string | undefined): boolean {
  if (rawPort === undefined) return true;
  const port = Number(rawPort);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function isLoopbackHost(rawHost: string | undefined): boolean {
  if (typeof rawHost !== "string") return false;
  const trimmed = rawHost.replace(/^[ \t]+|[ \t]+$/g, "").toLowerCase();
  if (!trimmed) return false;
  const match = LOOPBACK_HOST.exec(trimmed);
  if (!match) return false;
  return isValidPort(match[1]);
}

function hasForbiddenUrlSyntax(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return /[\\@?#]/.test(raw);
}

/**
 * Parses and strictly validates Cloudflare Access team URL and AUD.
 * Fails closed (returns null) on any malformed, non-HTTPS, path/query/hash/userinfo-bearing,
 * or non-cloudflareaccess.com URL. Loopback HTTP team URLs are allowed ONLY when requestHost
 * is also a loopback host.
 */
export function parseAccessConfig(
  rawTeamUrl: string | undefined,
  rawAud: string | undefined,
  requestHost: string | undefined,
): AccessConfig | null {
  if (typeof rawTeamUrl !== "string" || typeof rawAud !== "string") return null;

  const teamUrlInput = rawTeamUrl.replace(/^[ \t]+|[ \t]+$/g, "");
  const aud = rawAud.replace(/^[ \t]+|[ \t]+$/g, "");

  if (!teamUrlInput || !aud || !VALID_AUD.test(aud)) return null;
  if (hasForbiddenUrlSyntax(teamUrlInput)) return null;

  let parsed: URL;
  try {
    parsed = new URL(teamUrlInput);
  } catch {
    return null;
  }

  if (parsed.username !== "" || parsed.password !== "") return null;
  if (parsed.search !== "" || parsed.hash !== "") return null;
  if (parsed.pathname !== "/") return null;

  const lowerHost = parsed.hostname.toLowerCase();

  if (parsed.protocol === "https:") {
    if (parsed.port !== "") return null;
    if (!CLOUDFLARE_ACCESS_HOST.test(lowerHost)) return null;
    return {
      teamUrl: `https://${lowerHost}`,
      aud,
      isLoopback: false,
    };
  }

  if (parsed.protocol === "http:") {
    if (!isLoopbackHost(parsed.host)) return null;
    if (!isLoopbackHost(requestHost)) return null;
    return {
      teamUrl: parsed.origin,
      aud,
      isLoopback: true,
    };
  }

  return null;
}
