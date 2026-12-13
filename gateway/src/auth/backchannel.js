// OpenID Connect Back-Channel Logout 1.0 for the browser login: validates a logout token posted by
// the issuer and drops that subject's browser sessions and cached group lookups.
// See docs/mcp-gateway-plan.md section 6 and docs/gateway-tunnus.md.
import { AuthError } from './errors.js';
import { CLOCK_SKEW_SECONDS, decodeJwt, verifyRs256Signature } from './jwt.js';

export const BACKCHANNEL_EVENT = 'http://schemas.openid.net/event/backchannel-logout';

/**
 * Tunnus logout tokens carry no `exp`, so a token is accepted only when its `iat` is at most this
 * many seconds old. The `jti` is kept at least that long, which covers any replay window.
 */
export const LOGOUT_TOKEN_MAX_AGE_SECONDS = 300;

/** @typedef {{ sub: string, jti: string, expiresAt: number }} LogoutClaims  `expiresAt` is epoch seconds */

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const nonEmptyString = (v) => typeof v === 'string' && v.trim() !== '';

/**
 * Verifies a logout token: RS256 signature (shared with access tokens), `iss`, `aud`, `iat`, `events`,
 * `sub`, `jti`, and the absence of `nonce`. Throws AuthError('invalid_token', reason) on any failure,
 * and AuthError('unavailable') when the issuer's keys cannot be fetched.
 *
 * `sid`-only tokens are refused: the gateway keys its sessions by `sub`, and Tunnus sends `sub`.
 *
 * @param {string} token
 * @param {{ issuer: string, audience: string, getKeys: (opts?: { refresh?: boolean }) => Promise<any[]>, now?: number }} options
 *   `now` is epoch milliseconds.
 * @returns {Promise<LogoutClaims>}
 */
export async function verifyLogoutToken(token, { issuer, audience, getKeys, now = Date.now() }) {
  if (typeof token !== 'string' || token === '') throw new AuthError('invalid_token', 'missing logout_token');
  const { header, payload, signingInput, signature } = decodeJwt(token);
  await verifyRs256Signature({ header, signingInput, signature }, getKeys);

  const t = Math.floor(now / 1000);
  if (payload.iss !== issuer) throw new AuthError('invalid_token', 'wrong issuer');
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!aud.includes(audience)) throw new AuthError('invalid_token', 'wrong audience');

  if (typeof payload.iat !== 'number') throw new AuthError('invalid_token', 'missing iat');
  if (payload.iat > t + CLOCK_SKEW_SECONDS) throw new AuthError('invalid_token', 'issued in the future');
  if (payload.iat < t - LOGOUT_TOKEN_MAX_AGE_SECONDS) throw new AuthError('invalid_token', 'logout token too old');

  if (payload.exp !== undefined) {
    if (typeof payload.exp !== 'number') throw new AuthError('invalid_token', 'malformed exp');
    if (payload.exp + CLOCK_SKEW_SECONDS < t) throw new AuthError('invalid_token', 'expired');
  }

  if (!isObject(payload.events) || !isObject(payload.events[BACKCHANNEL_EVENT])) {
    throw new AuthError('invalid_token', 'missing backchannel-logout event');
  }
  if (Object.hasOwn(payload, 'nonce')) throw new AuthError('invalid_token', 'nonce must not be present');
  if (payload.sid !== undefined && !nonEmptyString(payload.sid)) throw new AuthError('invalid_token', 'malformed sid');
  if (!nonEmptyString(payload.sub)) throw new AuthError('invalid_token', 'sub is required');
  if (!nonEmptyString(payload.jti)) throw new AuthError('invalid_token', 'missing jti');

  const expiresAt = typeof payload.exp === 'number'
    ? payload.exp
    : payload.iat + LOGOUT_TOKEN_MAX_AGE_SECONDS + CLOCK_SKEW_SECONDS;
  return { sub: payload.sub, jti: payload.jti, expiresAt };
}

/**
 * Verifies a logout token and applies it: the `jti` is recorded once (a second use is refused), the
 * subject's browser sessions are revoked, its connected accounts are suspended (not deleted; a later
 * browser sign-in reactivates them), and its cached group lookups are dropped.
 *
 * @param {{
 *   token: unknown,
 *   issuer: string,
 *   audience: string,
 *   getKeys: (opts?: { refresh?: boolean }) => Promise<any[]>,
 *   now?: number,
 *   jtis: { remember(jti: string, expiresAt: number): Promise<boolean> },
 *   revokeSessions: (sub: string) => Promise<number>,
 *   forgetSubject: (sub: string) => number,
 *   suspendAccounts?: (sub: string) => Promise<number>,
 * }} deps
 * @returns {Promise<{ sub: string, revoked: number, suspended: number }>}
 */
export async function processLogoutToken({ token, jtis, revokeSessions, forgetSubject, suspendAccounts, ...verifyOptions }) {
  const claims = await verifyLogoutToken(/** @type {string} */ (token), verifyOptions);
  const fresh = await jtis.remember(claims.jti, claims.expiresAt);
  if (!fresh) throw new AuthError('invalid_token', 'logout token already used');
  const revoked = await revokeSessions(claims.sub);
  const suspended = suspendAccounts ? await suspendAccounts(claims.sub) : 0;
  forgetSubject(claims.sub);
  return { sub: claims.sub, revoked, suspended };
}

/** An in-memory `jti` store with the same shape as the database one. For tests and single-use checks. */
export function createMemoryJtiStore() {
  /** @type {Map<string, number>} */
  const seen = new Map();
  return {
    /** Returns false when the jti was already recorded and not yet expired. */
    async remember(jti, expiresAt) {
      const nowSec = Math.floor(Date.now() / 1000);
      for (const [key, exp] of seen) if (exp < nowSec) seen.delete(key);
      if (seen.has(jti)) return false;
      seen.set(jti, expiresAt);
      return true;
    },
  };
}
