// RS256 access-token verification against the issuer's JWKS. Only node:crypto is used.
// Adapted from oidc-tunnel (src/jwt.js); stricter: RS256 is the only accepted algorithm,
// and the clock skew is 60 seconds.
import { createPublicKey, createVerify } from 'node:crypto';
import { AuthError } from './errors.js';

export const CLOCK_SKEW_SECONDS = 60;

const b64urlToBuf = (s) => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');

function parseJsonPart(part) {
  try {
    const value = JSON.parse(b64urlToBuf(part).toString('utf8'));
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object');
    return value;
  } catch {
    throw new AuthError('invalid_token', 'malformed token');
  }
}

/**
 * Split a compact JWS into its parts without verifying anything.
 * @param {string} token
 */
export function decodeJwt(token) {
  const parts = String(token).split('.');
  if (parts.length !== 3 || parts.some((p) => p === '')) throw new AuthError('invalid_token', 'malformed token');
  return {
    header: parseJsonPart(parts[0]),
    payload: parseJsonPart(parts[1]),
    signingInput: `${parts[0]}.${parts[1]}`,
    signature: b64urlToBuf(parts[2]),
  };
}

/**
 * Checks the algorithm and the RS256 signature of a decoded JWS against the issuer's JWKS.
 * `getKeys({ refresh })` resolves to the JWKS `keys` array; it is asked for a refresh once when
 * the token's `kid` is not in the cached set (key rotation). Shared by access tokens and
 * back-channel logout tokens (src/auth/backchannel.js).
 *
 * @param {{ header: Record<string, any>, signingInput: string, signature: Buffer }} jws
 * @param {(opts?: { refresh?: boolean }) => Promise<any[]>} getKeys
 * @returns {Promise<void>} resolves when the signature is valid; throws AuthError otherwise
 */
export async function verifyRs256Signature({ header, signingInput, signature }, getKeys) {
  if (header.alg !== 'RS256') throw new AuthError('invalid_token', 'unsupported alg');

  const findKey = (keys) => keys.find((k) => k && k.kid === header.kid && k.kty === 'RSA'
    && (!k.use || k.use === 'sig') && (!k.alg || k.alg === 'RS256'));
  let jwk = findKey(await getKeys());
  if (!jwk) jwk = findKey(await getKeys({ refresh: true }));
  if (!jwk) throw new AuthError('invalid_token', 'unknown signing key');

  let key;
  try {
    key = createPublicKey({ key: jwk, format: 'jwk' });
  } catch {
    throw new AuthError('invalid_token', 'unusable signing key');
  }
  const ok = createVerify('RSA-SHA256').update(signingInput).end().verify(key, signature);
  if (!ok) throw new AuthError('invalid_token', 'bad signature');
}

/**
 * Verify signature, algorithm, issuer, audience and time window. Returns the payload.
 * `getKeys({ refresh })` resolves to the JWKS `keys` array; see verifyRs256Signature.
 *
 * @param {string} token
 * @param {{ issuer: string, audience: string, getKeys: (opts?: { refresh?: boolean }) => Promise<any[]>,
 *   now?: number }} options  `now` is epoch milliseconds
 * @returns {Promise<Record<string, any>>}
 */
export async function verifyAccessToken(token, { issuer, audience, getKeys, now = Date.now() }) {
  const { header, payload, signingInput, signature } = decodeJwt(token);
  await verifyRs256Signature({ header, signingInput, signature }, getKeys);

  if (payload.iss !== issuer) throw new AuthError('invalid_token', 'wrong issuer');
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!aud.includes(audience)) throw new AuthError('invalid_token', 'wrong audience');

  const t = Math.floor(now / 1000);
  if (typeof payload.exp !== 'number' || payload.exp + CLOCK_SKEW_SECONDS < t) {
    throw new AuthError('invalid_token', 'expired');
  }
  if (payload.nbf !== undefined && (typeof payload.nbf !== 'number' || payload.nbf - CLOCK_SKEW_SECONDS > t)) {
    throw new AuthError('invalid_token', 'not yet valid');
  }
  if (typeof payload.sub !== 'string' || payload.sub === '') throw new AuthError('invalid_token', 'missing sub');
  return payload;
}
