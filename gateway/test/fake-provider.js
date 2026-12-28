// A downstream OAuth provider for the connected-account tests: discovery (OIDC and RFC 8414), JWKS,
// authorize, token (authorization_code and refresh_token), revocation (RFC 7009) and userinfo. It checks
// client secrets and PKCE, records what it was asked, and can be told to fail a refresh. Not a model of a
// real provider beyond what the gateway relies on.
import crypto from 'node:crypto';
import http from 'node:http';
import { makeRsaKey, signJwt } from './fake-issuer.js';

const nowSec = () => Math.floor(Date.now() / 1000);

/**
 * @param {{ clientId: string, clientSecret: string }} options
 */
export async function startFakeProvider({ clientId, clientSecret }) {
  const key = makeRsaKey('provider-key');
  const state = {
    /** @type {{ sub: string, email: string | null, name?: string, extraClaims?: Record<string, unknown> }} identity the next authorization returns */
    identity: { sub: 'provider-user-1', email: 'member@provider.test' },
    expiresIn: 3600,
    /** Issue an ID token when the request carries `openid`. */
    issueIdToken: true,
    /** Advertise and send RFC 9207 `iss` in authorization responses. */
    issParameter: false,
    /** Advertise authorization_response_iss_parameter_supported. */
    metadataIss: false,
    /** null, 'invalid_grant' or 'server_error': what the next refresh requests answer. */
    refreshFailure: /** @type {null | 'invalid_grant' | 'server_error'} */ (null),
    /** Holds each refresh request for this long, to make concurrent refreshes overlap. */
    refreshDelayMs: 0,
    /** @type {Array<Record<string, string>>} */
    authorizeRequests: [],
    /** @type {Array<Record<string, string>>} */
    tokenRequests: [],
    /** @type {Array<{ token: string, hint: string | null }>} */
    revocations: [],
    refreshCount: 0,
  };
  /** @type {Map<string, any>} */
  const codes = new Map();
  /** @type {Map<string, any>} */
  const accessTokens = new Map();
  /** @type {Map<string, any>} */
  const refreshTokens = new Map();
  let issuer = '';

  const send = (res, status, body, type = 'application/json') => {
    res.writeHead(status, { 'content-type': type });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  };
  const readForm = (req) => new Promise((resolve) => {
    let data = '';
    req.on('data', (chunk) => { data += chunk; });
    req.on('end', () => resolve(new URLSearchParams(data)));
  });

  /** Client credentials from HTTP Basic or the form body. */
  function clientFrom(req, form) {
    const header = req.headers.authorization ?? '';
    if (header.startsWith('Basic ')) {
      const [id, secret] = Buffer.from(header.slice(6), 'base64').toString().split(':');
      return { id: decodeURIComponent(id), secret: decodeURIComponent(secret) };
    }
    return { id: form.get('client_id') ?? '', secret: form.get('client_secret') ?? '' };
  }

  function metadata() {
    return {
      issuer,
      authorization_endpoint: `${issuer}/authorize`,
      token_endpoint: `${issuer}/token`,
      revocation_endpoint: `${issuer}/revoke`,
      userinfo_endpoint: `${issuer}/userinfo`,
      jwks_uri: `${issuer}/jwks`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
      id_token_signing_alg_values_supported: ['RS256'],
      authorization_response_iss_parameter_supported: state.metadataIss,
      subject_types_supported: ['public'],
    };
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://provider.test');
    if (url.pathname === '/.well-known/openid-configuration' || url.pathname === '/.well-known/oauth-authorization-server') {
      return send(res, 200, metadata());
    }
    if (url.pathname === '/jwks') return send(res, 200, { keys: [key.jwk] });

    if (url.pathname === '/authorize') {
      const q = url.searchParams;
      state.authorizeRequests.push(Object.fromEntries(q.entries()));
      const code = crypto.randomBytes(16).toString('base64url');
      codes.set(code, {
        clientId: q.get('client_id'),
        redirectUri: q.get('redirect_uri'),
        nonce: q.get('nonce'),
        challenge: q.get('code_challenge'),
        scope: q.get('scope') ?? '',
        resource: q.getAll('resource'),
        ...state.identity,
      });
      const back = new URL(q.get('redirect_uri'));
      back.searchParams.set('code', code);
      back.searchParams.set('state', q.get('state') ?? '');
      if (state.issParameter) back.searchParams.set('iss', issuer);
      res.writeHead(302, { location: back.href });
      return res.end();
    }

    if (url.pathname === '/token' && req.method === 'POST') {
      const form = await readForm(req);
      const client = clientFrom(req, form);
      state.tokenRequests.push(Object.fromEntries(form.entries()));
      if (client.id !== clientId || client.secret !== clientSecret) return send(res, 401, { error: 'invalid_client' });
      const grant = form.get('grant_type');

      if (grant === 'authorization_code') {
        const entry = codes.get(form.get('code') ?? '');
        codes.delete(form.get('code') ?? '');
        if (!entry || entry.redirectUri !== form.get('redirect_uri')) return send(res, 400, { error: 'invalid_grant' });
        if (entry.challenge) {
          const verifier = form.get('code_verifier') ?? '';
          if (crypto.createHash('sha256').update(verifier).digest('base64url') !== entry.challenge) {
            return send(res, 400, { error: 'invalid_grant', error_description: 'pkce' });
          }
        }
        return send(res, 200, await issueTokens(entry, entry.scope.split(' ').includes('openid') && state.issueIdToken));
      }

      if (grant === 'refresh_token') {
        state.refreshCount += 1;
        if (state.refreshDelayMs > 0) await new Promise((r) => setTimeout(r, state.refreshDelayMs));
        if (state.refreshFailure === 'invalid_grant') return send(res, 400, { error: 'invalid_grant' });
        if (state.refreshFailure === 'server_error') return send(res, 500, { error: 'server_error' });
        const entry = refreshTokens.get(form.get('refresh_token') ?? '');
        if (!entry) return send(res, 400, { error: 'invalid_grant' });
        return send(res, 200, await issueTokens({ ...entry, resource: form.getAll('resource') }, false));
      }
      return send(res, 400, { error: 'unsupported_grant_type' });
    }

    if (url.pathname === '/revoke' && req.method === 'POST') {
      const form = await readForm(req);
      const client = clientFrom(req, form);
      if (client.id !== clientId || client.secret !== clientSecret) return send(res, 401, { error: 'invalid_client' });
      const token = form.get('token') ?? '';
      state.revocations.push({ token, hint: form.get('token_type_hint') });
      accessTokens.delete(token);
      refreshTokens.delete(token);
      return send(res, 200, '', 'text/plain');
    }

    if (url.pathname === '/userinfo') {
      const token = (req.headers.authorization ?? '').replace(/^Bearer /, '');
      const entry = accessTokens.get(token);
      if (!entry) return send(res, 401, { error: 'invalid_token' });
      return send(res, 200, { sub: entry.sub, email: entry.email });
    }
    send(res, 404, {});
  });

  /** @param {any} entry @param {boolean} withIdToken */
  async function issueTokens(entry, withIdToken) {
    const accessToken = crypto.randomBytes(16).toString('base64url');
    const refreshToken = crypto.randomBytes(16).toString('base64url');
    accessTokens.set(accessToken, { sub: entry.sub, email: entry.email });
    refreshTokens.set(refreshToken, { sub: entry.sub, email: entry.email, resource: entry.resource, scope: entry.scope });
    const body = {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: state.expiresIn,
      refresh_token: refreshToken,
      scope: entry.scope,
    };
    if (withIdToken) {
      body.id_token = signJwt(key, {
        iss: issuer,
        aud: clientId,
        sub: entry.sub,
        email: entry.email,
        ...(entry.extraClaims ?? {}),
        nonce: entry.nonce ?? undefined,
        iat: nowSec(),
        exp: nowSec() + 300,
      });
    }
    return body;
  }

  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  issuer = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`;
  return {
    url: issuer,
    state,
    /** Tokens the provider currently holds for a subject, for assertions. */
    tokensFor(sub) {
      return [...refreshTokens.entries()].filter(([, v]) => v.sub === sub).map(([t]) => t);
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
