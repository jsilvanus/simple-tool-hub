import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createApp } from '../src/app.js';
import { validateConfig } from '../src/config.js';
import { getUser } from '../src/auth/index.js';
import { rawConfig, listen } from './helpers.js';

const RESOURCE = 'https://gateway.example.test/mcp';
const METADATA_URL = 'https://gateway.example.test/.well-known/oauth-protected-resource/mcp';
const USER = { sub: 'user-123', email: 'user@example.test', groups: ['gateway-users'] };

// ---- signing helpers -------------------------------------------------------------------------

const b64url = (input) => Buffer.from(input).toString('base64url');

function makeKey(kid) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid, use: 'sig', alg: 'RS256' };
  return { kid, privateKey, publicPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(), jwk };
}

/** Sign an RS256 JWT with the key from makeKey. */
function signRs256(key, claims, header = {}) {
  const h = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: key.kid, ...header }));
  const p = b64url(JSON.stringify(claims));
  const sig = crypto.sign('sha256', Buffer.from(`${h}.${p}`), key.privateKey).toString('base64url');
  return `${h}.${p}.${sig}`;
}

/** Classic algorithm-confusion token: HS256 keyed with the issuer's public key PEM. */
function signHs256WithPublicKey(key, claims) {
  const h = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT', kid: key.kid }));
  const p = b64url(JSON.stringify(claims));
  const sig = crypto.createHmac('sha256', key.publicPem).update(`${h}.${p}`).digest('base64url');
  return `${h}.${p}.${sig}`;
}

const nowSec = () => Math.floor(Date.now() / 1000);

// ---- fake issuer -----------------------------------------------------------------------------

/**
 * A local OIDC issuer: discovery, JWKS and userinfo. `state` is mutable so tests can rotate keys,
 * register userinfo answers per token, and count requests.
 */
async function startFakeIssuer() {
  const state = {
    keys: [],
    userinfo: new Map(), // access token -> userinfo body
    userinfoFail: false,
    jwksHits: 0,
    userinfoHits: 0,
  };
  let issuer = '';
  const send = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://issuer.test');
    if (url.pathname === '/.well-known/openid-configuration') {
      return send(res, 200, {
        issuer,
        jwks_uri: `${issuer}/jwks`,
        userinfo_endpoint: `${issuer}/userinfo`,
      });
    }
    if (url.pathname === '/jwks') {
      state.jwksHits += 1;
      return send(res, 200, { keys: state.keys });
    }
    if (url.pathname === '/userinfo') {
      state.userinfoHits += 1;
      if (state.userinfoFail) return send(res, 500, { error: 'boom' });
      const token = (req.headers.authorization || '').replace(/^Bearer /, '');
      const info = state.userinfo.get(token);
      if (!info) return send(res, 401, { error: 'invalid_token' });
      return send(res, 200, info);
    }
    send(res, 404, {});
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const address = /** @type {import('node:net').AddressInfo} */ (server.address());
  issuer = `http://127.0.0.1:${address.port}`;
  return {
    url: issuer,
    state,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

// ---- gateway helpers -------------------------------------------------------------------------

/** Start the OAuth-mode gateway against the fake issuer. */
/**
 * @param {{ url: string }} issuer
 * @param {{ env?: Record<string, string>, basePath?: string, authOptions?: object, configureServer?: (server: any) => void }} [options]
 */
async function startGateway(issuer, { env = {}, basePath = '', authOptions, configureServer } = {}) {
  const config = validateConfig(rawConfig(), { env: {} });
  const app = createApp({
    config,
    env: {
      AUTH_MODE: 'oauth',
      OIDC_ISSUER: issuer.url,
      GATEWAY_RESOURCE_URL: `https://gateway.example.test${basePath}/mcp`,
      GATEWAY_ALLOW_INSECURE_DOWNSTREAM: 'true',
      BASE_PATH: basePath,
      ...env,
    },
    authOptions,
    configureServer,
  });
  return listen(app);
}

/** Build a claim set that the gateway accepts unless a test overrides a field. */
function claims(overrides = {}) {
  const t = nowSec();
  return {
    aud: RESOURCE,
    sub: USER.sub,
    email: USER.email,
    groups: USER.groups,
    iat: t,
    exp: t + 300,
    ...overrides,
  };
}

const mcpBody = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });

