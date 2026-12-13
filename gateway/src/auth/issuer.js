// Discovery, JWKS and userinfo access for the configured issuer, with small caches.
// Adapted from oidc-tunnel (src/issuer.js).
import crypto from 'node:crypto';
import { AuthError } from './errors.js';

const JWKS_MAX_AGE_MS = 10 * 60_000;
const MAX_GROUP_CACHE_ENTRIES = 1000;

/**
 * @param {{ issuer: string, groupCacheSeconds?: number, jwksMinRefreshMs?: number,
 *   fetchImpl?: typeof fetch, now?: () => number }} options
 *   `jwksMinRefreshMs` rate-limits refreshes triggered by an unknown `kid` (default 30 s).
 */
export function createIssuerClient({
  issuer,
  groupCacheSeconds = 60,
  jwksMinRefreshMs = 30_000,
  fetchImpl = fetch,
  now = () => Date.now(),
}) {
  let meta = null;
  let keys = null;
  let keysAt = 0;
  let pendingKeys = null;
  const groupCache = new Map(); // sha256(token) -> { groups, sub, expires }

  /**
   * Drops every cached group lookup for one subject (used when a back-channel logout arrives).
   * Returns the number of entries removed.
   * @param {string} sub
   */
  function forgetSubject(sub) {
    let removed = 0;
    for (const [key, entry] of groupCache) {
      if (entry.sub === sub) {
        groupCache.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  /** Fetch a URL and parse JSON; any failure is an upstream outage, not a client error. */
  async function getJson(url, init) {
    let res;
    try {
      res = await fetchImpl(url, init);
    } catch {
      throw new AuthError('unavailable', 'issuer unreachable');
    }
    if (!res.ok) throw new AuthError('unavailable', `issuer responded ${res.status}`);
    try {
      return await res.json();
    } catch {
      throw new AuthError('unavailable', 'issuer returned invalid JSON');
    }
  }

  async function discovery() {
    if (!meta) {
      const doc = await getJson(`${issuer}/.well-known/openid-configuration`);
      if (doc.issuer !== issuer) throw new AuthError('unavailable', 'discovery issuer mismatch');
      if (typeof doc.jwks_uri !== 'string' || typeof doc.userinfo_endpoint !== 'string') {
        throw new AuthError('unavailable', 'discovery document incomplete');
      }
      meta = doc;
    }
    return meta;
  }

  async function fetchKeys() {
    const d = await discovery();
    const doc = await getJson(d.jwks_uri);
    if (!Array.isArray(doc.keys)) throw new AuthError('unavailable', 'jwks has no keys array');
    keys = doc.keys;
    keysAt = now();
    return keys;
  }

  /**
   * Cached JWKS keys. Refetched when older than 10 minutes. With `refresh`, refetched only if the
   * last fetch was at least `jwksMinRefreshMs` ago, so unknown kids cannot hammer the issuer.
   * Concurrent callers share one in-flight fetch.
   */
  async function getKeys({ refresh = false } = {}) {
    const stale = !keys || now() - keysAt > JWKS_MAX_AGE_MS;
    const refreshAllowed = refresh && now() - keysAt >= jwksMinRefreshMs;
    if (!stale && !refreshAllowed) return keys;
    if (!pendingKeys) {
      pendingKeys = fetchKeys().finally(() => { pendingKeys = null; });
    }
    try {
      return await pendingKeys;
    } catch (err) {
      if (keys && !stale) return keys; // a failed refresh must not hide keys we already trust
      throw err;
    }
  }

  /**
   * Group membership and subject from the userinfo endpoint, cached per token for
   * `groupCacheSeconds`. The userinfo `sub`, when present, must match the token's `sub`.
   * @returns {Promise<string[]>}
   */
  async function groupsFor(token, expectedSub) {
    const key = crypto.createHash('sha256').update(token).digest('hex');
    const hit = groupCache.get(key);
    if (hit && hit.expires > now()) return hit.groups;
    const d = await discovery();
    const info = await getJson(d.userinfo_endpoint, { headers: { authorization: `Bearer ${token}` } });
    if (info.sub !== undefined && info.sub !== expectedSub) throw new AuthError('invalid_token', 'userinfo subject mismatch');
    const groups = Array.isArray(info.groups) ? info.groups.map(String) : [];
    groupCache.set(key, { groups, sub: expectedSub, expires: now() + groupCacheSeconds * 1000 });
    if (groupCache.size > MAX_GROUP_CACHE_ENTRIES) groupCache.delete(groupCache.keys().next().value);
    return groups;
  }

  return { discovery, getKeys, groupsFor, forgetSubject };
}
