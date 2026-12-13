/**
 * Per-server credential providers for downstream requests.
 *
 * A provider exposes `headers()`, which resolves to the headers to add to each outgoing request
 * to one downstream server, and `invalidate()`, which drops any cached token (called on HTTP 401).
 * Secrets are read from environment variables by name at use time and are never logged.
 */

/** Refresh a service token this many milliseconds before the server says it expires. */
export const TOKEN_REFRESH_SKEW_MS = 60_000;
/** Lifetime assumed when the token response carries no usable `expires_in`. */
export const DEFAULT_TOKEN_LIFETIME_S = 300;

export class DownstreamAuthError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DownstreamAuthError';
  }
}

/** RFC 6749 section 2.3.1: form-encode a client id or secret before Basic auth. */
export function formEncode(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function requireEnv(env, name) {
  const value = env[name];
  if (!value) throw new DownstreamAuthError(`environment variable ${name} is not set`);
  return value;
}

/**
 * @param {import('../config.js').ServerAuth} auth
 * @param {{ env?: NodeJS.ProcessEnv, fetch?: typeof fetch, now?: () => number, timeoutMs?: number }} [options]
 */
export function createAuthProvider(auth, options = {}) {
  const { env = process.env, fetch: fetchImpl = globalThis.fetch, now = () => Date.now(), timeoutMs = 30_000 } = options;
  switch (auth.mode) {
    case 'none':
      return { async headers() { return {}; }, invalidate() {} };
    case 'user':
      // Discovery is anonymous. A call carries the signed-in user's token (manager.callAsUser), never these headers.
      return { async headers() { return {}; }, invalidate() {} };
    case 'header':
      return {
        async headers() {
          return { [auth.name]: requireEnv(env, auth.valueEnv) };
        },
        invalidate() {},
      };
    case 'client_credentials':
      return createClientCredentialsProvider(auth, { env, fetch: fetchImpl, now, timeoutMs });
    default:
      throw new DownstreamAuthError('unsupported auth mode');
  }
}

/**
 * OAuth 2.0 client_credentials with client_secret_basic. The token endpoint comes from `tokenUrl`,
 * or from OIDC discovery of `issuer`. Concurrent callers share one in-flight fetch, and a token is
 * reused until 60 s before its expiry.
 */
function createClientCredentialsProvider(auth, { env, fetch: fetchImpl, now, timeoutMs }) {
  let cached = null; // { token, expiresAt }
  let inflight = null; // Promise<string>
  let tokenEndpoint = auth.tokenUrl; // null until discovered when only `issuer` is configured
  let discovery = null; // Promise<string> while OIDC discovery runs

  function assertEndpointSafe(endpoint, where) {
    const url = new URL(endpoint);
    if (url.protocol === 'https:') return url.href;
    const issuerIsHttp = auth.issuer && new URL(auth.issuer).protocol === 'http:';
    if (url.protocol === 'http:' && issuerIsHttp) return url.href;
    throw new DownstreamAuthError(`${where} must use https`);
  }

  async function resolveTokenEndpoint() {
    if (tokenEndpoint) return tokenEndpoint;
    if (!discovery) {
      discovery = (async () => {
        const url = `${auth.issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`;
        const res = await fetchImpl(url, {
          headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) throw new DownstreamAuthError(`OIDC discovery failed with HTTP ${res.status}`);
        const doc = await res.json();
        if (typeof doc?.token_endpoint !== 'string') throw new DownstreamAuthError('OIDC discovery has no token_endpoint');
        tokenEndpoint = assertEndpointSafe(doc.token_endpoint, 'token_endpoint');
        return tokenEndpoint;
      })();
      // A failed discovery is retried on the next token request.
      discovery.catch(() => { discovery = null; });
    }
    return discovery;
  }

  async function fetchToken() {
    const endpoint = await resolveTokenEndpoint();
    const secret = requireEnv(env, auth.clientSecretEnv);
    const body = new URLSearchParams({ grant_type: 'client_credentials' });
    if (auth.resource) body.set('resource', auth.resource);
    if (auth.scope) body.set('scope', auth.scope);
    const basic = Buffer.from(`${formEncode(auth.clientId)}:${formEncode(secret)}`).toString('base64');

    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        authorization: `Basic ${basic}`,
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: body.toString(),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok) {
      const code = typeof json?.error === 'string' ? ` (${json.error.slice(0, 64)})` : '';
      throw new DownstreamAuthError(`token request failed with HTTP ${res.status}${code}`);
    }
    if (typeof json?.access_token !== 'string' || json.access_token === '') {
      throw new DownstreamAuthError('token response has no access_token');
    }
    const lifetimeS = typeof json.expires_in === 'number' && json.expires_in > 0 ? json.expires_in : DEFAULT_TOKEN_LIFETIME_S;
    return { token: json.access_token, expiresAt: now() + lifetimeS * 1000 - TOKEN_REFRESH_SKEW_MS };
  }

  async function token() {
    if (cached && now() < cached.expiresAt) return cached.token;
    if (!inflight) {
      inflight = fetchToken()
        .then((entry) => {
          cached = entry;
          return entry.token;
        })
        .finally(() => {
          inflight = null;
        });
    }
    return inflight;
  }

  return {
    async headers() {
      return { authorization: `Bearer ${await token()}` };
    },
    invalidate() {
      cached = null;
    },
  };
}
