// The hand-off end to end (docs/mcp-gateway-plan.md section 8): a user-mode server, a connect link opened in a
// browser, and the retry. Each client type gets its own answer: a 2026 client an input request, a 2025 client
// that declared URL elicitation the -32042 error (only with GATEWAY_LEGACY_URL_ELICITATION=true), and any other
// client an ordinary result with the link. Needs TEST_DATABASE_URL; the state codec and purge checks do not.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Client, ProtocolError, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createRequestStateCodec } from '@modelcontextprotocol/server';
import { createApp } from '../src/app.js';
import { createCatalogue } from '../src/catalogue/index.js';
import { createDownstreamManager } from '../src/downstream/manager.js';
import { validateConfig } from '../src/config.js';
import { purgeExpired } from '../src/db/retention.js';
import { dbSkip, withTestDatabase } from './helpers-db.js';
import { freePort, startFakeOidcIssuer } from './fake-issuer.js';
import { startFakeProvider } from './fake-provider.js';
import { startUserServer } from './fixtures/user-server.js';
import { startProviderServer } from './fixtures/provider-server.js';

const BROWSER_CLIENT = 'gateway-browser';
const BROWSER_SECRET = 'browser-client-secret-for-tests';
const PROVIDER_CLIENT = 'gateway-connect';
const PROVIDER_SECRET = 'provider-client-secret-for-tests';
const SESSION_SECRET = 's'.repeat(40);
const STATE_SECRET = 'h'.repeat(40);
const TOKEN_KEYS = `k1:${Buffer.alloc(32, 1).toString('base64')}`;
const FORM = 'application/x-www-form-urlencoded';
const nowSec = () => Math.floor(Date.now() / 1000);

const TITLES = { fake: 'Fake provider', other: 'Other provider', library: 'Library' };
const discoveryProvider = (url, id = 'fake') => ({
  id,
  title: TITLES[id],
  issuer: url,
  clientId: PROVIDER_CLIENT,
  clientSecretEnv: 'PROVIDER_SECRET',
  scopes: ['openid', 'email', 'offline_access'],
  resource: 'https://downstream.example.test/mcp',
});

function cookieFrom(res, name) {
  for (const line of res.headers.getSetCookie()) {
    if (line.startsWith(`${name}=`)) return line.split(';')[0];
  }
  return null;
}

const csrfFrom = (html) => /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? null;

/**
 * Sets up the fake issuer (browser login and MCP bearer tokens), the fake provider, a user-mode downstream
 * server behind it, and the gateway with a user-mode server `loans` on provider `fake`.
 * @param {import('../src/db/index.js').Database} db
 * @param {{ env?: Record<string, string>, capabilityProvider?: boolean }} [options]
 */
