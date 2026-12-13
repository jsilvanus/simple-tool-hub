// Signed cookies for the browser login. Copied from the Tool Hub portal (src/auth/session.js) and
// adapted: JSDoc types, and a random-value helper. HMAC-SHA256 over the base64url JSON body; the body
// carries `exp` in epoch seconds, checked on verify.
import crypto from 'node:crypto';

const b64 = (buf) => Buffer.from(buf).toString('base64url');

/**
 * Sign a JSON-serialisable payload with an expiry.
 * @param {Record<string, unknown>} payload
 * @param {string} secret
 * @param {number} ttlSeconds
 * @returns {string}
 */
export function sign(payload, secret, ttlSeconds) {
  const body = b64(JSON.stringify({ ...payload, exp: Math.floor(Date.now() / 1000) + ttlSeconds }));
  const mac = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${mac}`;
}

/**
 * Verify a signed token. Returns the payload, or null for a bad signature, a malformed token or an
 * expired one.
 * @param {unknown} token
 * @param {string} secret
 * @returns {Record<string, any> | null}
 */
export function verify(token, secret) {
  if (typeof token !== 'string') return null;
  const [body, mac] = token.split('.');
  if (!body || !mac) return null;
  const expected = crypto.createHmac('sha256', secret).update(body).digest();
  let given;
  try {
    given = Buffer.from(mac, 'base64url');
  } catch {
    return null;
  }
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString());
    if (typeof payload.exp !== 'number' || payload.exp < Date.now() / 1000) return null;
    return payload;
  } catch {
    return null;
  }
}

/**
 * HMAC-derived token for CSRF checks, bound to a value (the session id). Not stored anywhere.
 * @param {string} secret
 * @param {string} purpose
 * @param {string} value
 * @returns {string} hex digest
 */
export function derive(secret, purpose, value) {
  return crypto.createHmac('sha256', secret).update(`${purpose}|${value}`).digest('hex');
}

/** Constant-time comparison of a derived value with a submitted one. */
export function matchesDerived(secret, purpose, value, given) {
  if (typeof given !== 'string') return false;
  const expected = Buffer.from(derive(secret, purpose, value));
  const sent = Buffer.from(given);
  return sent.length === expected.length && crypto.timingSafeEqual(sent, expected);
}

/**
 * @param {string} [header]
 * @returns {Record<string, string>}
 */
export function parseCookies(header = '') {
  /** @type {Record<string, string>} */
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) {
      try {
        out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
      } catch {
        // A malformed cookie is ignored; it cannot be a valid signed value anyway.
      }
    }
  }
  return out;
}

/**
 * Serialise a Set-Cookie value. HttpOnly and SameSite=Lax always. maxAge null = session cookie; 0 deletes.
 * @param {string} name
 * @param {string} value
 * @param {{ path: string, secure: boolean, maxAge?: number | null }} options
 */
export function cookie(name, value, { path, secure, maxAge }) {
  let s = `${name}=${encodeURIComponent(value)}; Path=${path || '/'}; HttpOnly; SameSite=Lax`;
  if (secure) s += '; Secure';
  if (maxAge !== undefined && maxAge !== null) s += `; Max-Age=${maxAge}`;
  return s;
}