/** Raw POST to /mcp, used where the SDK client would throw on a 401/403. */
function postMcp(h, token) {
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  if (token !== undefined) headers.authorization = `Bearer ${token}`;
  return fetch(`${h.url}/mcp`, { method: 'POST', headers, body: mcpBody });
}

/** An MCP client that sends the token on every request. Connecting fails if the token is refused. */
async function connectClient(h, token) {
  const client = new Client({ name: 'auth-test', version: '0.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${h.url}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return client;
}

// ---- tests -----------------------------------------------------------------------------------

test('a valid token passes and tools/list works', async () => {
  const issuer = await startFakeIssuer();
  const key = makeKey('k1');
  issuer.state.keys = [key.jwk];
  const h = await startGateway(issuer);
  const client = await connectClient(h, signRs256(key, claims({ iss: issuer.url })));
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), ['describe_capability', 'invoke_capability', 'search_capabilities']);
  } finally {
    await client.close().catch(() => {});
    await h.close();
    await issuer.close();
  }
});

test('tool callbacks receive the request user through getUser(ctx)', async () => {
  const issuer = await startFakeIssuer();
  const key = makeKey('k1');
  issuer.state.keys = [key.jwk];
  const h = await startGateway(issuer, {
    configureServer: (server) => server.registerTool('whoami', { description: 'Caller identity' },
      (ctx) => ({ content: [{ type: 'text', text: JSON.stringify(getUser(ctx)) }] })),
  });
  const client = await connectClient(h, signRs256(key, claims({ iss: issuer.url })));
  try {
    const result = await client.callTool({ name: 'whoami', arguments: {} });
    assert.deepEqual(JSON.parse(/** @type {any} */ (result.content[0]).text), USER);
  } finally {
    await client.close().catch(() => {});
    await h.close();
    await issuer.close();
  }
});

test('wrong audience is rejected with invalid_token', async () => {
  const issuer = await startFakeIssuer();
  const key = makeKey('k1');
  issuer.state.keys = [key.jwk];
  const h = await startGateway(issuer);
  try {
    const token = signRs256(key, claims({ iss: issuer.url, aud: 'https://other.example.test/mcp' }));
    const r = await postMcp(h, token);
    assert.equal(r.status, 401);
    assert.equal(r.headers.get('www-authenticate'), `Bearer error="invalid_token", resource_metadata="${METADATA_URL}", scope="openid groups mcp"`);
  } finally {
    await h.close();
    await issuer.close();
  }
});

test('an audience array that contains the resource is accepted', async () => {
  const issuer = await startFakeIssuer();
  const key = makeKey('k1');
  issuer.state.keys = [key.jwk];
  const h = await startGateway(issuer);
  try {
    const token = signRs256(key, claims({ iss: issuer.url, aud: ['https://other.example.test/mcp', RESOURCE] }));
    assert.equal((await postMcp(h, token)).status, 200);
  } finally {
    await h.close();
    await issuer.close();
  }
});

test('wrong issuer is rejected', async () => {
  const issuer = await startFakeIssuer();
  const key = makeKey('k1');
  issuer.state.keys = [key.jwk];
  const h = await startGateway(issuer);
  try {
    const token = signRs256(key, claims({ iss: 'https://evil.example.test' }));
    assert.equal((await postMcp(h, token)).status, 401);
  } finally {
    await h.close();
    await issuer.close();
  }
});

