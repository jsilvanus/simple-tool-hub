import test from 'node:test';
import assert from 'node:assert/strict';
import { createAuthProvider, formEncode, DownstreamAuthError, TOKEN_REFRESH_SKEW_MS } from '../src/downstream/auth.js';

/** @param {Record<string, unknown>} [extra] @returns {any} */
const ccAuth = (extra = {}) => ({
  mode: 'client_credentials',
  tokenUrl: 'https://auth.example.com/token',
  issuer: null,
  clientId: 'gw-client',
  clientSecretEnv: 'GW_SECRET',
  resource: 'https://mcp.example.com/mcp',
  scope: 'tools.read',
  ...extra,
});

/** A fake fetch that answers token requests and counts them. */
/** @param {any} [opts] */
function fakeTokenFetch({ tokens = ['tok-1'], expiresIn = 3600, status = 200, delayMs = 0, onRequest } = {}) {
  const calls = [];
  let index = 0;
  const fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    onRequest?.(url, init);
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    if (status !== 200) return new Response(JSON.stringify({ error: 'invalid_client' }), { status });
    const token = tokens[Math.min(index, tokens.length - 1)];
    index += 1;
    return new Response(JSON.stringify({ access_token: token, token_type: 'Bearer', expires_in: expiresIn }), { status: 200 });
  };
  return { fetch, calls };
}

test('none mode sends no headers', async () => {
  const p = createAuthProvider({ mode: 'none' });
  assert.deepEqual(await p.headers(), {});
});

test('header mode reads the value from the environment at request time', async () => {
  const env = { KEY: 'Bearer one' };
  const p = createAuthProvider({ mode: 'header', name: 'Authorization', valueEnv: 'KEY' }, { env });
  assert.deepEqual(await p.headers(), { Authorization: 'Bearer one' });
  env.KEY = 'Bearer two';
  assert.deepEqual(await p.headers(), { Authorization: 'Bearer two' });
});

test('header mode fails when the variable is missing, without naming its value', async () => {
  const p = createAuthProvider({ mode: 'header', name: 'X-Api-Key', valueEnv: 'MISSING' }, { env: {} });
  await assert.rejects(p.headers(), (err) => err instanceof DownstreamAuthError && /MISSING is not set/.test(err.message));
});

test('client_credentials posts a client_secret_basic grant with resource and scope', async () => {
  const { fetch, calls } = fakeTokenFetch();
  const p = createAuthProvider(ccAuth(), { env: { GW_SECRET: 's p:@' }, fetch });
  assert.deepEqual(await p.headers(), { authorization: 'Bearer tok-1' });
  const [call] = calls;
  assert.equal(call.url, 'https://auth.example.com/token');
  assert.equal(call.init.method, 'POST');
  assert.equal(call.init.redirect, 'error');
  const expectedBasic = Buffer.from(`${formEncode('gw-client')}:${formEncode('s p:@')}`).toString('base64');
  assert.equal(call.init.headers.authorization, `Basic ${expectedBasic}`);
  assert.equal(call.init.headers['content-type'], 'application/x-www-form-urlencoded');
  const body = new URLSearchParams(call.init.body);
  assert.equal(body.get('grant_type'), 'client_credentials');
  assert.equal(body.get('resource'), 'https://mcp.example.com/mcp');
  assert.equal(body.get('scope'), 'tools.read');
  assert.equal(body.has('client_secret'), false);
});

test('formEncode follows application/x-www-form-urlencoded rules for ! \' ( ) *', () => {
  assert.equal(formEncode('a b!(c)*\''), 'a%20b%21%28c%29%2A%27');
});

test('client_credentials caches the token: one fetch for many calls', async () => {
  const { fetch, calls } = fakeTokenFetch();
  const p = createAuthProvider(ccAuth(), { env: { GW_SECRET: 'x' }, fetch });
  await p.headers();
  await p.headers();
  await p.headers();
  assert.equal(calls.length, 1);
});

