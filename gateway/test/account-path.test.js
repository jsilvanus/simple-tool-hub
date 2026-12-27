// GATEWAY_ACCOUNT_PATH: browser-facing routes move under BASE_PATH + GATEWAY_ACCOUNT_PATH. The default (unset)
// must keep every route where it was. No database is needed: the signed-out pages never reach it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { normalizeAccountPath } from '../src/account/config.js';
import { createHandoff } from '../src/accounts/handoff.js';
import { createDiscoverySync } from '../src/discovery.js';
import { validateConfig } from '../src/config.js';
import { listen, rawConfig } from './helpers.js';

const SESSION_SECRET = 's'.repeat(40);
/** Enough of the database for the signed-out paths. Nothing here is reached without a session cookie. */
const stubDb = /** @type {any} */ ({ pool: {}, sessions: { find: async () => null }, users: {}, jtis: {} });

function browserEnv(redirectPath, extra = {}) {
  return {
    SESSION_SECRET,
    OIDC_ISSUER: 'https://tunnus.example.test',
    OIDC_CLIENT_ID: 'gateway-browser',
    OIDC_CLIENT_SECRET: 'client-secret-for-tests-only',
    OIDC_REDIRECT_URI: `https://gateway.example.test${redirectPath}`,
    ...extra,
  };
}

test('normalizeAccountPath: unset is empty; valid paths are kept; malformed values are refused', () => {
  assert.equal(normalizeAccountPath(undefined), '');
  assert.equal(normalizeAccountPath(''), '');
  assert.equal(normalizeAccountPath('   '), '');
  assert.equal(normalizeAccountPath('/gateway'), '/gateway');
  assert.equal(normalizeAccountPath(' /gw/sign-in2 '), '/gw/sign-in2');
  for (const bad of ['gateway', '/gateway/', '/', '//gateway', '/Gateway', '/gate_way', '/gate way', '/gw/../x', '/a?b', '/a#b']) {
    assert.throws(() => normalizeAccountPath(bad), /GATEWAY_ACCOUNT_PATH/, bad);
  }
});

test('createApp refuses a malformed GATEWAY_ACCOUNT_PATH at startup', () => {
  const config = validateConfig(rawConfig(), { env: {} });
  assert.throws(() => createApp({ config, env: { GATEWAY_ACCOUNT_PATH: 'gateway/' } }), /GATEWAY_ACCOUNT_PATH/);
});

test('unset: the account pages stay at BASE_PATH, and the prefixed copies do not exist', async () => {
  const config = validateConfig(rawConfig(), { env: {} });
  const env = { ...browserEnv('/gateway/auth/callback'), BASE_PATH: '/gateway' };
  const h = await listen(createApp({ config, env, db: stubDb }));
  try {
    const page = await fetch(`${h.url}/gateway/account`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /href="\/gateway\/auth\/login"/);
    assert.equal((await fetch(`${h.url}/gateway/gateway/account`)).status, 404);
  } finally {
    await h.close();
  }
});

test('set: every browser-facing link, form and redirect carries the account path; other routes do not move', async () => {
  const config = validateConfig(rawConfig(), { env: {} });
  const env = {
    ...browserEnv('/gateway/gw/auth/callback', { GATEWAY_ACCOUNT_PATH: '/gw' }),
    BASE_PATH: '/gateway',
    GATEWAY_ACCOUNT_PATH: '/gw',
  };
  const h = await listen(createApp({ config, env, db: stubDb }));
  try {
    const page = await fetch(`${h.url}/gateway/gw/account`);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /href="\/gateway\/gw\/auth\/login"/);
    assert.equal((await fetch(`${h.url}/gateway/account`)).status, 404, 'the old location is gone');
    assert.equal((await fetch(`${h.url}/gateway/auth/login`, { redirect: 'manual' })).status, 404);

    const health = await fetch(`${h.url}/gateway/health`);
    assert.equal(health.status, 200, '/health stays at BASE_PATH');
    assert.equal((await fetch(`${h.url}/gateway/mcp`)).status !== 404, true, '/mcp stays at BASE_PATH');
  } finally {
    await h.close();
  }
});

test('the OIDC_REDIRECT_URI path check uses BASE_PATH + GATEWAY_ACCOUNT_PATH', () => {
  const config = validateConfig(rawConfig(), { env: {} });
  const common = { BASE_PATH: '/gateway', DATABASE_URL: 'postgres://x', GATEWAY_ACCOUNT_PATH: '/gw' };
  assert.throws(
    () => createApp({ config, env: { ...common, ...browserEnv('/gateway/auth/callback') }, db: stubDb }),
    /OIDC_REDIRECT_URI path must be \/gateway\/gw\/auth\/callback/,
  );
  assert.doesNotThrow(() => createApp({ config, env: { ...common, ...browserEnv('/gateway/gw/auth/callback') }, db: stubDb }));
});

test('connect links are GATEWAY_PUBLIC_URL plus the account path', () => {
  const handoff = createHandoff({ db: /** @type {any} */ ({ pool: {} }), connections: /** @type {any} */ ({}), publicBase: 'https://tools.example/gateway/gw' });
  assert.equal(handoff.linkFor('tunnus', 'abc'), 'https://tools.example/gateway/gw/account/connect/tunnus?pending=abc');
  const unset = createHandoff({ db: /** @type {any} */ ({ pool: {} }), connections: /** @type {any} */ ({}), publicBase: 'https://tools.example/gateway' });
  assert.equal(unset.linkFor('tunnus', 'abc'), 'https://tools.example/gateway/account/connect/tunnus?pending=abc');
});

test('discovery skips a service whose MCP URL is a static server transport URL, under normalisation', async () => {
  const config = validateConfig(rawConfig({ id: 'static', transport: { type: 'http', url: 'https://mcp.example.com/mcp' } }), { env: {} });
  const services = [
    { id: 'dup', name: 'Dup', mcp_url: 'https://MCP.example.com/mcp/' },
    { id: 'other', name: 'Other', mcp_url: 'https://other.example.com/mcp' },
  ];
  const fetchImpl = async () => new Response(JSON.stringify({ services }), { headers: { 'content-type': 'application/json' } });
  let synced = null;
  const sync = createDiscoverySync({
    discoveries: [{ name: 'tunnus', url: 'https://tunnus.example.com', groups: [], provider: null, trustUpdates: false, requireApproval: false, environments: [] }],
    staticServerIds: new Set(config.servers.map((s) => s.id)),
    staticTransportUrls: config.servers.map((s) => s.transport.url),
    env: {},
    fetch: fetchImpl,
    onSync: (servers) => { synced = servers; },
  });
  await sync.syncOnce();
  await sync.stop();
  assert.deepEqual(synced.map((s) => s.id), ['disc-tunnus-other']);
});
