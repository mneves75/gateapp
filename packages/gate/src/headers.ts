export interface SecurityHeaderOptions {
  readonly csp?: string;
  readonly cacheControl?: string;
}

const DEFAULT_CSP = "default-src 'self'; base-uri 'self'; frame-ancestors 'none'; object-src 'none'";
const DEFAULT_CACHE_CONTROL = "private, no-store";

/**
 * Applies defensive security headers to a Response without mutating immutable upstream headers.
 * Preserves an existing Content-Security-Policy header if the upstream response already sets one.
 */
export function applySecurityHeaders(response: Response, options: SecurityHeaderOptions = {}): Response {
  const headers = new Headers(response.headers);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("Cross-Origin-Opener-Policy", "same-origin");
  headers.set("Cache-Control", options.cacheControl ?? DEFAULT_CACHE_CONTROL);

  if (!headers.has("Content-Security-Policy")) {
    headers.set("Content-Security-Policy", options.csp ?? DEFAULT_CSP);
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