test('expired tokens are rejected, with 60 s of clock skew allowed', async () => {
  const issuer = await startFakeIssuer();
  const key = makeKey('k1');
  issuer.state.keys = [key.jwk];
  const h = await startGateway(issuer);
  try {
    const expired = signRs256(key, claims({ iss: issuer.url, exp: nowSec() - 120 }));
    assert.equal((await postMcp(h, expired)).status, 401);
    const withinSkew = signRs256(key, claims({ iss: issuer.url, exp: nowSec() - 30 }));
    assert.equal((await postMcp(h, withinSkew)).status, 200);
  } finally {
    await h.close();
    await issuer.close();
  }
});

test('tokens not yet valid beyond the skew are rejected', async () => {
  const issuer = await startFakeIssuer();
  const key = makeKey('k1');
  issuer.state.keys = [key.jwk];
  const h = await startGateway(issuer);
  try {
    const future = signRs256(key, claims({ iss: issuer.url, nbf: nowSec() + 300 }));
    assert.equal((await postMcp(h, future)).status, 401);
  } finally {
    await h.close();
    await issuer.close();
  }
});

test('HS256 tokens keyed with the public key are rejected', async () => {
  const issuer = await startFakeIssuer();
  const key = makeKey('k1');
  issuer.state.keys = [key.jwk];
  const h = await startGateway(issuer);
  try {
    const token = signHs256WithPublicKey(key, claims({ iss: issuer.url }));
    const r = await postMcp(h, token);
    assert.equal(r.status, 401);
    assert.match(r.headers.get('www-authenticate'), /error="invalid_token"/);
  } finally {
    await h.close();
    await issuer.close();
  }
});

test('alg none is rejected', async () => {
  const issuer = await startFakeIssuer();
  const key = makeKey('k1');
  issuer.state.keys = [key.jwk];
  const h = await startGateway(issuer);
  try {
    const h64 = b64url(JSON.stringify({ alg: 'none', typ: 'JWT' }));
    const p64 = b64url(JSON.stringify(claims({ iss: issuer.url })));
    assert.equal((await postMcp(h, `${h64}.${p64}.`)).status, 401);
    assert.equal((await postMcp(h, `${h64}.${p64}`)).status, 401);
  } finally {
    await h.close();
    await issuer.close();
  }
});

test('unknown kid triggers a JWKS refresh and succeeds after key rotation', async () => {
  const issuer = await startFakeIssuer();
  const oldKey = makeKey('old');
  const newKey = makeKey('new');
  issuer.state.keys = [oldKey.jwk];
  // jwksMinRefreshMs: 0 lets the refresh happen immediately in this test; the rate limit has its own test.
  const h = await startGateway(issuer, { authOptions: { jwksMinRefreshMs: 0 } });
  try {
    assert.equal((await postMcp(h, signRs256(oldKey, claims({ iss: issuer.url })))).status, 200);
    assert.equal(issuer.state.jwksHits, 1);

    issuer.state.keys = [newKey.jwk]; // the issuer rotates its signing key
    assert.equal((await postMcp(h, signRs256(newKey, claims({ iss: issuer.url })))).status, 200);
    assert.equal(issuer.state.jwksHits, 2);
  } finally {
    await h.close();
    await issuer.close();
  }
});

test('JWKS refresh for an unknown kid is rate-limited', async () => {
  const issuer = await startFakeIssuer();
  const oldKey = makeKey('old');
  const newKey = makeKey('new');
  issuer.state.keys = [oldKey.jwk];
  const h = await startGateway(issuer);
  try {
    assert.equal((await postMcp(h, signRs256(oldKey, claims({ iss: issuer.url })))).status, 200);
    issuer.state.keys = [newKey.jwk];
    // Within the default 30 s window the issuer is not asked again, so the rotated key stays unknown.
    assert.equal((await postMcp(h, signRs256(newKey, claims({ iss: issuer.url })))).status, 401);
    assert.equal((await postMcp(h, signRs256(newKey, claims({ iss: issuer.url })))).status, 401);
    assert.equal(issuer.state.jwksHits, 1);
  } finally {
    await h.close();
    await issuer.close();
  }
});

