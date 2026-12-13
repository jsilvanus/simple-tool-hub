import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryJtiStore, processLogoutToken, verifyLogoutToken, BACKCHANNEL_EVENT } from '../src/auth/backchannel.js';
import { createIssuerClient } from '../src/auth/issuer.js';
import { makeRsaKey, signJwt } from './fake-issuer.js';

const ISSUER = 'https://tunnus.example.test';
const CLIENT = 'gateway-browser';
const key = makeRsaKey('bc-key');
const other = makeRsaKey('bc-key'); // same kid, different key: a forged signature
const getKeys = async () => [key.jwk];
const nowSec = () => Math.floor(Date.now() / 1000);
let counter = 0;

/** A logout token that passes every check unless a test overrides a claim (null removes it). */
function logoutClaims(overrides = {}) {
  counter += 1;
  const claims = {
    iss: ISSUER,
    aud: CLIENT,
    sub: 'user-123',
    iat: nowSec(),
    jti: `jti-${counter}-${Math.random().toString(36).slice(2)}`,
    events: { [BACKCHANNEL_EVENT]: {} },
    ...overrides,
  };
  for (const [name, value] of Object.entries(claims)) if (value === null) delete claims[name];
  return claims;
}

async function rejectsWith(promise, message) {
  await assert.rejects(promise, (err) => {
    assert.equal(/** @type {any} */ (err).code, 'invalid_token');
    assert.equal(/** @type {any} */ (err).message, message);
    return true;
  });
}

const verify = (token) => verifyLogoutToken(token, { issuer: ISSUER, audience: CLIENT, getKeys });

test('a well-formed logout token from the issuer is accepted', async () => {
  const claims = await verify(signJwt(key, logoutClaims()));
  assert.equal(claims.sub, 'user-123');
  assert.equal(typeof claims.jti, 'string');
  // Tunnus sends no exp, so the jti is kept for iat + max age + skew.
  assert.ok(claims.expiresAt > nowSec());
});

test('a token signed by another key is refused (bad signature)', async () => {
  await rejectsWith(verify(signJwt(other, logoutClaims())), 'bad signature');
});

test('an unknown kid is refused after a JWKS refresh', async () => {
  const token = signJwt(makeRsaKey('unknown-kid'), logoutClaims());
  await rejectsWith(verify(token), 'unknown signing key');
});

test('HS256 is refused whatever the key (algorithm confusion)', async () => {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT', kid: 'bc-key' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(logoutClaims())).toString('base64url');
  await rejectsWith(verify(`${header}.${body}.AAAA`), 'unsupported alg');
});

test('a wrong audience is refused', async () => {
  await rejectsWith(verify(signJwt(key, logoutClaims({ aud: 'another-client' }))), 'wrong audience');
});

test('a wrong issuer is refused', async () => {
  await rejectsWith(verify(signJwt(key, logoutClaims({ iss: 'https://evil.example.test' }))), 'wrong issuer');
});

test('a token without the backchannel-logout event is refused', async () => {
  await rejectsWith(verify(signJwt(key, logoutClaims({ events: { 'https://tunnus.fi/event/mcp-revoke': {} } }))),
    'missing backchannel-logout event');
  await rejectsWith(verify(signJwt(key, logoutClaims({ events: null }))), 'missing backchannel-logout event');
  await rejectsWith(verify(signJwt(key, logoutClaims({ events: { [BACKCHANNEL_EVENT]: 'yes' } }))),
    'missing backchannel-logout event');
});

test('a token with a nonce is refused', async () => {
  await rejectsWith(verify(signJwt(key, logoutClaims({ nonce: 'abc' }))), 'nonce must not be present');
});

test('a token without iat is refused, and one issued in the future or too long ago', async () => {
  await rejectsWith(verify(signJwt(key, logoutClaims({ iat: null }))), 'missing iat');
  await rejectsWith(verify(signJwt(key, logoutClaims({ iat: nowSec() + 3600 }))), 'issued in the future');
  await rejectsWith(verify(signJwt(key, logoutClaims({ iat: nowSec() - 3600 }))), 'logout token too old');
});

