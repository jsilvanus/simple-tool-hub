// Connected accounts over HTTP: the connect, callback, default and disconnect routes, the account page,
// back-channel suspension and reactivation at sign-in. A fake browser issuer (Tunnus stand-in) and a fake
// downstream provider run locally. Database tests are skipped unless TEST_DATABASE_URL is set.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { validateConfig } from '../src/config.js';
import { BACKCHANNEL_EVENT } from '../src/auth/backchannel.js';
import { dbSkip, withTestDatabase } from './helpers-db.js';
import { freePort, startFakeOidcIssuer } from './fake-issuer.js';
import { startFakeProvider } from './fake-provider.js';

const BROWSER_CLIENT = 'gateway-browser';
const BROWSER_SECRET = 'browser-client-secret-for-tests';
const PROVIDER_CLIENT = 'gateway-connect';
const PROVIDER_SECRET = 'provider-client-secret-for-tests';
const SESSION_SECRET = 's'.repeat(40);
const TOKEN_KEYS = `k1:${Buffer.alloc(32, 1).toString('base64')}`;
const nowSec = () => Math.floor(Date.now() / 1000);

const FORM = 'application/x-www-form-urlencoded';

/**
 * Starts the gateway with the browser login and the given providers. The port is picked first, so the
 * callback URL is known when the app is built.
 */