test('a signing key with an unknown kid that never appears is rejected', async () => {
  const issuer = await startFakeIssuer();
  const key = makeKey('k1');
  const stranger = makeKey('not-published');
  issuer.state.keys = [key.jwk];
  const h = await startGateway(issuer, { authOptions: { jwksMinRefreshMs: 0 } });
  try {
    assert.equal((await postMcp(h, signRs256(stranger, claims({ iss: issuer.url })))).status, 401);
  } finally {
    await h.close();
    await issuer.close();
  }
});

test('GATEWAY_GROUPS denies users in none of the listed groups with 403', async () => {
  const issuer = await startFakeIssuer();
  const key = makeKey('k1');
  issuer.state.keys = [key.jwk];
  const h = await startGateway(issuer, { env: { GATEWAY_GROUPS: 'admins, staff' } });
  try {
    const denied = signRs256(key, claims({ iss: issuer.url, groups: ['gateway-users'] }));
    const r = await postMcp(h, denied);
    assert.equal(r.status, 403);
    assert.equal(r.headers.get('www-authenticate'), null);

    const allowed = signRs256(key, claims({ iss: issuer.url, groups: ['staff'] }));
    assert.equal((await postMcp(h, allowed)).status, 200);
  } finally {
    await h.close();
    await issuer.close();
  }
});

test('groups fall back to userinfo when the token has no groups claim, cached per token', async () => {
  const issuer = await startFakeIssuer();
  const key = makeKey('k1');
  issuer.state.keys = [key.jwk];
  const h = await startGateway(issuer, { env: { GATEWAY_GROUPS: 'gateway-users' } });
  try {
    const noGroups = claims({ iss: issuer.url });
    delete noGroups.groups;
    const token = signRs256(key, noGroups);
    issuer.state.userinfo.set(token, { sub: USER.sub, groups: ['gateway-users'] });

    assert.equal((await postMcp(h, token)).status, 200);
    assert.equal((await postMcp(h, token)).status, 200);
    assert.equal(issuer.state.userinfoHits, 1, 'second request for the same token uses the cache');

    // A different token for the same user is looked up again.
    const other = signRs256(key, { ...noGroups, iat: noGroups.iat + 1 });
    issuer.state.userinfo.set(other, { sub: USER.sub, groups: ['other'] });
    assert.equal((await postMcp(h, other)).status, 403);
    assert.equal(issuer.state.userinfoHits, 2);
  } finally {
    await h.close();
    await issuer.close();
  }
});

test('the user context takes groups from userinfo when the token has none', async () => {
  const issuer = await startFakeIssuer();
  const key = makeKey('k1');
  issuer.state.keys = [key.jwk];
  const h = await startGateway(issuer, {
    configureServer: (server) => server.registerTool('whoami', { description: 'Caller identity' },
      (ctx) => ({ content: [{ type: 'text', text: JSON.stringify(getUser(ctx)) }] })),
  });
  try {
    const noGroups = claims({ iss: issuer.url });
    delete noGroups.groups;
    const token = signRs256(key, noGroups);
    issuer.state.userinfo.set(token, { sub: USER.sub, groups: ['from-userinfo'] });
    const client = await connectClient(h, token);
    try {
      const result = await client.callTool({ name: 'whoami', arguments: {} });
      assert.deepEqual(JSON.parse(/** @type {any} */ (result.content[0]).text), { sub: USER.sub, email: USER.email, groups: ['from-userinfo'] });
    } finally {
      await client.close().catch(() => {});
    }
  } finally {
    await h.close();
    await issuer.close();
  }
});

test('an unreachable userinfo endpoint answers 503, not 401', async () => {
  const issuer = await startFakeIssuer();
  const key = makeKey('k1');
  issuer.state.keys = [key.jwk];
  const h = await startGateway(issuer, { env: { GATEWAY_GROUPS: 'gateway-users' } });
  try {
    const noGroups = claims({ iss: issuer.url });
    delete noGroups.groups;
    issuer.state.userinfoFail = true;
    assert.equal((await postMcp(h, signRs256(key, noGroups))).status, 503);
  } finally {
    await h.close();
    await issuer.close();
  }
});

