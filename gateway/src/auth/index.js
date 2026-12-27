// Gateway authentication: the gateway is an OAuth protected resource (RFC 9728) whose
// authorization server is the Tunnus issuer. See docs/mcp-gateway-plan.md section 5.
import { isPrivateHost } from '../config.js';
import { AuthError } from './errors.js';
import { verifyAccessToken } from './jwt.js';
import { createIssuerClient } from './issuer.js';

export { AuthError } from './errors.js';

const MCP_PATH = '/mcp';
const METADATA_PATH = '/.well-known/oauth-protected-resource/mcp';
/**
 * Scopes advertised to clients. `groups` must be requested so the access token carries a groups
 * claim (or the userinfo fallback can return groups); without it GATEWAY_GROUPS users get 403.
 */
const ADVERTISED_SCOPES = ['openid', 'groups', 'mcp'];

/**
 * Request context for MCP handlers. The MCP SDK forwards the `authInfo` given to the handler
 * (here `req.auth`, set by the auth middleware in app.js, forwarded by `toNodeHandler`) to every
 * tool callback as `ctx.http.authInfo`. `authInfo.extra` holds the user below.
 *
 * @typedef {{ sub: string, email: string | null, groups: string[] }} GatewayUser
 */

/**
 * The gateway user for an MCP tool callback's context, or null when the request was not
 * authenticated (AUTH_MODE=none).
 * @param {any} extra  The handler context: `ctx` in `server.registerTool(name, config, (args, ctx) => ...)`.
 * @returns {GatewayUser | null}
 */
export function getUser(extra) {
  const info = extra?.http?.authInfo ?? extra?.authInfo;
  return info?.extra ?? null;
}

/** Split the comma-separated GATEWAY_GROUPS value. Empty or unset means no group restriction. */
export function parseGroupList(value) {
  return String(value ?? '').split(',').map((g) => g.trim()).filter(Boolean);
}

/** Validates an absolute URL the gateway trusts. https always; http only for private hosts with the insecure flag. */
export function trustedUrl(raw, name, env) {
  let url;
  try {
    url = new URL(String(raw).trim());
  } catch {
    throw new Error(`${name} is not a valid URL`);
  }
  if (url.username || url.password) throw new Error(`${name} must not contain credentials`);
  if (url.protocol === 'https:') return url;
  if (url.protocol === 'http:' && env.GATEWAY_ALLOW_INSECURE_DOWNSTREAM === 'true' && isPrivateHost(url.hostname)) return url;
  throw new Error(`${name} must use https (http is allowed only for private or loopback hosts when GATEWAY_ALLOW_INSECURE_DOWNSTREAM=true)`);
}

/**
 * Build the OAuth gate for AUTH_MODE=oauth. Validates OIDC_ISSUER and GATEWAY_RESOURCE_URL and
 * throws on misconfiguration, so the process fails at startup.
 *
 * `options` are test seams: `now` (epoch ms), `jwksMinRefreshMs`, `groupCacheSeconds`, `fetchImpl`.
 *
 * @param {{ env: NodeJS.ProcessEnv, basePath: string, logger: import('pino').Logger,
 *   options?: { now?: () => number, jwksMinRefreshMs?: number, groupCacheSeconds?: number, fetchImpl?: typeof fetch } }} deps
 * @returns {{ requireAuth: import('express').RequestHandler, metadataRoutePath: string,
 *   metadataHandler: import('express').RequestHandler, forgetSubject: (sub: string) => number }}
 */