test('an expired exp is refused; a future exp is accepted', async () => {
  await rejectsWith(verify(signJwt(key, logoutClaims({ exp: nowSec() - 600 }))), 'expired');
  const exp = nowSec() + 600;
  const claims = await verify(signJwt(key, logoutClaims({ exp })));
  assert.equal(claims.expiresAt, exp, 'the jti is kept until exp when the token has one');
});

test('sid without sub is refused: sessions are keyed by sub', async () => {
  await rejectsWith(verify(signJwt(key, logoutClaims({ sub: null, sid: 'session-1' }))), 'sub is required');
});

test('a token without a jti is refused', async () => {
  await rejectsWith(verify(signJwt(key, logoutClaims({ jti: null }))), 'missing jti');
});

test('processLogoutToken revokes sessions and drops group lookups once; a replay changes nothing', async () => {
  const jtis = createMemoryJtiStore();
  const revoked = [];
  const forgotten = [];
  const deps = {
    issuer: ISSUER,
    audience: CLIENT,
    getKeys,
    jtis,
    revokeSessions: async (sub) => { revoked.push(sub); return 2; },
    forgetSubject: (sub) => { forgotten.push(sub); return 1; },
  };
  const token = signJwt(key, logoutClaims({ sub: 'user-9' }));
  assert.deepEqual(await processLogoutToken({ ...deps, token }), { sub: 'user-9', revoked: 2, suspended: 0 });
  assert.deepEqual(revoked, ['user-9']);
  assert.deepEqual(forgotten, ['user-9']);

  await assert.rejects(processLogoutToken({ ...deps, token }), (err) => /** @type {any} */ (err).message === 'logout token already used');
  assert.deepEqual(revoked, ['user-9'], 'a replayed token must not revoke again');
  assert.deepEqual(forgotten, ['user-9']);
});

test('a rejected token revokes nothing and does not use up its jti', async () => {
  const jtis = createMemoryJtiStore();
  const revoked = [];
  const deps = {
    issuer: ISSUER,
    audience: CLIENT,
    getKeys,
    jtis,
    revokeSessions: async (sub) => { revoked.push(sub); return 0; },
    forgetSubject: () => 0,
  };
  const claims = logoutClaims({ nonce: 'x' });
  await assert.rejects(processLogoutToken({ ...deps, token: signJwt(key, claims) }));
  assert.deepEqual(revoked, []);
  await assert.rejects(processLogoutToken({ ...deps, token: undefined }), (err) => /** @type {any} */ (err).message === 'missing logout_token');
});

test('the issuer client drops only the cached group lookups of the given subject', async () => {
  const userinfoHits = new Map();
  const fetchImpl = async (url, init) => {
    if (String(url).endsWith('/.well-known/openid-configuration')) {
      return new Response(JSON.stringify({ issuer: ISSUER, jwks_uri: `${ISSUER}/jwks`, userinfo_endpoint: `${ISSUER}/userinfo` }));
    }
    const token = init.headers.authorization.replace(/^Bearer /, '');
    userinfoHits.set(token, (userinfoHits.get(token) ?? 0) + 1);
    const sub = token.startsWith('a') ? 'alice' : 'bob';
    return new Response(JSON.stringify({ sub, groups: ['gateway-users'] }));
  };
  const client = createIssuerClient({ issuer: ISSUER, fetchImpl });
  await client.groupsFor('alice-token', 'alice');
  await client.groupsFor('bob-token', 'bob');
  assert.equal(client.forgetSubject('alice'), 1);
  await client.groupsFor('alice-token', 'alice');
  await client.groupsFor('bob-token', 'bob');
  assert.equal(userinfoHits.get('alice-token'), 2, 'alice was looked up again');
  assert.equal(userinfoHits.get('bob-token'), 1, 'bob stayed cached');
});
