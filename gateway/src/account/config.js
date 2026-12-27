// Settings for the browser login and account pages. Enabled only when every required setting is
// present (DATABASE_URL included). A partial set leaves it off and logs the missing names, never values.
// No browser setting at all is the normal case and logs nothing.
import { trustedUrl } from '../auth/index.js';

/**
 * GATEWAY_ACCOUNT_PATH: an optional prefix, under BASE_PATH, for every browser-facing route (login, callback,
 * logout, back-channel logout, account pages, connect links). Empty (the default) keeps them at BASE_PATH.
 * Format: empty, or one or more "/segment" parts with [a-z0-9-] segments and no trailing slash.
 * @param {string | undefined} value
 * @returns {string} the normalised path, "" when unset
 */
export function normalizeAccountPath(value) {
  const trimmed = String(value ?? '').trim();
  if (trimmed === '') return '';
  if (!/^(\/[a-z0-9-]+)+$/.test(trimmed)) {
    throw new Error('GATEWAY_ACCOUNT_PATH must start with "/", use only [a-z0-9-] segments and have no trailing slash (for example "/gateway")');
  }
  return trimmed;
}

/** Settings besides DATABASE_URL that switch the browser login on. Names only; never values. */
export const BROWSER_LOGIN_VARS = ['SESSION_SECRET', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET', 'OIDC_REDIRECT_URI'];

/**
 * @typedef {object} BrowserLoginConfig
 * @property {string} issuer  Tunnus issuer, no trailing slash
 * @property {string} clientId  The browser client (confidential, code flow with PKCE)
 * @property {string} clientSecret
 * @property {string} redirectUri  Public URL of /auth/callback
 * @property {string} sessionSecret
 * @property {string} basePath
 * @property {boolean} secure  Cookies get the Secure attribute when the redirect URI is https
 */

/**
 * @param {NodeJS.ProcessEnv} env
 * @param {{ basePath: string, hasDatabase: boolean, logger: { warn: Function } }} options
 * @returns {BrowserLoginConfig | null}
 */
export function browserLoginConfig(env, { basePath, hasDatabase, logger }) {
  const all = ['DATABASE_URL', ...BROWSER_LOGIN_VARS];
  const isSet = (name) => name === 'DATABASE_URL' ? hasDatabase : Boolean(env[name]?.trim());
  const missing = all.filter((name) => !isSet(name));
  // Nothing browser-related configured (a database alone is a normal deployment): off, silently.
  if (BROWSER_LOGIN_VARS.every((name) => !isSet(name))) return null;
  if (missing.length > 0) {
    logger.warn({ missing }, 'browser login is off: these settings are missing');
    return null;
  }

  const sessionSecret = /** @type {string} */ (env.SESSION_SECRET);
  if (sessionSecret.length < 32) throw new Error('SESSION_SECRET must be at least 32 characters');
  if (!env.OIDC_ISSUER?.trim()) throw new Error('the browser login requires OIDC_ISSUER');
  const issuerUrl = trustedUrl(env.OIDC_ISSUER, 'OIDC_ISSUER', env);
  if (issuerUrl.search || issuerUrl.hash) throw new Error('OIDC_ISSUER must not have a query or fragment');

  const redirect = trustedUrl(env.OIDC_REDIRECT_URI, 'OIDC_REDIRECT_URI', env);
  if (redirect.search || redirect.hash) throw new Error('OIDC_REDIRECT_URI must not have a query or fragment');
  const expectedPath = `${basePath}/auth/callback`;
  if (redirect.pathname !== expectedPath) throw new Error(`OIDC_REDIRECT_URI path must be ${expectedPath}`);

  return {
    issuer: issuerUrl.href.replace(/\/+$/, ''),
    clientId: /** @type {string} */ (env.OIDC_CLIENT_ID),
    clientSecret: /** @type {string} */ (env.OIDC_CLIENT_SECRET),
    redirectUri: redirect.href,
    sessionSecret,
    basePath,
    secure: redirect.protocol === 'https:',
  };
}
