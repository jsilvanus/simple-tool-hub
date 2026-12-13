// Authorization code flow with PKCE for the gateway's own browser login (a confidential Tunnus client),
// built on openid-client. Adapted from the Tool Hub portal (src/auth/oidc.js). Discovery is lazy, so
// the gateway starts even when Tunnus is briefly unreachable.
import * as client from 'openid-client';

/**
 * @typedef {{ state: string, nonce: string, codeVerifier: string }} FlowChecks
 * @typedef {{
 *   authorizationUrl(checks: FlowChecks): Promise<string>,
 *   callback(currentUrl: URL, checks: FlowChecks): Promise<Record<string, any>>,
 * }} BrowserOidc
 */

/**
 * @param {{ issuer: string, clientId: string, clientSecret: string, redirectUri: string, scope?: string }} options
 * @returns {BrowserOidc}
 */
export function createBrowserOidc({ issuer, clientId, clientSecret, redirectUri, scope = 'openid email' }) {
  /** @type {Promise<client.Configuration> | undefined} */
  let configPromise;
  const getConfig = () => {
    configPromise ??= client
      .discovery(new URL(issuer), clientId, clientSecret, client.ClientSecretPost(clientSecret), {
        execute: issuer.startsWith('http://') ? [client.allowInsecureRequests] : [],
      })
      .catch((err) => {
        configPromise = undefined; // retry on the next request
        throw err;
      });
    return configPromise;
  };
  return {
    async authorizationUrl({ state, nonce, codeVerifier }) {
      const cfg = await getConfig();
      const url = client.buildAuthorizationUrl(cfg, {
        redirect_uri: redirectUri,
        scope,
        state,
        nonce,
        code_challenge: await client.calculatePKCECodeChallenge(codeVerifier),
        code_challenge_method: 'S256',
      });
      return url.href;
    },
    async callback(currentUrl, { state, nonce, codeVerifier }) {
      const cfg = await getConfig();
      const tokens = await client.authorizationCodeGrant(cfg, currentUrl, {
        pkceCodeVerifier: codeVerifier,
        expectedState: state,
        expectedNonce: nonce,
        idTokenExpected: true,
      });
      return /** @type {Record<string, any>} */ (tokens.claims());
    },
  };
}

export const randomState = client.randomState;
export const randomNonce = client.randomNonce;
export const randomCodeVerifier = client.randomPKCECodeVerifier;
