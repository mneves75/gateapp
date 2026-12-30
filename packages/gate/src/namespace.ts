const MIN_NAMESPACE_ID = 10_000;
const MAX_NAMESPACE_ID = 999_999_999;
const SPAN = MAX_NAMESPACE_ID - MIN_NAMESPACE_ID + 1;
const RESERVED_NAMESPACE_IDS = new Set([1001, 1002]);

/**
 * Deterministically derives a Cloudflare Rate Limiting namespace_id in [10000, 999999999]
 * from an appId using 32-bit FNV-1a mixed with Murmur finalizer. Never collides with 1001 or 1002.
 */
export function deriveRateLimitNamespaceId(appId: string): number {
  const normalized = appId.trim().toLowerCase();
  if (!normalized || !/^[a-z0-9][a-z0-9-]*$/.test(normalized)) {
    throw new Error(`Invalid appId for rate-limit namespace derivation: "${appId}"`);
  }

  let hash = 0x811c9dc5;
  for (let i = 0; i < normalized.length; i += 1) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b);
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0xc2b2ae35);
  hash ^= hash >>> 16;

  const unsigned = hash >>> 0;
  const id = MIN_NAMESPACE_ID + (unsigned % SPAN);
  if (RESERVED_NAMESPACE_IDS.has(id)) {
    return MIN_NAMESPACE_ID + ((unsigned + 1) % SPAN);
  }
  return id;
}