async function startGateway(db, { issuer, providers }) {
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
    GATEWAY_STATE_SECRET: 'z'.repeat(40),
    DATABASE_URL: 'postgres://unused.example.test/gw',
  };
  const config = validateConfig({ servers: [], providers }, { env });
  const app = createApp({ config, env, db });
  const server = await new Promise((resolve) => {
    const s = app.listen(port, '127.0.0.1', () => resolve(s));
  });
  return {
    base: origin,
    app,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

const discoveryProvider = (url) => ({
  id: 'fake',
  title: 'Fake provider',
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

/** Browser sign-in through the fake issuer. Returns the session cookie. */
async function signIn(gw, issuer, identity) {
  issuer.state.identity = identity;
  const login = await fetch(`${gw.base}/auth/login`, { redirect: 'manual' });
  const authorize = await fetch(login.headers.get('location'), { redirect: 'manual' });
  const callback = await fetch(authorize.headers.get('location'), { redirect: 'manual', headers: { cookie: cookieFrom(login, 'gw_login') } });
  assert.equal(callback.status, 302, 'sign-in completes');
  return cookieFrom(callback, 'gw_session');
}

async function accountPage(gw, session) {
  const res = await fetch(`${gw.base}/account`, { headers: { cookie: session } });
  return { res, html: await res.text() };
}

const csrfFrom = (html) => /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? null;

/** Starts a connection from the account page: returns the provider's authorization URL. */
async function startConnect(gw, session, csrf, providerId = 'fake') {
  const res = await fetch(`${gw.base}/account/connect/${providerId}`, {
    method: 'POST', redirect: 'manual', headers: { cookie: session, 'content-type': FORM }, body: new URLSearchParams({ csrf }).toString(),
  });
  return res;
}

/** The provider's consent step, then the callback to the gateway with the session. */
async function finishConnect(gw, session, authorizeUrl) {
  const provider = await fetch(authorizeUrl, { redirect: 'manual' });
  assert.equal(provider.status, 302);
  return fetch(provider.headers.get('location'), { redirect: 'manual', headers: session ? { cookie: session } : {} });
}

async function connectFlow(gw, session, csrf) {
  const start = await startConnect(gw, session, csrf);
  assert.equal(start.status, 303);
  return finishConnect(gw, session, start.headers.get('location'));
}

function logoutToken(issuer, overrides = {}) {
  return issuer.sign({
    iss: issuer.url,
    aud: BROWSER_CLIENT,
    sub: 'user-a',
    iat: nowSec(),
    jti: `jti-${Math.random().toString(36).slice(2)}`,
    events: { [BACKCHANNEL_EVENT]: {} },
    ...overrides,
  });
}

test('providers need a database, the token key ring, and the browser login: startup refuses otherwise', async () => {
  const settings = { PROVIDER_SECRET, GATEWAY_PUBLIC_URL: 'https://gw.example.test', GATEWAY_STATE_SECRET: 'z'.repeat(40) };
  const config = validateConfig({ servers: [], providers: [discoveryProvider('https://tunnus.example.test')] }, { env: { ...settings, DATABASE_URL: 'postgres://unused.example.test/gw' } });
  assert.throws(() => createApp({ config, env: settings }), /providers need DATABASE_URL/);
  // The stores are never used by these checks, which fail before anything is opened.
  const stub = /** @type {any} */ ({ pool: {} });
  assert.throws(() => createApp({ config, env: settings, db: stub }), /providers need GATEWAY_TOKEN_KEYS/);
  assert.throws(
    () => createApp({ config, env: { PROVIDER_SECRET, GATEWAY_TOKEN_KEYS: TOKEN_KEYS }, db: stub }),
    /need the browser login settings/,
  );
});

test('connecting needs a signed-in session and the page\'s CSRF token; unknown providers are 404', { skip: dbSkip }, () => withTestDatabase(async (db) => {
  const issuer = await startFakeOidcIssuer({ clientId: BROWSER_CLIENT, clientSecret: BROWSER_SECRET });
  const provider = await startFakeProvider({ clientId: PROVIDER_CLIENT, clientSecret: PROVIDER_SECRET });
  const gw = await startGateway(db, { issuer, providers: [discoveryProvider(provider.url)] });
  try {
    const session = await signIn(gw, issuer, { sub: 'user-a', email: 'a@example.test' });
    const { html } = await accountPage(gw, session);
    const csrf = csrfFrom(html);

    const anonymous = await fetch(`${gw.base}/account/connect/fake`, { method: 'POST', redirect: 'manual', headers: { 'content-type': FORM }, body: `csrf=${csrf}` });
    assert.equal(anonymous.status, 401);

    const noToken = await fetch(`${gw.base}/account/connect/fake`, { method: 'POST', redirect: 'manual', headers: { cookie: session, 'content-type': FORM }, body: '' });
    assert.equal(noToken.status, 403);
    assert.equal(provider.state.authorizeRequests.length, 0, 'nothing reached the provider');
    assert.equal((await db.pool.query('SELECT count(*)::int AS n FROM oauth_states')).rows[0].n, 0, 'no pending connection was stored');

    const unknown = await startConnect(gw, session, csrf, 'nope');
    assert.equal(unknown.status, 404);
  } finally {
    await gw.close();
    await issuer.close();
    await provider.close();
  }
}));

test('the account page lists the provider; a connection links the account to the signed-in user', { skip: dbSkip }, () => withTestDatabase(async (db) => {
  const issuer = await startFakeOidcIssuer({ clientId: BROWSER_CLIENT, clientSecret: BROWSER_SECRET });
  const provider = await startFakeProvider({ clientId: PROVIDER_CLIENT, clientSecret: PROVIDER_SECRET });
  const gw = await startGateway(db, { issuer, providers: [discoveryProvider(provider.url)] });
  try {
    const session = await signIn(gw, issuer, { sub: 'user-a', email: 'a@example.test' });
    const before = await accountPage(gw, session);
    assert.match(before.html, /Fake provider/);
    assert.match(before.html, /No account connected\./);
    assert.match(before.html, /action="\/account\/connect\/fake"/);
    assert.ok(before.res.headers.get('content-security-policy').includes(`form-action 'self' ${provider.url}`), 'the provider origin may receive the connect form');

    const start = await startConnect(gw, session, csrfFrom(before.html));
    const authorize = new URL(start.headers.get('location'));
    assert.equal(authorize.origin, provider.url);
    assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
    assert.ok(authorize.searchParams.get('nonce'), 'openid requested, so a nonce');
    assert.equal(authorize.searchParams.get('redirect_uri'), `${gw.base}/account/callback/fake`);
    assert.equal(authorize.searchParams.get('resource'), 'https://downstream.example.test/mcp');

    const back = await finishConnect(gw, session, start.headers.get('location'));
    assert.equal(back.status, 302);
    assert.equal(back.headers.get('location'), '/account');

    const row = (await db.pool.query('SELECT user_sub, account_label, state, is_default FROM connected_accounts')).rows;
    assert.deepEqual(row, [{ user_sub: 'user-a', account_label: 'member@provider.test', state: 'active', is_default: true }]);
    const after = await accountPage(gw, session);
    assert.match(after.html, /member@provider\.test/);
    assert.match(after.html, /Connected \(default\)/);
    assert.match(after.html, /Connect another account/);
    assert.match(after.html, /Disconnect/);
    assert.doesNotMatch(after.html, /Make default/, 'the default needs no "make default" button');
  } finally {
    await gw.close();
    await issuer.close();
    await provider.close();
  }
}));

test('a callback is accepted only for the user and browser session that started it', { skip: dbSkip }, () => withTestDatabase(async (db) => {
  const issuer = await startFakeOidcIssuer({ clientId: BROWSER_CLIENT, clientSecret: BROWSER_SECRET });
  const provider = await startFakeProvider({ clientId: PROVIDER_CLIENT, clientSecret: PROVIDER_SECRET });
  const gw = await startGateway(db, { issuer, providers: [discoveryProvider(provider.url)] });
  try {
    const aSession = await signIn(gw, issuer, { sub: 'user-a', email: 'a@example.test' });
    const bSession = await signIn(gw, issuer, { sub: 'user-b', email: 'b@example.test' });
    const aSecondSession = await signIn(gw, issuer, { sub: 'user-a', email: 'a@example.test' });
    const csrf = csrfFrom((await accountPage(gw, aSession)).html);

    const start = await startConnect(gw, aSession, csrf);
    const provided = await fetch(start.headers.get('location'), { redirect: 'manual' });
    const callback = provided.headers.get('location');

    const other = await fetch(callback, { redirect: 'manual', headers: { cookie: bSession } });
    assert.equal(other.status, 400, 'another user cannot complete it');
    assert.match(await other.text(), /could not be completed/);
    const otherSession = await fetch(callback, { redirect: 'manual', headers: { cookie: aSecondSession } });
    assert.equal(otherSession.status, 400, 'another browser session of the same user cannot complete it');
    assert.equal((await db.pool.query('SELECT count(*)::int AS n FROM connected_accounts')).rows[0].n, 0, 'nothing was stored');
    assert.equal(provider.state.tokenRequests.length, 0);

    const anonymous = await fetch(callback, { redirect: 'manual' });
    assert.equal(anonymous.status, 401);

    const owner = await fetch(callback, { redirect: 'manual', headers: { cookie: aSession } });
    assert.equal(owner.status, 302, 'the owner, in the session that started it, completes it');

    const replay = await fetch(callback, { redirect: 'manual', headers: { cookie: aSession } });
    assert.equal(replay.status, 400, 'a replayed callback is refused');
    assert.equal((await db.pool.query('SELECT count(*)::int AS n FROM connected_accounts')).rows[0].n, 1);
  } finally {
    await gw.close();
    await issuer.close();
    await provider.close();
  }
}));

test('default and disconnect are CSRF-protected and only reach the user\'s own accounts', { skip: dbSkip }, () => withTestDatabase(async (db) => {
  const issuer = await startFakeOidcIssuer({ clientId: BROWSER_CLIENT, clientSecret: BROWSER_SECRET });
  const provider = await startFakeProvider({ clientId: PROVIDER_CLIENT, clientSecret: PROVIDER_SECRET });
  const gw = await startGateway(db, { issuer, providers: [discoveryProvider(provider.url)] });
  try {
    const session = await signIn(gw, issuer, { sub: 'user-a', email: 'a@example.test' });
    const csrf = csrfFrom((await accountPage(gw, session)).html);
    await connectFlow(gw, session, csrf);
    provider.state.identity = { sub: 'provider-user-2', email: 'second@provider.test' };
    await connectFlow(gw, session, csrf);
    const rows = (await db.pool.query('SELECT id, account_label, is_default FROM connected_accounts ORDER BY created_at, id')).rows;
    const [first, second] = rows;
    assert.equal(second.is_default, false);

    const bSession = await signIn(gw, issuer, { sub: 'user-b', email: 'b@example.test' });
    const bCsrf = csrfFrom((await accountPage(gw, bSession)).html);
    const stranger = await fetch(`${gw.base}/account/accounts/${second.id}/default`, {
      method: 'POST', redirect: 'manual', headers: { cookie: bSession, 'content-type': FORM }, body: `csrf=${bCsrf}`,
    });
    assert.equal(stranger.status, 404, 'another user\'s account is not found');

    const noToken = await fetch(`${gw.base}/account/accounts/${second.id}/default`, {
      method: 'POST', redirect: 'manual', headers: { cookie: session, 'content-type': FORM }, body: '',
    });
    assert.equal(noToken.status, 403);

    const makeDefault = await fetch(`${gw.base}/account/accounts/${second.id}/default`, {
      method: 'POST', redirect: 'manual', headers: { cookie: session, 'content-type': FORM }, body: `csrf=${csrf}`,
    });
    assert.equal(makeDefault.status, 303);
    assert.deepEqual((await db.pool.query('SELECT id FROM connected_accounts WHERE is_default')).rows, [{ id: second.id }]);

    const malformed = await fetch(`${gw.base}/account/accounts/not-a-uuid/disconnect`, {
      method: 'POST', redirect: 'manual', headers: { cookie: session, 'content-type': FORM }, body: `csrf=${csrf}`,
    });
    assert.equal(malformed.status, 404);

    const disconnect = await fetch(`${gw.base}/account/accounts/${first.id}/disconnect`, {
      method: 'POST', redirect: 'manual', headers: { cookie: session, 'content-type': FORM }, body: `csrf=${csrf}`,
    });
    assert.equal(disconnect.status, 303);
    assert.deepEqual((await db.pool.query('SELECT account_label FROM connected_accounts')).rows, [{ account_label: 'second@provider.test' }]);
    assert.equal(provider.tokensFor('provider-user-1').length, 0, 'the removed account\'s token was revoked at the provider');
  } finally {
    await gw.close();
    await issuer.close();
    await provider.close();
  }
}));

test('an explicit-endpoint provider without openid labels the account from userinfo and sends no PKCE when disabled', { skip: dbSkip }, () => withTestDatabase(async (db) => {
  const issuer = await startFakeOidcIssuer({ clientId: BROWSER_CLIENT, clientSecret: BROWSER_SECRET });
  const provider = await startFakeProvider({ clientId: PROVIDER_CLIENT, clientSecret: PROVIDER_SECRET });
  const explicit = {
    id: 'plain',
    title: 'Plain OAuth',
    authorizationEndpoint: `${provider.url}/authorize`,
    tokenEndpoint: `${provider.url}/token`,
    revocationEndpoint: `${provider.url}/revoke`,
    userinfoEndpoint: `${provider.url}/userinfo`,
    clientId: PROVIDER_CLIENT,
    clientSecretEnv: 'PROVIDER_SECRET',
    scopes: ['email'],
    usePkce: false,
  };
  const gw = await startGateway(db, { issuer, providers: [explicit] });
  try {
    const session = await signIn(gw, issuer, { sub: 'user-a', email: 'a@example.test' });
    const csrf = csrfFrom((await accountPage(gw, session)).html);
    const start = await startConnect(gw, session, csrf, 'plain');
    const authorize = new URL(start.headers.get('location'));
    assert.equal(authorize.searchParams.get('code_challenge'), null, 'PKCE is off for this provider');
    assert.equal(authorize.searchParams.get('nonce'), null, 'no nonce without openid');
    const back = await finishConnect(gw, session, start.headers.get('location'));
    assert.equal(back.status, 302);

    const rows = (await db.pool.query("SELECT provider_id, provider_subject, account_label FROM connected_accounts")).rows;
    assert.deepEqual(rows, [{ provider_id: 'plain', provider_subject: 'provider-user-1', account_label: 'member@provider.test' }]);
  } finally {
    await gw.close();
    await issuer.close();
    await provider.close();
  }
}));

test('a back-channel logout suspends the subject\'s accounts; the next browser sign-in reactivates them', { skip: dbSkip }, () => withTestDatabase(async (db) => {
  const issuer = await startFakeOidcIssuer({ clientId: BROWSER_CLIENT, clientSecret: BROWSER_SECRET });
  const provider = await startFakeProvider({ clientId: PROVIDER_CLIENT, clientSecret: PROVIDER_SECRET });
  const gw = await startGateway(db, { issuer, providers: [discoveryProvider(provider.url)] });
  try {
    const session = await signIn(gw, issuer, { sub: 'user-a', email: 'a@example.test' });
    const csrf = csrfFrom((await accountPage(gw, session)).html);
    await connectFlow(gw, session, csrf);

    const logout = await fetch(`${gw.base}/auth/backchannel-logout`, {
      method: 'POST', headers: { 'content-type': FORM }, body: new URLSearchParams({ logout_token: logoutToken(issuer) }).toString(),
    });
    assert.equal(logout.status, 200);
    assert.equal((await db.pool.query('SELECT state FROM connected_accounts')).rows[0].state, 'suspended', 'suspended, not deleted');
    assert.equal((await db.pool.query('SELECT count(*)::int AS n FROM connected_accounts')).rows[0].n, 1);

    const page = await accountPage(gw, session);
    assert.match(page.html, /You are not signed in/, 'the browser session is gone too');

    const again = await signIn(gw, issuer, { sub: 'user-a', email: 'a@example.test' });
    assert.equal((await db.pool.query('SELECT state FROM connected_accounts')).rows[0].state, 'active', 'a sign-in reactivates');
    assert.match((await accountPage(gw, again)).html, /Connected \(default\)/);
    const audit = await db.pool.query("SELECT outcome FROM audit_events WHERE outcome IN ('suspend', 'reactivate') ORDER BY id");
    assert.deepEqual(audit.rows.map((r) => r.outcome), ['suspend', 'reactivate']);
  } finally {
    await gw.close();
    await issuer.close();
    await provider.close();
  }
}));