export function createOAuthGate({ env, basePath, logger, options = {} }) {
  if (!env.OIDC_ISSUER || !env.OIDC_ISSUER.trim()) throw new Error('AUTH_MODE=oauth requires OIDC_ISSUER');
  if (!env.GATEWAY_RESOURCE_URL || !env.GATEWAY_RESOURCE_URL.trim()) {
    throw new Error('AUTH_MODE=oauth requires GATEWAY_RESOURCE_URL (the public URL of the /mcp endpoint)');
  }
  const issuerUrl = trustedUrl(env.OIDC_ISSUER, 'OIDC_ISSUER', env);
  if (issuerUrl.search || issuerUrl.hash) throw new Error('OIDC_ISSUER must not have a query or fragment');
  // The issuer identifier is compared exactly with the token's iss, so no trailing slash.
  const issuer = issuerUrl.href.replace(/\/+$/, '');

  const resourceUrl = trustedUrl(env.GATEWAY_RESOURCE_URL, 'GATEWAY_RESOURCE_URL', env);
  if (resourceUrl.search || resourceUrl.hash) throw new Error('GATEWAY_RESOURCE_URL must not have a query or fragment');
  if (resourceUrl.pathname !== `${basePath}${MCP_PATH}`) {
    throw new Error(`GATEWAY_RESOURCE_URL path must be ${basePath}${MCP_PATH} (the /mcp endpoint under BASE_PATH)`);
  }
  const resource = resourceUrl.href;
  // The metadata document is served under BASE_PATH, so it is advertised at the same public path.
  const resourceMetadataUrl = new URL(`${basePath}${METADATA_PATH}`, resourceUrl.origin).href;
  const allowedGroups = parseGroupList(env.GATEWAY_GROUPS);

  const now = options.now ?? (() => Date.now());
  const issuerClient = createIssuerClient({
    issuer,
    groupCacheSeconds: options.groupCacheSeconds,
    jwksMinRefreshMs: options.jwksMinRefreshMs,
    fetchImpl: options.fetchImpl,
    now,
  });

  /**
   * Verify the bearer token and resolve the user. Throws AuthError.
   * @param {string | undefined} authorization  The Authorization header value.
   * @returns {Promise<{ user: GatewayUser, authInfo: import('@modelcontextprotocol/server').AuthInfo }>}
   */
  async function authenticate(authorization) {
    if (!authorization) throw new AuthError('unauthenticated', 'no bearer token');
    const match = /^Bearer ([^\s]+)$/i.exec(authorization.trim());
    if (!match) throw new AuthError('invalid_token', 'not a bearer token');
    const token = match[1];

    const payload = await verifyAccessToken(token, {
      issuer,
      audience: resource,
      getKeys: issuerClient.getKeys,
      now: now(),
    });
    const sub = payload.sub;
    const groups = Array.isArray(payload.groups)
      ? payload.groups.map(String)
      : await issuerClient.groupsFor(token, sub);
    if (allowedGroups.length > 0 && !groups.some((g) => allowedGroups.includes(g))) {
      throw new AuthError('forbidden', 'user is in no allowed group');
    }
    const user = { sub, email: typeof payload.email === 'string' ? payload.email : null, groups };
    const authInfo = {
      token,
      clientId: String(payload.azp ?? payload.client_id ?? ''),
      scopes: typeof payload.scope === 'string' ? payload.scope.split(' ').filter(Boolean) : [],
      expiresAt: payload.exp,
      resource: new URL(resource),
      extra: user,
    };
    return { user, authInfo };
  }

  function challenge(error) {
    const params = [];
    if (error) params.push(`error="${error}"`);
    params.push(`resource_metadata="${resourceMetadataUrl}"`);
    params.push(`scope="${ADVERTISED_SCOPES.join(' ')}"`);
    return `Bearer ${params.join(', ')}`;
  }

  /** Express middleware for /mcp: sets req.auth on success, otherwise answers 401, 403 or 503. */
  async function requireAuth(req, res, next) {
    try {
      req.auth = (await authenticate(req.headers.authorization)).authInfo;
      next();
    } catch (err) {
      const failure = err instanceof AuthError ? err : new AuthError('unavailable', 'authentication unavailable');
      if (failure.code === 'unavailable') {
        logger.warn({ reason: failure.message }, 'auth upstream failure');
        res.status(503).type('text').send('Service unavailable');
      } else if (failure.code === 'forbidden') {
        logger.info({ reason: failure.code }, 'auth denied');
        res.status(403).type('text').send('Forbidden');
      } else {
        logger.info({ reason: failure.message }, 'auth rejected');
        res.set('WWW-Authenticate', challenge(failure.code === 'invalid_token' ? 'invalid_token' : null));
        res.status(401).type('text').send('Unauthorized');
      }
    }
  }

  /**
   * RFC 9728 protected resource metadata. Only `resource` and `authorization_servers` are
   * required; `bearer_methods_supported` states that the token is sent in the header only.
   */
  function metadataHandler(_req, res) {
    res.set('Cache-Control', 'public, max-age=300');
    res.json({
      resource,
      authorization_servers: [issuer],
      bearer_methods_supported: ['header'],
      scopes_supported: ADVERTISED_SCOPES,
    });
  }

  // routePath is relative to BASE_PATH; the caller mounts it on the BASE_PATH router.
  return {
    requireAuth,
    metadataRoutePath: METADATA_PATH,
    metadataHandler,
    /** Drops cached group lookups for a subject (back-channel logout). Returns the count removed. */
    forgetSubject: (sub) => issuerClient.forgetSubject(sub),
  };
}
