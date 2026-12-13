// A local OIDC issuer for the browser login and back-channel tests. Same idea as the fake issuer in
// test/auth.test.js (discovery, JWKS, userinfo), extended with the authorization endpoint and the
// token endpoint (PKCE is checked, and an id_token is issued with the nonce from the request).
import crypto from 'node:crypto';
import http from 'node:http';

const b64url = (input) => Buffer.from(input).toString('base64url');

/** An RSA signing key in the shape the gateway's verifier reads. */
export function makeRsaKey(kid = 'test-key') {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid, use: 'sig', alg: 'RS256' };
  return { kid, privateKey, jwk };
}

/** Compact JWS, RS256 unless `alg` is given (used to forge a header in tests). */
export function signJwt(key, claims, { alg = 'RS256', header = {} } = {}) {
  const h = b64url(JSON.stringify({ alg, typ: 'JWT', kid: key.kid, ...header }));
  const p = b64url(JSON.stringify(claims));
  const sig = crypto.sign('sha256', Buffer.from(`${h}.${p}`), key.privateKey).toString('base64url');
  return `${h}.${p}.${sig}`;
}

const nowSec = () => Math.floor(Date.now() / 1000);

/**
 * @param {{ clientId: string, clientSecret: string }} options
 */
export async function startFakeOidcIssuer({ clientId, clientSecret }) {
  const key = makeRsaKey();
  const state = {
    /** @type {{ sub: string, email: string | null }} identity the next authorization will return */
    identity: { sub: 'user-1', email: 'user@example.test' },
    /** @type {Map<string, { nonce: string, challenge: string, clientId: string, sub: string, email: string | null }>} */
    codes: new Map(),
    /** @type {Map<string, object>} access token -> userinfo claims */
    userinfo: new Map(),
    tokenRequests: 0,
    /** @type {Array<{ error?: string }>} */
    log: [],
  };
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

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://issuer.test');
    if (url.pathname === '/.well-known/openid-configuration') {
      return send(res, 200, {
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/jwks`,
        userinfo_endpoint: `${issuer}/userinfo`,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['client_secret_post'],
        backchannel_logout_supported: true,
      });
    }
    if (url.pathname === '/jwks') return send(res, 200, { keys: [key.jwk] });
    if (url.pathname === '/authorize') {
      const q = url.searchParams;
      const code = crypto.randomBytes(16).toString('base64url');
      state.codes.set(code, {
        nonce: q.get('nonce') ?? '',
        challenge: q.get('code_challenge') ?? '',
        clientId: q.get('client_id') ?? '',
        sub: state.identity.sub,
        email: state.identity.email,
      });
      const back = new URL(q.get('redirect_uri'));
      back.searchParams.set('code', code);
      back.searchParams.set('state', q.get('state') ?? '');
      res.writeHead(302, { location: back.href });
      return res.end();
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      state.tokenRequests += 1;
      const form = await readForm(req);
      const entry = state.codes.get(form.get('code') ?? '');
      state.codes.delete(form.get('code') ?? '');
      if (!entry || form.get('client_id') !== clientId || form.get('client_secret') !== clientSecret) {
        return send(res, 400, { error: 'invalid_grant' });
      }
      const verifierChallenge = crypto.createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
      if (verifierChallenge !== entry.challenge) return send(res, 400, { error: 'invalid_grant', error_description: 'pkce' });
      const accessToken = crypto.randomBytes(16).toString('base64url');
      const claims = { sub: entry.sub, email: entry.email };
      state.userinfo.set(accessToken, claims);
      const idToken = signJwt(key, {
        iss: issuer,
        aud: clientId,
        sub: entry.sub,
        email: entry.email,
        nonce: entry.nonce,
        iat: nowSec(),
        exp: nowSec() + 300,
      });
      return send(res, 200, { access_token: accessToken, token_type: 'Bearer', expires_in: 300, id_token: idToken });
    }
    if (url.pathname === '/userinfo') {
      const token = (req.headers.authorization || '').replace(/^Bearer /, '');
      const info = state.userinfo.get(token);
      return info ? send(res, 200, info) : send(res, 401, { error: 'invalid_token' });
    }
    send(res, 404, {});
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  issuer = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`;
  return {
    url: issuer,
    key,
    state,
    /** Signs an arbitrary token with the issuer's key. */
    sign: (claims, options) => signJwt(key, claims, options),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** A port that was free a moment ago. Used where the app must know its own URL before it starts. */
export async function freePort() {
  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', () => resolve(undefined)));
  const port = /** @type {import('node:net').AddressInfo} */ (probe.address()).port;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}