async function startHarness(db, { env: extraEnv = {}, capabilityProvider = false } = {}) {
  const issuer = await startFakeOidcIssuer({ clientId: BROWSER_CLIENT, clientSecret: BROWSER_SECRET });
  const provider = await startFakeProvider({ clientId: PROVIDER_CLIENT, clientSecret: PROVIDER_SECRET });
  const downstream = await startUserServer({ userinfoUrl: `${provider.url}/userinfo` });
  // A capability provider whose requiresAccount item (`loans.history`, provider `library`) checks the bearer.
  const providerServer = capabilityProvider ? await startProviderServer({ accountUserinfo: `${provider.url}/userinfo` }) : null;
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const env = {
    SESSION_SECRET,
    OIDC_ISSUER: issuer.url,
    OIDC_CLIENT_ID: BROWSER_CLIENT,
    OIDC_CLIENT_SECRET: BROWSER_SECRET,
    OIDC_REDIRECT_URI: `${origin}/auth/callback`,
    GATEWAY_ALLOW_INSECURE_DOWNSTREAM: 'true',
    GATEWAY_TOKEN_KEYS: TOKEN_KEYS,
    PROVIDER_SECRET: PROVIDER_SECRET,
    GATEWAY_PUBLIC_URL: origin,
    GATEWAY_STATE_SECRET: STATE_SECRET,
    GATEWAY_RESOURCE_URL: `${origin}/mcp`,
    AUTH_MODE: 'oauth',
    DATABASE_URL: 'postgres://unused.example.test/gw',
    ...extraEnv,
  };
  const config = validateConfig({
    servers: [
      {
        id: 'loans', title: 'Loans', transport: { type: 'http', url: downstream.url },
        auth: { mode: 'user', provider: 'fake' },
      },
      ...(providerServer ? [{ id: 'prov', title: 'Provider', transport: { type: 'http', url: providerServer.url }, capabilityProvider: true }] : []),
    ],
    providers: [discoveryProvider(provider.url), discoveryProvider(provider.url, 'other'), discoveryProvider(provider.url, 'library')],
  }, { env });
  // Wired as src/server.js wires them: the manager reports tool changes into the catalogue, and discovery
  // must finish before the first request, or the downstream tools are not yet known.
  /** @type {ReturnType<typeof createDownstreamManager>} */
  let manager;
  const catalogue = createCatalogue({ config, isAvailable: (id) => Boolean(manager?.getTools(id)?.available) });
  manager = createDownstreamManager({ config, env, onToolsChanged: (id, tools) => catalogue.ingest(id, tools) });
  const app = createApp({ config, env, db, manager, catalogue });
  await manager.start();
  const server = await new Promise((resolve) => {
    const s = app.listen(port, '127.0.0.1', () => resolve(s));
  });
  return {
    base: origin,
    issuer,
    provider,
    downstream,
    /** An MCP bearer token for the gateway, as the fake issuer signs it for the gateway's resource. */
    bearer: (sub) => issuer.sign({ iss: issuer.url, aud: `${origin}/mcp`, sub, iat: nowSec(), exp: nowSec() + 600, groups: [] }),
    async close() {
      await new Promise((resolve) => server.close(resolve));
      await manager.stop();
      await issuer.close();
      await provider.close();
      await downstream.stop();
      await providerServer?.stop();
    },
  };
}

/** Browser sign-in through the fake issuer. Returns the session cookie. */
async function signIn(h, sub) {
  h.issuer.state.identity = { sub, email: `${sub}@example.test` };
  const login = await fetch(`${h.base}/auth/login`, { redirect: 'manual' });
  const authorize = await fetch(login.headers.get('location'), { redirect: 'manual' });
  const callback = await fetch(authorize.headers.get('location'), { redirect: 'manual', headers: { cookie: cookieFrom(login, 'gw_login') } });
  assert.equal(callback.status, 302, 'sign-in completes');
  return cookieFrom(callback, 'gw_session');
}

/** The provider's consent step for the given provider identity, then the gateway's callback. */
async function providerConsent(h, session, authorizeUrl, identity) {
  h.provider.state.identity = identity;
  const provider = await fetch(authorizeUrl, { redirect: 'manual' });
  assert.equal(provider.status, 302);
  return fetch(provider.headers.get('location'), { redirect: 'manual', headers: { cookie: session } });
}

/**
 * Opens a connect link as the signed-in user, confirms, and completes the provider consent. Returns the
 * callback response. `providerSub` is the subject the provider will return (the downstream echoes it).
 */
async function completeLink(h, sub, link, providerSub) {
  const session = await signIn(h, sub);
  const page = await fetch(link, { redirect: 'manual', headers: { cookie: session } });
  assert.equal(page.status, 200, 'the confirm page opens for the owner');
  const html = await page.text();
  const pending = /name="pending" value="([^"]+)"/.exec(html)[1];
  const providerId = /\/account\/connect\/([a-z0-9-]+)\?/.exec(link)[1];
  const start = await fetch(`${h.base}/account/connect/${providerId}`, {
    method: 'POST', redirect: 'manual', headers: { cookie: session, 'content-type': FORM },
    body: new URLSearchParams({ csrf: csrfFrom(html), pending }).toString(),
  });
  assert.equal(start.status, 303);
  return providerConsent(h, session, start.headers.get('location'), { sub: providerSub, email: `${providerSub}@provider.test` });
}

/** Connects an account of any provider from the account page (no pending link). */
async function connectFromAccountPage(h, sub, providerId, providerSub) {
  const session = await signIn(h, sub);
  const page = await fetch(`${h.base}/account`, { headers: { cookie: session } });
  const start = await fetch(`${h.base}/account/connect/${providerId}`, {
    method: 'POST', redirect: 'manual', headers: { cookie: session, 'content-type': FORM },
    body: new URLSearchParams({ csrf: csrfFrom(await page.text()) }).toString(),
  });
  assert.equal(start.status, 303);
  return providerConsent(h, session, start.headers.get('location'), { sub: providerSub, email: `${providerSub}@provider.test` });
}