test('metadata document (RFC 9728) names the resource and the issuer', async () => {
  const issuer = await startFakeIssuer();
  const h = await startGateway(issuer);
  try {
    const r = await fetch(`${h.url}/.well-known/oauth-protected-resource/mcp`);
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), {
      resource: RESOURCE,
      authorization_servers: [issuer.url],
      bearer_methods_supported: ['header'],
      scopes_supported: ['openid', 'groups', 'mcp'],
    });
  } finally {
    await h.close();
    await issuer.close();
  }
});

test('metadata is served under BASE_PATH and advertised there', async () => {
  const issuer = await startFakeIssuer();
  const h = await startGateway(issuer, { basePath: '/gw' });
  try {
    assert.equal((await fetch(`${h.url}/.well-known/oauth-protected-resource/mcp`)).status, 200);
    assert.equal((await fetch(`${h.url}/.well-known/oauth-protected-resource/gw/mcp`)).status, 200);
    const r = await fetch(`${h.url}/gw/.well-known/oauth-protected-resource/mcp`);
    assert.equal(r.status, 200);
    assert.equal((await r.json()).resource, 'https://gateway.example.test/gw/mcp');

    const unauth = await fetch(`${h.url}/gw/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: mcpBody });
    assert.equal(unauth.headers.get('www-authenticate'),
      'Bearer resource_metadata="https://gateway.example.test/gw/.well-known/oauth-protected-resource/mcp", scope="openid groups mcp"');
  } finally {
    await h.close();
    await issuer.close();
  }
});

test('a request without a token gets 401 with only resource_metadata in WWW-Authenticate', async () => {
  const issuer = await startFakeIssuer();
  const h = await startGateway(issuer);
  try {
    const r = await postMcp(h);
    assert.equal(r.status, 401);
    assert.equal(r.headers.get('www-authenticate'), `Bearer resource_metadata="${METADATA_URL}", scope="openid groups mcp"`);
  } finally {
    await h.close();
    await issuer.close();
  }
});

test('a non-bearer Authorization header is rejected as invalid_token', async () => {
  const issuer = await startFakeIssuer();
  const h = await startGateway(issuer);
  try {
    const r = await fetch(`${h.url}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Basic dXNlcjpwYXNz' },
      body: mcpBody,
    });
    assert.equal(r.status, 401);
    assert.equal(r.headers.get('www-authenticate'), `Bearer error="invalid_token", resource_metadata="${METADATA_URL}", scope="openid groups mcp"`);
  } finally {
    await h.close();
    await issuer.close();
  }
});

test('AUTH_MODE=oauth validates its configuration at startup', () => {
  const config = validateConfig(rawConfig(), { env: {} });
  const base = { AUTH_MODE: 'oauth', OIDC_ISSUER: 'https://tunnus.example.test', GATEWAY_RESOURCE_URL: RESOURCE };
  const build = (env) => () => createApp({ config, env: { ...base, ...env } });

  assert.doesNotThrow(build({}));
  assert.throws(build({ OIDC_ISSUER: '' }), /requires OIDC_ISSUER/);
  assert.throws(build({ GATEWAY_RESOURCE_URL: '' }), /requires GATEWAY_RESOURCE_URL/);
  assert.throws(build({ GATEWAY_RESOURCE_URL: 'https://gateway.example.test/other' }), /path must be \/mcp/);
  assert.throws(build({ BASE_PATH: '/gw' }), /path must be \/gw\/mcp/);
  assert.throws(build({ OIDC_ISSUER: 'http://tunnus.example.test' }), /OIDC_ISSUER must use https/);
  assert.throws(build({ OIDC_ISSUER: 'https://u:p@tunnus.example.test' }), /must not contain credentials/);
  assert.throws(build({ GATEWAY_RESOURCE_URL: 'https://gateway.example.test/mcp?x=1' }), /query or fragment/);
  assert.throws(() => createApp({ config, env: { AUTH_MODE: 'oidc' } }), /AUTH_MODE=oidc is not supported/);
});
