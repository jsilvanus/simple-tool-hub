// Browser login, sign-out and back-channel logout, end to end against a local fake issuer and a real
// database. Skipped with a visible reason unless TEST_DATABASE_URL is set.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { validateConfig } from '../src/config.js';
import { BACKCHANNEL_EVENT } from '../src/auth/backchannel.js';
import { dbSkip, withTestDatabase } from './helpers-db.js';
import { freePort, makeRsaKey, signJwt, startFakeOidcIssuer } from './fake-issuer.js';
import { rawConfig } from './helpers.js';

const CLIENT_ID = 'gateway-browser';
const CLIENT_SECRET = 'client-secret-for-tests-only';
const SESSION_SECRET = 's'.repeat(40);
const nowSec = () => Math.floor(Date.now() / 1000);

/** Starts the gateway with the browser login on, at a port chosen up front so the redirect URI is known. */
async function startGateway(db, issuer, { basePath = '' } = {}) {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const env = {
    SESSION_SECRET,
    OIDC_ISSUER: issuer.url,
    OIDC_CLIENT_ID: CLIENT_ID,
    OIDC_CLIENT_SECRET: CLIENT_SECRET,
    OIDC_REDIRECT_URI: `${origin}${basePath}/auth/callback`,
    GATEWAY_ALLOW_INSECURE_DOWNSTREAM: 'true',
    BASE_PATH: basePath,
  };
  const config = validateConfig(rawConfig(), { env: {} });
  const app = createApp({ config, env, db });
  const server = await new Promise((resolve) => {
    const s = app.listen(port, '127.0.0.1', () => resolve(s));
  });
  return {
    base: `${origin}${basePath}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** The `name=value` pair of one Set-Cookie header, or null when the response sets none with that name. */
function cookieFrom(res, name) {
  for (const line of res.headers.getSetCookie()) {
    if (line.startsWith(`${name}=`)) return line.split(';')[0];
  }
  return null;
}

/**
 * Runs the whole browser sign-in with the given identity and returns the session cookie.
 * Login sets the flow cookie, the issuer redirects to the callback with a code, and the callback
 * exchanges it (with PKCE and the nonce checked by openid-client).
 */
async function signIn(gw, issuer, identity) {
  issuer.state.identity = identity;
  const login = await fetch(`${gw.base}/auth/login`, { redirect: 'manual' });
  assert.equal(login.status, 302);
  const flowCookie = cookieFrom(login, 'gw_login');
  assert.ok(flowCookie, 'login sets the flow cookie');
  const authorize = await fetch(login.headers.get('location'), { redirect: 'manual' });
  const callback = await fetch(authorize.headers.get('location'), { redirect: 'manual', headers: { cookie: flowCookie } });
  assert.equal(callback.status, 302);
  assert.equal(callback.headers.get('location'), `${gw.base.replace(/^https?:\/\/[^/]+/, '')}/account`);
  return cookieFrom(callback, 'gw_session');
}

async function accountPage(gw, session) {
  return fetch(`${gw.base}/account`, { headers: session ? { cookie: session } : {} });
}

/** The CSRF token the account page embeds for this session. */
function csrfFrom(html) {
  return /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? null;
}

/** A logout token as Tunnus issues it: sub, aud, iss, iat, jti and the event; no exp, no nonce. */
function logoutToken(issuer, overrides = {}) {
  const claims = {
    iss: issuer.url,
    aud: CLIENT_ID,
    sub: 'user-b',
    iat: nowSec(),
    jti: `jti-${Math.random().toString(36).slice(2)}`,
    events: { [BACKCHANNEL_EVENT]: {} },
    ...overrides,
  };
  for (const [name, value] of Object.entries(claims)) if (value === null) delete claims[name];
  return issuer.sign(claims);
}

async function postBackchannel(gw, token) {
  const body = token === undefined ? '' : new URLSearchParams({ logout_token: token }).toString();
  return fetch(`${gw.base}/auth/backchannel-logout`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body,
  });
}

test('sign-in creates the user and a session; the account page shows the email; sign-out needs the CSRF token', { skip: dbSkip }, () => withTestDatabase(async (db) => {
  const issuer = await startFakeOidcIssuer({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  const gw = await startGateway(db, issuer);
  try {
    const signedOut = await accountPage(gw, null);
    assert.equal(signedOut.status, 200);
    assert.match(await signedOut.text(), /You are not signed in/);
    assert.match(signedOut.headers.get('content-security-policy'), /default-src 'none'/);
    assert.equal(signedOut.headers.get('cache-control'), 'no-store');

    const session = await signIn(gw, issuer, { sub: 'user-a', email: 'a@example.test' });
    const page = await accountPage(gw, session);
    const html = await page.text();
    assert.match(html, /a@example\.test/);
    const csrf = csrfFrom(html);
    assert.ok(csrf, 'the page carries a CSRF token');

    const { rows } = await db.pool.query('SELECT email, state FROM users WHERE sub = $1', ['user-a']);
    assert.deepEqual(rows, [{ email: 'a@example.test', state: 'active' }]);

    const noToken = await fetch(`${gw.base}/auth/logout`, { method: 'POST', redirect: 'manual', headers: { cookie: session, 'content-type': 'application/x-www-form-urlencoded' }, body: '' });
    assert.equal(noToken.status, 403, 'a sign-out without the token is refused');
    assert.match(await (await accountPage(gw, session)).text(), /a@example\.test/, 'still signed in');

    const out = await fetch(`${gw.base}/auth/logout`, {
      method: 'POST',
      redirect: 'manual',
      headers: { cookie: session, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf }).toString(),
    });
    assert.equal(out.status, 303);
    assert.match(await (await accountPage(gw, session)).text(), /You are not signed in/, 'the old cookie no longer works');
  } finally {
    await gw.close();
    await issuer.close();
  }
}));

test('the callback refuses a request without the flow cookie, and a state that does not match', { skip: dbSkip }, () => withTestDatabase(async (db) => {
  const issuer = await startFakeOidcIssuer({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  const gw = await startGateway(db, issuer);
  try {
    const bare = await fetch(`${gw.base}/auth/callback?code=x&state=y`, { redirect: 'manual' });
    assert.equal(bare.status, 400);

    const login = await fetch(`${gw.base}/auth/login`, { redirect: 'manual' });
    const flowCookie = cookieFrom(login, 'gw_login');
    const authorize = await fetch(login.headers.get('location'), { redirect: 'manual' });
    const tampered = new URL(authorize.headers.get('location'));
    tampered.searchParams.set('state', 'not-the-state');
    const mismatch = await fetch(tampered.href, { redirect: 'manual', headers: { cookie: flowCookie } });
    assert.equal(mismatch.status, 400);
    assert.match(await mismatch.text(), /could not be completed/);
    const { rows } = await db.pool.query('SELECT count(*)::int AS n FROM browser_sessions');
    assert.equal(rows[0].n, 0, 'no session was created');
  } finally {
    await gw.close();
    await issuer.close();
  }
}));

test('a disabled user cannot sign in', { skip: dbSkip }, () => withTestDatabase(async (db) => {
  const issuer = await startFakeOidcIssuer({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  const gw = await startGateway(db, issuer);
  try {
    await signIn(gw, issuer, { sub: 'user-d', email: 'd@example.test' });
    await db.pool.query(`UPDATE users SET state = 'disabled' WHERE sub = 'user-d'`);
    issuer.state.identity = { sub: 'user-d', email: 'd@example.test' };
    const login = await fetch(`${gw.base}/auth/login`, { redirect: 'manual' });
    const authorize = await fetch(login.headers.get('location'), { redirect: 'manual' });
    const callback = await fetch(authorize.headers.get('location'), { redirect: 'manual', headers: { cookie: cookieFrom(login, 'gw_login') } });
    assert.equal(callback.status, 403);
  } finally {
    await gw.close();
    await issuer.close();
  }
}));

test('the account page escapes the email claim', { skip: dbSkip }, () => withTestDatabase(async (db) => {
  const issuer = await startFakeOidcIssuer({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  const gw = await startGateway(db, issuer);
  try {
    const session = await signIn(gw, issuer, { sub: 'user-x', email: '<img src=x onerror=alert(1)>@example.test' });
    const html = await (await accountPage(gw, session)).text();
    assert.ok(!html.includes('<img src=x'));
    assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;@example.test'));
  } finally {
    await gw.close();
    await issuer.close();
  }
}));

test('back-channel logout drops the subject\'s sessions, keeps other users, and refuses bad tokens', { skip: dbSkip }, () => withTestDatabase(async (db) => {
  const issuer = await startFakeOidcIssuer({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  const gw = await startGateway(db, issuer);
  try {
    const bobLaptop = await signIn(gw, issuer, { sub: 'user-b', email: 'b@example.test' });
    const bobPhone = await signIn(gw, issuer, { sub: 'user-b', email: 'b@example.test' });
    const carol = await signIn(gw, issuer, { sub: 'user-c', email: 'c@example.test' });

    const forged = signJwt(makeRsaKey('test-key'), { iss: issuer.url, aud: CLIENT_ID, sub: 'user-b', iat: nowSec(), jti: 'forged-1', events: { [BACKCHANNEL_EVENT]: {} } });
    const badCases = [
      ['bad signature', forged],
      ['wrong audience', logoutToken(issuer, { aud: 'someone-else' })],
      ['missing event', logoutToken(issuer, { events: { 'https://tunnus.fi/event/mcp-revoke': {} } })],
      ['nonce present', logoutToken(issuer, { nonce: 'n' })],
      ['sid only', logoutToken(issuer, { sub: null, sid: 'session-9' })],
      ['no token', undefined],
    ];
    for (const [name, token] of badCases) {
      const res = await postBackchannel(gw, token);
      assert.equal(res.status, 400, `${name} is refused`);
      assert.equal(res.headers.get('cache-control'), 'no-store');
    }
    assert.match(await (await accountPage(gw, bobLaptop)).text(), /b@example\.test/, 'refused tokens revoke nothing');

    const token = logoutToken(issuer);
    const ok = await postBackchannel(gw, token);
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('cache-control'), 'no-store');
    assert.match(await (await accountPage(gw, bobLaptop)).text(), /You are not signed in/);
    assert.match(await (await accountPage(gw, bobPhone)).text(), /You are not signed in/);
    assert.match(await (await accountPage(gw, carol)).text(), /c@example\.test/, 'other users are untouched');

    const replay = await postBackchannel(gw, token);
    assert.equal(replay.status, 400, 'a replayed token is refused');
  } finally {
    await gw.close();
    await issuer.close();
  }
}));

test('a logout token from an issuer that is not ours is refused', { skip: dbSkip }, () => withTestDatabase(async (db) => {
  const issuer = await startFakeOidcIssuer({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  const gw = await startGateway(db, issuer);
  try {
    const session = await signIn(gw, issuer, { sub: 'user-e', email: 'e@example.test' });
    const res = await postBackchannel(gw, logoutToken(issuer, { iss: 'https://elsewhere.example.test', sub: 'user-e' }));
    assert.equal(res.status, 400);
    assert.match(await (await accountPage(gw, session)).text(), /e@example\.test/);
  } finally {
    await gw.close();
    await issuer.close();
  }
}));

test('the whole flow works under BASE_PATH, with redirects and cookies scoped to it', { skip: dbSkip }, () => withTestDatabase(async (db) => {
  const issuer = await startFakeOidcIssuer({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  const gw = await startGateway(db, issuer, { basePath: '/gateway' });
  try {
    const login = await fetch(`${gw.base}/auth/login`, { redirect: 'manual' });
    assert.match(login.headers.get('set-cookie'), /Path=\/gateway/);
    const session = await signIn(gw, issuer, { sub: 'user-f', email: 'f@example.test' });
    const html = await (await accountPage(gw, session)).text();
    assert.match(html, /action="\/gateway\/auth\/logout"/);
    const out = await fetch(`${gw.base}/auth/logout`, {
      method: 'POST', redirect: 'manual', headers: { cookie: session, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf: csrfFrom(html) }).toString(),
    });
    assert.equal(out.headers.get('location'), '/gateway/account');
  } finally {
    await gw.close();
    await issuer.close();
  }
}));