/**
 * An MCP client for the gateway. `version` 'auto' negotiates the 2026 era, 'legacy' speaks 2025. `elicit`
 * declares URL elicitation; `onElicit` answers the elicitation requests the 2026 client receives.
 * @param {any} options
 */
async function mcpClient(h, sub, options = {}) {
  const { version = 'legacy', elicit = false, onElicit } = options;
  const client = new Client(
    { name: 'handoff-test', version: '0.0.0' },
    { capabilities: elicit ? { elicitation: { url: {} } } : {}, versionNegotiation: { mode: version } },
  );
  if (onElicit) client.setRequestHandler('elicitation/create', onElicit);
  await client.connect(new StreamableHTTPClientTransport(new URL(`${h.base}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${h.bearer(sub)}` } },
  }));
  return client;
}

/**
 * The invoke_capability tool, with its structured result.
 * @param {any} client
 * @param {any} args
 * @returns {Promise<any>}
 */
async function invoke(client, args) {
  const result = await client.callTool({ name: 'invoke_capability', arguments: { id: 'loans.whoami', ...args } });
  return result;
}

const LINK = /https?:\/\/[^\s"]+\/account\/connect\/fake\?pending=[0-9a-f-]{36}/;

test('2026 client: the hand-off is an input request; the browser connect completes it and the retry runs as the user', { skip: dbSkip }, () => withTestDatabase(async (db) => {
  const h = await startHarness(db);
  try {
    const prompts = [];
    const client = await mcpClient(h, 'user-a', {
      version: 'auto',
      elicit: true,
      onElicit: async (request) => {
        prompts.push(request.params);
        await completeLink(h, 'user-a', request.params.url, 'provider-user-1');
        return { action: 'accept' };
      },
    });
    const search = /** @type {any} */ (await client.callTool({ name: 'search_capabilities', arguments: { query: 'whoami' } }));
    assert.equal(search.structuredContent.items[0].readiness, 'connect_account');

    const result = await invoke(client, {});
    assert.equal(prompts.length, 1, 'one connect prompt');
    assert.equal(prompts[0].mode, 'url');
    assert.match(prompts[0].url, LINK);
    assert.notEqual(result.isError, true);
    assert.deepEqual(result.structuredContent, { sub: 'provider-user-1' });

    const accounts = (await db.pool.query('SELECT user_sub, state, is_default FROM connected_accounts')).rows;
    assert.deepEqual(accounts, [{ user_sub: 'user-a', state: 'active', is_default: true }]);
    const audit = (await db.pool.query("SELECT outcome, sub FROM audit_events WHERE outcome IN ('handoff_started', 'handoff_completed') ORDER BY id")).rows;
    assert.deepEqual(audit.map((row) => row.outcome), ['handoff_started', 'handoff_completed']);
    assert.equal(h.downstream.state.requests.filter((r) => r.method === 'tools/call').length, 1);
    await client.close();
  } finally {
    await h.close();
  }
}));

test('a client without URL elicitation gets an ordinary result with the link; the next call after connecting succeeds', { skip: dbSkip }, () => withTestDatabase(async (db) => {
  const h = await startHarness(db);
  try {
    const client = await mcpClient(h, 'user-a', { version: 'legacy', elicit: false });
    const first = await invoke(client, {});
    assert.equal(first.isError, false);
    assert.equal(first.structuredContent.status, 'connect_account');
    assert.equal(first.structuredContent.provider, 'fake');
    assert.equal(first.structuredContent.reconnect, false);
    assert.match(first.structuredContent.url, LINK);
    assert.match(first.content[0].text, LINK);
    assert.equal(h.downstream.state.requests.filter((r) => r.method === 'tools/call').length, 0, 'nothing reached the server');

    await completeLink(h, 'user-a', first.structuredContent.url, 'provider-user-1');
    const second = await invoke(client, {});
    assert.deepEqual(second.structuredContent, { sub: 'provider-user-1' });
    await client.close();
  } finally {
    await h.close();
  }
}));

test('a 2025 client that declared URL elicitation gets -32042 with GATEWAY_LEGACY_URL_ELICITATION=true, and the retry succeeds', { skip: dbSkip }, () => withTestDatabase(async (db) => {
  const h = await startHarness(db, { env: { GATEWAY_LEGACY_URL_ELICITATION: 'true' } });
  try {
    const client = await mcpClient(h, 'user-a', { version: 'legacy', elicit: true });
    const err = /** @type {any} */ (await invoke(client, {}).then(() => null, (e) => e));
    assert.ok(err instanceof ProtocolError, 'the call is refused with a protocol error');
    assert.equal(err.code, -32042);
    const [elicitation] = /** @type {any} */ (err.data).elicitations;
    assert.equal(elicitation.mode, 'url');
    assert.match(elicitation.url, LINK);

    await completeLink(h, 'user-a', elicitation.url, 'provider-user-1');
    const result = await invoke(client, {});
    assert.deepEqual(result.structuredContent, { sub: 'provider-user-1' });
    await client.close();
  } finally {
    await h.close();
  }
}));

test('several accounts with no default: select_account lists them, and an account id picks one', { skip: dbSkip }, () => withTestDatabase(async (db) => {
  const h = await startHarness(db);
  try {
    const client = await mcpClient(h, 'user-a', { version: 'legacy' });
    const first = await invoke(client, {});
    await completeLink(h, 'user-a', first.structuredContent.url, 'provider-user-1');
    // A second account for the same provider. Without a default, the gateway must ask.
    assert.deepEqual((await invoke(client, {})).structuredContent, { sub: 'provider-user-1' });
    await connectFromAccountPage(h, 'user-a', 'fake', 'provider-user-2');
    await db.pool.query('UPDATE connected_accounts SET is_default = false');

    const choice = await invoke(client, {});
    assert.equal(choice.structuredContent.status, 'select_account');
    assert.equal(choice.structuredContent.accounts.length, 2);
    const described = /** @type {any} */ (await client.callTool({ name: 'describe_capability', arguments: { id: 'loans.whoami' } }));
    assert.equal(described.structuredContent.readiness, 'select_account');
    assert.deepEqual(described.structuredContent.account.accounts.map((a) => a.label), choice.structuredContent.accounts.map((a) => a.label));

    const picked = choice.structuredContent.accounts.find((a) => a.label === 'provider-user-2@provider.test');
    const result = await invoke(client, { account: picked.id });
    assert.deepEqual(result.structuredContent, { sub: 'provider-user-2' });
    await client.close();
  } finally {
    await h.close();
  }
}));

test('an account argument must be the caller\'s own account of the server\'s provider; otherwise not_found, with no hand-off', { skip: dbSkip }, () => withTestDatabase(async (db) => {
  const h = await startHarness(db);
  try {
    await connectFromAccountPage(h, 'user-b', 'fake', 'provider-user-9');
    const bAccount = (await db.pool.query('SELECT id FROM connected_accounts WHERE user_sub = $1', ['user-b'])).rows[0].id;
    await connectFromAccountPage(h, 'user-a', 'other', 'provider-user-3');
    const otherProvider = (await db.pool.query("SELECT id FROM connected_accounts WHERE user_sub = 'user-a' AND provider_id = 'other'")).rows[0].id;
    const client = await mcpClient(h, 'user-a', { version: 'legacy' });

    for (const account of [bAccount, otherProvider, '7f3d1c2a-0000-4000-8000-000000000000']) {
      const result = await invoke(client, { account });
      assert.equal(result.isError, true, `refused for ${account}`);
      assert.equal(result.structuredContent.error, 'not_found');
    }
    assert.equal(h.downstream.state.requests.filter((r) => r.method === 'tools/call').length, 0);
    await client.close();
  } finally {
    await h.close();
  }
}));

test('a connect link opened signed out goes to sign-in and back; a malformed or unknown link is 404', { skip: dbSkip }, () => withTestDatabase(async (db) => {
  const h = await startHarness(db);
  try {
    const client = await mcpClient(h, 'user-a', { version: 'legacy' });
    const { structuredContent: { url } } = await invoke(client, {});
    const signedOut = await fetch(url, { redirect: 'manual' });
    assert.equal(signedOut.status, 200);
    const html = await signedOut.text();
    assert.match(html, /You are not signed in/);
    assert.ok(html.includes(`/auth/login?next=${encodeURIComponent(new URL(url).pathname + new URL(url).search)}`), 'sign-in returns to the link');
    assert.doesNotMatch(html, /name="pending"/, 'no form before sign-in');

    const session = await signIn(h, 'user-a');
    assert.equal((await fetch(`${h.base}/account/connect/fake?pending=not-a-uuid`, { redirect: 'manual', headers: { cookie: session } })).status, 404);
    assert.equal((await fetch(`${h.base}/account/connect/nope?pending=${new URL(url).searchParams.get('pending')}`, { redirect: 'manual', headers: { cookie: session } })).status, 404);
    await client.close();
  } finally {
    await h.close();
  }
}));

test('a link opened by another user is refused with 403 and stays unused; the owner can still connect', { skip: dbSkip }, () => withTestDatabase(async (db) => {
  const h = await startHarness(db);
  try {
    const client = await mcpClient(h, 'user-a', { version: 'legacy' });
    const { structuredContent: { url } } = await invoke(client, {});
    const intruder = await signIn(h, 'user-b');
    const page = await fetch(url, { redirect: 'manual', headers: { cookie: intruder } });
    assert.equal(page.status, 403);
    const pending = /pending=([0-9a-f-]{36})/.exec(url)[1];
    const post = await fetch(`${h.base}/account/connect/fake`, {
      method: 'POST', redirect: 'manual', headers: { cookie: intruder, 'content-type': FORM },
      body: new URLSearchParams({ csrf: 'x', pending }).toString(),
    });
    assert.equal(post.status, 403);
    assert.equal((await db.pool.query('SELECT used_at FROM pending_connections WHERE id = $1', [pending])).rows[0].used_at, null);
    assert.equal((await db.pool.query('SELECT count(*)::int AS n FROM connected_accounts')).rows[0].n, 0);

    await completeLink(h, 'user-a', url, 'provider-user-1');
    assert.deepEqual((await invoke(client, {})).structuredContent, { sub: 'provider-user-1' });
    await client.close();
  } finally {
    await h.close();
  }
}));

test('an expired link answers 410, and a used link answers 410 the second time', { skip: dbSkip }, () => withTestDatabase(async (db) => {
  const h = await startHarness(db);
  try {
    const client = await mcpClient(h, 'user-a', { version: 'legacy' });
    const used = (await invoke(client, {})).structuredContent.url;
    await completeLink(h, 'user-a', used, 'provider-user-1');
    const again = await fetch(used, { redirect: 'manual', headers: { cookie: await signIn(h, 'user-a') } });
    assert.equal(again.status, 410);

    // user-c has no account, so this call hands off and leaves a live link to expire.
    const other = await mcpClient(h, 'user-c', { version: 'legacy' });
    const expiring = (await invoke(other, {})).structuredContent.url;
    await db.pool.query("UPDATE pending_connections SET expires_at = now() - interval '1 second' WHERE used_at IS NULL");
    const expired = await fetch(expiring, { redirect: 'manual', headers: { cookie: await signIn(h, 'user-c') } });
    assert.equal(expired.status, 410);
    await client.close();
    await other.close();
  } finally {
    await h.close();
  }
}));

test('a rejected token is refreshed once and the call retried with the new token', { skip: dbSkip }, () => withTestDatabase(async (db) => {
  const h = await startHarness(db);
  try {
    const client = await mcpClient(h, 'user-a', { version: 'legacy' });
    await completeLink(h, 'user-a', (await invoke(client, {})).structuredContent.url, 'provider-user-1');
    h.downstream.state.rejectNext = 1;
    const result = await invoke(client, {});
    assert.deepEqual(result.structuredContent, { sub: 'provider-user-1' });
    assert.equal(h.provider.state.refreshCount, 1, 'one refresh');
    assert.equal(h.downstream.state.requests.filter((r) => r.method === 'tools/call').length, 2, 'the call was retried once');
    await client.close();
  } finally {
    await h.close();
  }
}));

test('a refused refresh marks the account reauthorization_required; the call hands off with reconnect', { skip: dbSkip }, () => withTestDatabase(async (db) => {
  const h = await startHarness(db);
  try {
    const client = await mcpClient(h, 'user-a', { version: 'legacy' });
    await completeLink(h, 'user-a', (await invoke(client, {})).structuredContent.url, 'provider-user-1');
    h.provider.state.refreshFailure = 'invalid_grant';
    h.downstream.state.rejectNext = 1;
    const result = await invoke(client, {});
    assert.equal(result.structuredContent.status, 'connect_account');
    assert.equal(result.structuredContent.reconnect, true);
    assert.equal((await db.pool.query('SELECT state FROM connected_accounts')).rows[0].state, 'reauthorization_required');
    await client.close();
  } finally {
    await h.close();
  }
}));

test('the audit rows of a hand-off hold ids and outcomes, never a link', { skip: dbSkip }, () => withTestDatabase(async (db) => {
  const h = await startHarness(db);
  try {
    const client = await mcpClient(h, 'user-a', { version: 'legacy' });
    const { structuredContent: { url } } = await invoke(client, {});
    await completeLink(h, 'user-a', url, 'provider-user-1');
    const rows = (await db.pool.query("SELECT outcome, sub, account_id, capability, server FROM audit_events WHERE outcome IN ('handoff_started', 'handoff_completed') ORDER BY id")).rows;
    assert.deepEqual(rows.map((r) => r.outcome), ['handoff_started', 'handoff_completed']);
    for (const row of rows) assert.ok(!JSON.stringify(row).includes('pending='), 'no link in the audit row');
    await client.close();
  } finally {
    await h.close();
  }
}));

test('expired pending connections are purged by the retention job; live ones are kept', { skip: dbSkip }, () => withTestDatabase(async (db) => {
  await db.users.upsertSignIn('user-a', 'a@example.test');
  await db.pending.insert(db.pool, { id: '11111111-1111-4111-8111-111111111111', userSub: 'user-a', providerId: 'fake', expiresAt: new Date(Date.now() - 60_000) });
  await db.pending.insert(db.pool, { id: '22222222-2222-4222-8222-222222222222', userSub: 'user-a', providerId: 'fake', expiresAt: new Date(Date.now() + 600_000) });
  const counts = await purgeExpired(db.pool, { retentionDays: 90 });
  assert.equal(counts.pendingConnections, 1);
  const left = (await db.pool.query('SELECT id FROM pending_connections')).rows.map((r) => r.id);
  assert.deepEqual(left, ['22222222-2222-4222-8222-222222222222']);
}));

test('a requiresAccount provider item: the hand-off names the item\'s provider, and the retry runs with that account', { skip: dbSkip }, () => withTestDatabase(async (db) => {
  const h = await startHarness(db, { capabilityProvider: true });
  try {
    const client = await mcpClient(h, 'user-a', { version: 'legacy' });
    const first = await invoke(client, { id: 'prov.loans.history', arguments: {} });
    assert.equal(first.structuredContent.status, 'connect_account');
    assert.equal(first.structuredContent.provider, 'library');
    assert.match(first.structuredContent.url, /\/account\/connect\/library\?pending=/);

    await completeLink(h, 'user-a', first.structuredContent.url, 'provider-user-7');
    const second = await invoke(client, { id: 'prov.loans.history', arguments: {} });
    assert.deepEqual(second.structuredContent, { sub: 'provider-user-7' });
    await client.close();
  } finally {
    await h.close();
  }
}));

test('the requestState is signed: a tampered value is refused, and it carries no token', async () => {
  const codec = createRequestStateCodec({ key: STATE_SECRET, ttlSeconds: 600 });
  const CTX = /** @type {any} */ ({});
  const state = await codec.mint({ pending: '11111111-1111-4111-8111-111111111111', capability: 'loans.whoami' }, CTX);
  const payload = JSON.parse(Buffer.from(state.split('.')[1], 'base64url').toString('utf8'));
  assert.ok(!JSON.stringify(payload).includes('access'), 'no token-like field');
  const verified = /** @type {any} */ (await codec.verify(state, CTX));
  assert.deepEqual(verified.p ?? verified, { pending: '11111111-1111-4111-8111-111111111111', capability: 'loans.whoami' });
  const [head, body, sig] = state.split('.');
  const forged = `${head}.${body.slice(0, -2)}${body.endsWith('A') ? 'B' : 'A'}.${sig}`;
  await assert.rejects(() => codec.verify(forged, CTX));
  const other = createRequestStateCodec({ key: 'o'.repeat(40), ttlSeconds: 600 });
  await assert.rejects(() => other.verify(state, CTX));
});
