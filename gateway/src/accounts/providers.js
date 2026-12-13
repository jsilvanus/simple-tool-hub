// Provider protocol calls for connected accounts, through openid-client. Each configured provider
// resolves once to an openid-client Configuration: by discovery when it has an issuer, otherwise from
// its explicit endpoints. Discovery is lazy and retried after a failure, so the gateway starts even
// when a provider is down. Client secrets are read from the environment at use time, never stored.
// See docs/mcp-gateway-plan.md section 7.
import * as client from 'openid-client';

/** Placeholder identifier for explicit providers without an `issuer`. It never appears in a response. */
export function explicitIssuerId(providerId) {
  return `urn:toolhub-gateway:provider:${providerId}`;
}

/**
 * @typedef {{
 *   accessToken: string,
 *   refreshToken: string | null,
 *   expiresIn: number | null,
 *   tokenType: string,
 *   scope: string | null,
 *   claims: Record<string, any> | null,
 * }} TokenSet
 */

/**
 * @param {{
 *   providers: import('../config.js').ProviderConfig[],
 *   env: NodeJS.ProcessEnv,
 * }} options
 */
export function createProviderClient({ providers, env }) {
  const byId = new Map(providers.map((p) => [p.id, p]));
  /** @type {Map<string, Promise<client.Configuration>>} */
  const configs = new Map();

  /** @param {import('../config.js').ProviderConfig} def */
  function secretOf(def) {
    const value = env[def.clientSecretEnv];
    if (!value) throw new Error(`environment variable ${def.clientSecretEnv} is not set`);
    return value;
  }

  /** @param {import('../config.js').ProviderConfig} def */
  function insecureUrls(def) {
    return [def.issuer, def.authorizationEndpoint, def.tokenEndpoint, def.revocationEndpoint, def.userinfoEndpoint]
      .some((u) => u && new URL(u).protocol === 'http:');
  }

  /** @param {import('../config.js').ProviderConfig} def */
  async function build(def) {
    const secret = secretOf(def);
    const auth = client.ClientSecretPost(secret);
    if (def.issuer && !def.authorizationEndpoint) {
      return client.discovery(new URL(def.issuer), def.clientId, secret, auth, {
        execute: insecureUrls(def) ? [client.allowInsecureRequests] : [],
      });
    }
    const metadata = {
      issuer: def.issuer ?? explicitIssuerId(def.id),
      authorization_endpoint: /** @type {string} */ (def.authorizationEndpoint),
      token_endpoint: /** @type {string} */ (def.tokenEndpoint),
      ...(def.revocationEndpoint ? { revocation_endpoint: def.revocationEndpoint } : {}),
      ...(def.userinfoEndpoint ? { userinfo_endpoint: def.userinfoEndpoint } : {}),
      code_challenge_methods_supported: ['S256'],
    };
    const config = new client.Configuration(metadata, def.clientId, secret, auth);
    if (insecureUrls(def)) client.allowInsecureRequests(config);
    return config;
  }

  /**
   * The provider's Configuration, built once. A failed build is forgotten so the next call retries.
   * @param {import('../config.js').ProviderConfig} def
   */
  function configFor(def) {
    let promise = configs.get(def.id);
    if (!promise) {
      promise = build(def).catch((err) => {
        configs.delete(def.id);
        throw err;
      });
      configs.set(def.id, promise);
    }
    return promise;
  }

  /** @param {URLSearchParams} params @param {string[]} resources */
  function addResources(params, resources) {
    for (const resource of resources) params.append('resource', resource);
    return params;
  }

  return {
    /** @param {string} id */
    get(id) {
      return byId.get(id) ?? null;
    },
    /**
     * The authorization URL for one connection attempt (PKCE S256 when a verifier is given, nonce when
     * the nonce is given, RFC 8707 resource parameters).
     * @param {import('../config.js').ProviderConfig} def
     * @param {{ redirectUri: string, state: string, nonce: string | null, codeVerifier: string | null }} flow
     * @returns {Promise<string>}
     */
    async authorizationUrl(def, { redirectUri, state, nonce, codeVerifier }) {
      const config = await configFor(def);
      const params = new URLSearchParams({ redirect_uri: redirectUri, state });
      if (def.scopes.length > 0) params.set('scope', def.scopes.join(' '));
      if (nonce) params.set('nonce', nonce);
      if (codeVerifier) {
        params.set('code_challenge', await client.calculatePKCECodeChallenge(codeVerifier));
        params.set('code_challenge_method', 'S256');
      }
      addResources(params, def.resource);
      return client.buildAuthorizationUrl(config, params).href;
    },
    /**
     * Completes the authorization code grant. `currentUrl` is the callback as received; openid-client
     * checks `state`, `iss` (RFC 9207 when present or required) and the ID token when there is one.
     * The token request's redirect_uri is the callback URL without its query, so `currentUrl` must be the
     * registered callback with the query the provider sent.
     * @param {import('../config.js').ProviderConfig} def
     * @param {{ currentUrl: URL, state: string, nonce: string | null, codeVerifier: string | null }} flow
     * @returns {Promise<TokenSet>}
     */
    async exchangeCode(def, { currentUrl, state, nonce, codeVerifier }) {
      const config = await configFor(def);
      /** @type {Record<string, any>} */
      const checks = { expectedState: state };
      if (codeVerifier) checks.pkceCodeVerifier = codeVerifier;
      if (nonce) {
        checks.expectedNonce = nonce;
        checks.idTokenExpected = true;
      }
      const tokens = await client.authorizationCodeGrant(config, currentUrl, checks, addResources(new URLSearchParams(), def.resource));
      return tokenSet(tokens);
    },
    /**
     * Refresh grant. A rejected refresh token surfaces as an error whose `error` is `invalid_grant`.
     * @param {import('../config.js').ProviderConfig} def
     * @param {string} refreshToken
     * @returns {Promise<TokenSet>}
     */
    async refresh(def, refreshToken) {
      const config = await configFor(def);
      const tokens = await client.refreshTokenGrant(config, refreshToken, addResources(new URLSearchParams(), def.resource));
      return tokenSet(tokens);
    },
    /**
     * The authorization endpoint's URL, from the discovered metadata for an issuer provider.
     * @param {import('../config.js').ProviderConfig} def
     * @returns {Promise<string>}
     */
    async authorizationEndpointOf(def) {
      const config = await configFor(def);
      return String(config.serverMetadata().authorization_endpoint);
    },
    /**
     * RFC 7009 revocation. Returns false when the provider has no revocation endpoint.
     * @param {import('../config.js').ProviderConfig} def
     * @param {string} token
     * @param {'refresh_token' | 'access_token'} hint
     * @returns {Promise<boolean>}
     */
    async revoke(def, token, hint) {
      const config = await configFor(def);
      if (!config.serverMetadata().revocation_endpoint) return false;
      await client.tokenRevocation(config, token, { token_type_hint: hint });
      return true;
    },
    /**
     * The userinfo claims for an access token. With `expectedSubject`, openid-client checks that the
     * response names the same subject. Returns null when the provider has no userinfo endpoint.
     * @param {import('../config.js').ProviderConfig} def
     * @param {string} accessToken
     * @param {string | null} expectedSubject
     * @returns {Promise<Record<string, any> | null>}
     */
    async userinfo(def, accessToken, expectedSubject) {
      const config = await configFor(def);
      if (!config.serverMetadata().userinfo_endpoint) return null;
      const response = await client.fetchUserInfo(config, accessToken, expectedSubject ?? client.skipSubjectCheck);
      return /** @type {Record<string, any>} */ (response);
    },
  };
}

/** @param {any} tokens */
function tokenSet(tokens) {
  const claims = typeof tokens.claims === 'function' ? tokens.claims() : undefined;
  return {
    accessToken: tokens.access_token,
    refreshToken: typeof tokens.refresh_token === 'string' ? tokens.refresh_token : null,
    expiresIn: typeof tokens.expires_in === 'number' ? tokens.expires_in : null,
    tokenType: typeof tokens.token_type === 'string' ? tokens.token_type : 'Bearer',
    scope: typeof tokens.scope === 'string' ? tokens.scope : null,
    claims: claims ?? null,
  };
}

export const randomState = client.randomState;
export const randomNonce = client.randomNonce;
export const randomCodeVerifier = client.randomPKCECodeVerifier;