test('client_credentials single-flights concurrent callers', async () => {
  const { fetch, calls } = fakeTokenFetch({ delayMs: 20 });
  const p = createAuthProvider(ccAuth(), { env: { GW_SECRET: 'x' }, fetch });
  const results = await Promise.all([1, 2, 3, 4, 5].map(() => p.headers()));
  assert.equal(calls.length, 1);
  assert.ok(results.every((h) => h.authorization === 'Bearer tok-1'));
});

test('client_credentials refetches once the token is within 60 s of expiry', async () => {
  let clock = 1_000_000;
  const { fetch, calls } = fakeTokenFetch({ tokens: ['tok-1', 'tok-2'], expiresIn: 3600 });
  const p = createAuthProvider(ccAuth(), { env: { GW_SECRET: 'x' }, fetch, now: () => clock });
  assert.equal((await p.headers()).authorization, 'Bearer tok-1');
  clock += 3600 * 1000 - TOKEN_REFRESH_SKEW_MS - 1;
  assert.equal((await p.headers()).authorization, 'Bearer tok-1');
  assert.equal(calls.length, 1);
  clock += 2; // now inside the 60 s window before expiry
  assert.equal((await p.headers()).authorization, 'Bearer tok-2');
  assert.equal(calls.length, 2);
});

test('invalidate() drops the cached token', async () => {
  const { fetch, calls } = fakeTokenFetch({ tokens: ['tok-1', 'tok-2'] });
  const p = createAuthProvider(ccAuth(), { env: { GW_SECRET: 'x' }, fetch });
  await p.headers();
  p.invalidate();
  assert.equal((await p.headers()).authorization, 'Bearer tok-2');
  assert.equal(calls.length, 2);
});

test('a failed token request is not cached and the next call retries', async () => {
  let fail = true;
  const { fetch, calls } = fakeTokenFetch({ tokens: ['tok-ok'] });
  const flaky = async (url, init) => (fail ? new Response('{"error":"temporarily_unavailable"}', { status: 503 }) : fetch(url, init));
  const p = createAuthProvider(ccAuth(), { env: { GW_SECRET: 'x' }, fetch: flaky });
  await assert.rejects(p.headers(), (err) => err instanceof DownstreamAuthError && /HTTP 503 \(temporarily_unavailable\)/.test(err.message));
  fail = false;
  assert.equal((await p.headers()).authorization, 'Bearer tok-ok');
  assert.equal(calls.length, 1);
});

test('client_credentials with issuer discovers the token endpoint once', async () => {
  const urls = [];
  const fetch = async (url) => {
    urls.push(String(url));
    if (String(url) === 'https://issuer.example.com/.well-known/openid-configuration') {
      return new Response(JSON.stringify({ token_endpoint: 'https://issuer.example.com/oauth/token' }), { status: 200 });
    }
    return new Response(JSON.stringify({ access_token: 'disc-tok', expires_in: 3600 }), { status: 200 });
  };
  const p = createAuthProvider(ccAuth({ tokenUrl: null, issuer: 'https://issuer.example.com/' }), { env: { GW_SECRET: 'x' }, fetch });
  assert.equal((await p.headers()).authorization, 'Bearer disc-tok');
  p.invalidate();
  await p.headers();
  assert.deepEqual(urls, [
    'https://issuer.example.com/.well-known/openid-configuration',
    'https://issuer.example.com/oauth/token',
    'https://issuer.example.com/oauth/token',
  ]);
});

test('a discovered token endpoint that is not https is refused', async () => {
  const fetch = async () => new Response(JSON.stringify({ token_endpoint: 'http://evil.example.com/token' }), { status: 200 });
  const p = createAuthProvider(ccAuth({ tokenUrl: null, issuer: 'https://issuer.example.com' }), { env: { GW_SECRET: 'x' }, fetch });
  await assert.rejects(p.headers(), /token_endpoint must use https/);
});

test('a token response without access_token is an error', async () => {
  const fetch = async () => new Response(JSON.stringify({ token_type: 'Bearer' }), { status: 200 });
  const p = createAuthProvider(ccAuth(), { env: { GW_SECRET: 'x' }, fetch });
  await assert.rejects(p.headers(), /no access_token/);
});
