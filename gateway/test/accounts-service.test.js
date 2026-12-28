// Connected accounts through the service, against a fake downstream OAuth provider and a real database.
// Skipped with a visible reason unless TEST_DATABASE_URL is set.
import test from 'node:test';
import assert from 'node:assert/strict';
import { validateConfig } from '../src/config.js';
import { createConnectedAccounts } from '../src/accounts/service.js';
import { accountReadiness, aiVisibleAccounts } from '../src/accounts/readiness.js';
import { AccountError } from '../src/accounts/errors.js';
import { createCipher, kidOf, parseKeyRing } from '../src/accounts/crypto.js';
import { rekeyAll } from '../src/accounts/rekey.js';
import { dbSkip, withTestDatabase } from './helpers-db.js';
import { startFakeProvider } from './fake-provider.js';

const SECRET = 'provider-client-secret-for-tests';
const CLIENT_ID = 'gateway-connect';
const silent = { info() {}, warn() {}, error() {} };
const keyOf = (byte) => Buffer.alloc(32, byte).toString('base64');

/** Provider, config, cipher and service over the given database. */
async function setup(db, { ring = `k1:${keyOf(1)}`, extraProvider = {} } = {}) {
  const provider = await startFakeProvider({ clientId: CLIENT_ID, clientSecret: SECRET });
  const env = {
    PROVIDER_SECRET: SECRET, GATEWAY_ALLOW_INSECURE_DOWNSTREAM: 'true',
    DATABASE_URL: 'postgres://unused.example.test/gw', GATEWAY_PUBLIC_URL: 'https://gw.example.test', GATEWAY_STATE_SECRET: 'z'.repeat(40),
  };
  const providers = validateConfig({
    servers: [],
    providers: [{
      id: 'fake',
      title: 'Fake provider',
      issuer: provider.url,
      clientId: CLIENT_ID,
      clientSecretEnv: 'PROVIDER_SECRET',
      scopes: ['openid', 'email', 'offline_access'],
      resource: 'https://downstream.example.test/mcp',
      ...extraProvider,
    }],
  }, { env }).providers;
  const cipher = createCipher(parseKeyRing(ring));
  const service = createConnectedAccounts({
    db, providers, cipher, env, publicOrigin: 'https://gw.example.test', basePath: '', logger: silent,
  });
  return { provider, providers, env, cipher, service };
}

async function addUser(db, sub) {
  await db.users.upsertSignIn(sub, `${sub}@example.test`);
}

/** Runs a full connection through the service: start, the provider's redirect, then completion. */
async function connect(service, { sub, sessionId = 'session-1', providerId = 'fake' }) {
  const { url } = await service.beginConnect({ sub, sessionId, providerId });
  const redirect = await fetch(url, { redirect: 'manual' });
  assert.equal(redirect.status, 302, 'the provider redirects back with a code');
  return service.completeConnect({ sub, sessionId, providerId, currentUrl: new URL(redirect.headers.get('location')) });
}

async function accountRow(db, id) {
  const { rows } = await db.pool.query('SELECT * FROM connected_accounts WHERE id = $1', [id]);
  return rows[0];
}

async function expireToken(db, id) {
  await db.pool.query("UPDATE connected_accounts SET token_expires_at = now() - interval '1 minute' WHERE id = $1", [id]);
}

test('a connection stores an encrypted token, labels the account from the ID token, and is the default', { skip: dbSkip }, () => withTestDatabase(async (db) => {
  await addUser(db, 'user-a');
  const { provider, service } = await setup(db);
  try {
    const { accountId, reconnected } = await connect(service, { sub: 'user-a' });
    assert.equal(reconnected, false);

    const row = await accountRow(db, accountId);
    assert.equal(row.user_sub, 'user-a');
    assert.equal(row.account_label, 'member@provider.test', 'the label comes from the email claim');
    assert.equal(row.provider_subject, 'provider-user-1');
    assert.equal(row.is_default, true);
    assert.equal(row.state, 'active');
    assert.equal(row.token_kid, 'k1');
    assert.ok(row.token_expires_at instanceof Date);
    const access = await service.getAccessToken(accountId, 'user-a');
    assert.ok(!row.token_ciphertext.toString('utf8').includes(access), 'no plaintext token in the row');
    assert.equal(provider.tokensFor('provider-user-1').length, 1);

    const sent = provider.state.authorizeRequests.at(-1);
    assert.equal(sent.code_challenge_method, 'S256', 'PKCE S256 was used');
    assert.ok(sent.nonce, 'a nonce was sent because openid was requested');
    assert.deepEqual(provider.state.authorizeRequests.at(-1).resource, 'https://downstream.example.test/mcp', 'the resource indicator was sent');
    const tokenRequest = provider.state.tokenRequests.at(-1);
    assert.ok(tokenRequest.code_verifier, 'the verifier was sent with the code');
    assert.equal(tokenRequest.resource, 'https://downstream.example.test/mcp');

    const { rows } = await db.pool.query('SELECT outcome, account_id, sub, capability, server FROM audit_events ORDER BY id');
    assert.deepEqual(rows.map((r) => r.outcome), ['connect']);
    assert.equal(rows[0].account_id, accountId);
    assert.equal(rows[0].sub, 'user-a');
    assert.equal(rows[0].capability, null);
  } finally {
    await provider.close();
  }
}));

test('the second account of a provider is not the default, and making it default moves the flag', { skip: dbSkip }, () => withTestDatabase(async (db) => {
  await addUser(db, 'user-a');
  const { provider, service } = await setup(db);
  try {
    const first = await connect(service, { sub: 'user-a', sessionId: 's1' });
    provider.state.identity = { sub: 'provider-user-2', email: 'second@provider.test' };
    const second = await connect(service, { sub: 'user-a', sessionId: 's2' });
    assert.equal((await accountRow(db, second.accountId)).is_default, false);
    await service.setDefault({ sub: 'user-a', accountId: second.accountId });
    assert.equal((await accountRow(db, first.accountId)).is_default, false);
    assert.equal((await accountRow(db, second.accountId)).is_default, true);
    const list = await service.listForUser('user-a');
    assert.deepEqual(list.map((a) => [a.label, a.isDefault]), [['member@provider.test', false], ['second@provider.test', true]]);
    await assert.rejects(service.setDefault({ sub: 'user-b', accountId: second.accountId }), (err) => err instanceof AccountError && err.code === 'not_found');
  } finally {
    await provider.close();
  }
}));

test('the state is bound to the user and the browser session, and is single use and short-lived', { skip: dbSkip }, () => withTestDatabase(async (db) => {
  await addUser(db, 'user-a');
  await addUser(db, 'user-b');
  const { provider, service } = await setup(db);
  try {
    const { url } = await service.beginConnect({ sub: 'user-a', sessionId: 'session-a', providerId: 'fake' });
    const redirect = await fetch(url, { redirect: 'manual' });
    const callback = new URL(redirect.headers.get('location'));
    const stored = await db.pool.query('SELECT count(*)::int AS n FROM connected_accounts');
    assert.equal(stored.rows[0].n, 0);

    const rejected = (sub, sessionId) => service.completeConnect({ sub, sessionId, providerId: 'fake', currentUrl: callback })
      .then(() => 'accepted', (err) => /** @type {any} */ (err).code);
    assert.equal(await rejected('user-b', 'session-a'), 'state_rejected', 'another user cannot use the state');
    assert.equal(await rejected('user-a', 'session-other'), 'state_rejected', 'another browser session cannot use it');
    assert.equal(await rejected('user-a', 'session-a'), 'accepted', 'the owner, in the same session, can');
    assert.equal(await rejected('user-a', 'session-a'), 'state_rejected', 'a replayed state is refused');

    const second = await service.beginConnect({ sub: 'user-a', sessionId: 'session-a', providerId: 'fake' });
    await db.pool.query("UPDATE oauth_states SET expires_at = now() - interval '1 second' WHERE user_sub = 'user-a' AND used_at IS NULL");
    const expiredRedirect = await fetch(second.url, { redirect: 'manual' });
    const expired = new URL(expiredRedirect.headers.get('location'));
    await assert.rejects(
      service.completeConnect({ sub: 'user-a', sessionId: 'session-a', providerId: 'fake', currentUrl: expired }),
      (err) => /** @type {any} */ (err).code === 'state_rejected',
      'an expired state is refused',
    );
    await assert.rejects(
      service.completeConnect({ sub: 'user-a', sessionId: 'session-a', providerId: 'fake', currentUrl: new URL('https://gw.example.test/account/callback/fake?state=nope-nope-nope-nope&code=x') }),
      (err) => /** @type {any} */ (err).code === 'state_rejected',
      'an unknown state is refused',
    );
    assert.equal(provider.state.tokenRequests.length, 1, 'only the valid callback reached the token endpoint');
  } finally {
    await provider.close();
  }
}));

test('an expired access token is refreshed on demand, with the resource, and stored', { skip: dbSkip }, () => withTestDatabase(async (db) => {
  await addUser(db, 'user-a');
  const { provider, service } = await setup(db);
  try {
    const { accountId } = await connect(service, { sub: 'user-a' });
    const before = await service.getAccessToken(accountId, 'user-a');
    assert.equal(provider.state.refreshCount, 0, 'a fresh token is not refreshed');
    await expireToken(db, accountId);
    const after = await service.getAccessToken(accountId, 'user-a');
    assert.equal(provider.state.refreshCount, 1);
    assert.notEqual(after, before);
    assert.equal(provider.state.tokenRequests.at(-1).grant_type, 'refresh_token');
    assert.equal(provider.state.tokenRequests.at(-1).resource, 'https://downstream.example.test/mcp');
    assert.equal(await service.getAccessToken(accountId, 'user-a'), after, 'the new token is stored');
    assert.equal(provider.state.refreshCount, 1);
  } finally {
    await provider.close();
  }
}));

test('a rejected refresh token marks the account reauthorization_required; a transient failure does not', { skip: dbSkip }, () => withTestDatabase(async (db) => {
  await addUser(db, 'user-a');
  const { provider, service } = await setup(db);
  try {
    const { accountId } = await connect(service, { sub: 'user-a' });
    await expireToken(db, accountId);

    provider.state.refreshFailure = 'server_error';
    await assert.rejects(service.getAccessToken(accountId, 'user-a'), (err) => /** @type {any} */ (err).code === 'refresh_failed');
    assert.equal((await accountRow(db, accountId)).state, 'active', 'a server error leaves the account active');

    provider.state.refreshFailure = 'invalid_grant';
    await assert.rejects(service.getAccessToken(accountId, 'user-a'), (err) => /** @type {any} */ (err).code === 'reauthorization_required');
    assert.equal((await accountRow(db, accountId)).state, 'reauthorization_required');
    const calls = provider.state.refreshCount;
    await assert.rejects(service.getAccessToken(accountId, 'user-a'), (err) => /** @type {any} */ (err).code === 'reauthorization_required');
    assert.equal(provider.state.refreshCount, calls, 'no refresh is attempted once the account needs reauthorization');

    const audit = await db.pool.query("SELECT outcome, error_class FROM audit_events WHERE outcome = 'refresh_failed' ORDER BY id");
    assert.equal(audit.rows.length, 2);
    assert.equal(audit.rows[1].error_class, 'invalid_grant', 'the rejection is recorded with its class');
    assert.ok(audit.rows[0].error_class && audit.rows[0].error_class !== 'invalid_grant', 'the transient failure has its own class');

    provider.state.refreshFailure = null;
    const again = await connect(service, { sub: 'user-a', sessionId: 'session-2' });
    assert.equal(again.accountId, accountId, 'reconnecting the same provider account reuses the row');
    assert.equal(again.reconnected, true);
    assert.equal((await accountRow(db, accountId)).state, 'active');
  } finally {
    await provider.close();
  }
}));

test('concurrent token requests on one expired account refresh it once', { skip: dbSkip }, () => withTestDatabase(async (db) => {
  await addUser(db, 'user-a');
  const { provider, service } = await setup(db);
  try {
    const { accountId } = await connect(service, { sub: 'user-a' });
    await expireToken(db, accountId);
    provider.state.refreshDelayMs = 150;
    const tokens = await Promise.all(Array.from({ length: 6 }, () => service.getAccessToken(accountId, 'user-a')));
    assert.equal(provider.state.refreshCount, 1, 'one refresh for six callers');
    assert.equal(new Set(tokens).size, 1, 'every caller got the same new token');
  } finally {
    await provider.close();
  }
}));

test('a suspended account never returns a token; a sign-in reactivates it', { skip: dbSkip }, () => withTestDatabase(async (db) => {
  await addUser(db, 'user-a');
  const { provider, service } = await setup(db);
  try {
    const { accountId } = await connect(service, { sub: 'user-a' });
    assert.equal(await service.suspendSubject('user-a'), 1);
    assert.equal(await service.suspendSubject('user-a'), 0, 'only active accounts are suspended');
    await expireToken(db, accountId);
    const refreshes = provider.state.refreshCount;
    await assert.rejects(service.getAccessToken(accountId, 'user-a'), (err) => /** @type {any} */ (err).code === 'suspended');
    assert.equal(provider.state.refreshCount, refreshes, 'a suspended account is not refreshed either');
    assert.equal((await accountRow(db, accountId)).state, 'suspended', 'the row is kept');

    assert.equal(await service.reactivateSubject('user-a'), 1);
    assert.ok(await service.getAccessToken(accountId, 'user-a'));
    const audit = await db.pool.query("SELECT outcome FROM audit_events WHERE outcome IN ('suspend','reactivate') ORDER BY id");
    assert.deepEqual(audit.rows.map((r) => r.outcome), ['suspend', 'reactivate']);
  } finally {
    await provider.close();
  }
}));

test('disconnect deletes the row, revokes the tokens at the provider, and hands the default to the next account', { skip: dbSkip }, () => withTestDatabase(async (db) => {
  await addUser(db, 'user-a');
  const { provider, service } = await setup(db);
  try {
    const first = await connect(service, { sub: 'user-a', sessionId: 's1' });
    provider.state.identity = { sub: 'provider-user-2', email: 'second@provider.test' };
    const second = await connect(service, { sub: 'user-a', sessionId: 's2' });
    const refreshBefore = provider.tokensFor('provider-user-1');
    assert.equal(refreshBefore.length, 1);

    await service.disconnect({ sub: 'user-a', accountId: first.accountId });
    assert.equal(await accountRow(db, first.accountId), undefined, 'the row is gone');
    assert.equal((await accountRow(db, second.accountId)).is_default, true, 'the remaining account is now the default');
    assert.deepEqual(provider.tokensFor('provider-user-1'), [], 'the refresh token was revoked');
    const hints = provider.state.revocations.map((r) => r.hint);
    assert.deepEqual(hints, ['refresh_token', 'access_token']);
    assert.equal(provider.state.revocations[0].token, refreshBefore[0]);

    await assert.rejects(service.disconnect({ sub: 'user-a', accountId: first.accountId }), (err) => /** @type {any} */ (err).code === 'not_found');
    await assert.rejects(service.disconnect({ sub: 'user-b', accountId: second.accountId }), (err) => /** @type {any} */ (err).code === 'not_found');
    const audit = await db.pool.query("SELECT outcome FROM audit_events WHERE outcome = 'disconnect'");
    assert.equal(audit.rows.length, 1);
  } finally {
    await provider.close();
  }
}));

test('a rejected token response never gives the caller a token, and no row is written', { skip: dbSkip }, () => withTestDatabase(async (db) => {
  await addUser(db, 'user-a');
  const { provider, service } = await setup(db);
  try {
    const { url } = await service.beginConnect({ sub: 'user-a', sessionId: 's1', providerId: 'fake' });
    const redirect = await fetch(url, { redirect: 'manual' });
    const callback = new URL(redirect.headers.get('location'));
    callback.searchParams.set('code', 'not-a-real-code');
    await assert.rejects(
      service.completeConnect({ sub: 'user-a', sessionId: 's1', providerId: 'fake', currentUrl: callback }),
      (err) => /** @type {any} */ (err).code === 'exchange_failed',
    );
    assert.equal((await db.pool.query('SELECT count(*)::int AS n FROM connected_accounts')).rows[0].n, 0);
  } finally {
    await provider.close();
  }
}));

test('rekey moves every token and pending verifier to the active key, and a second run changes nothing', { skip: dbSkip }, () => withTestDatabase(async (db) => {
  await addUser(db, 'user-a');
  const { provider, providers, env, service } = await setup(db);
  try {
    const { accountId } = await connect(service, { sub: 'user-a' });
    await service.beginConnect({ sub: 'user-a', sessionId: 'pending', providerId: 'fake' });

    const rotated = createCipher(parseKeyRing(`k2:${keyOf(2)},k1:${keyOf(1)}`));
    assert.deepEqual(await rekeyAll({ pool: db.pool, cipher: rotated }), { accounts: 1, pendingStates: 1 });
    assert.equal((await accountRow(db, accountId)).token_kid, 'k2');
    const pendingBlob = (await db.pool.query('SELECT code_verifier FROM oauth_states WHERE code_verifier IS NOT NULL')).rows[0].code_verifier;
    assert.equal(kidOf(pendingBlob), 'k2');

    // With only the new key in the ring, the stored token still decrypts: nothing depends on k1 any more.
    const onlyNew = createConnectedAccounts({
      db, providers, cipher: createCipher(parseKeyRing(`k2:${keyOf(2)}`)), env, publicOrigin: 'https://gw.example.test', basePath: '', logger: silent,
    });
    await expireToken(db, accountId);
    assert.ok(await onlyNew.getAccessToken(accountId, 'user-a'), 'the token decrypts under the new key alone');

    assert.deepEqual(await rekeyAll({ pool: db.pool, cipher: rotated }), { accounts: 0, pendingStates: 0 }, 'a second run has nothing to do');
  } finally {
    await provider.close();
  }
}));

test('an agent connection stores is_agent and labels the account with the agent name, not its subject id', { skip: dbSkip }, () => withTestDatabase(async (db) => {
  await addUser(db, 'user-a');
  const { provider, service } = await setup(db, { extraProvider: { scopes: ['openid', 'profile', 'offline_access'] } });
  try {
    provider.state.identity = { sub: 'agent-7', email: null, extraClaims: { account_type: 'agent', name: 'Kanttori-agentti' } };
    const { accountId } = await connect(service, { sub: 'user-a' });
    const row = await accountRow(db, accountId);
    assert.equal(row.is_agent, true);
    assert.equal(row.account_label, 'Kanttori-agentti');
    assert.equal(row.provider_subject, 'agent-7');
  } finally {
    await provider.close();
  }
}));

test('while an agent exists for a provider, the person\'s own account is hidden; a rejected agent refresh asks to reconnect, never falls back', { skip: dbSkip }, () => withTestDatabase(async (db) => {
  await addUser(db, 'user-a');
  const { provider, service } = await setup(db, { extraProvider: { scopes: ['openid', 'email', 'profile', 'offline_access'] } });
  try {
    const own = await connect(service, { sub: 'user-a' });
    provider.state.identity = { sub: 'agent-7', email: null, extraClaims: { account_type: 'agent', name: 'Kanttori-agentti' } };
    const agent = await connect(service, { sub: 'user-a', sessionId: 'session-2' });
    const rows = await service.listForUser('user-a');
    const ownRow = rows.find((r) => r.id === own.accountId);
    const agentRow = rows.find((r) => r.id === agent.accountId);
    assert.equal(ownRow.isAgent, false);
    assert.equal(agentRow.isAgent, true);
    const ready = (accounts) => accountReadiness({ providerId: 'fake', accounts, serverUp: true, providerKnown: true, signedIn: true });
    assert.deepEqual(aiVisibleAccounts(rows).map((r) => r.id), [agent.accountId]);
    assert.equal(ready(rows).readiness, 'ready');
    assert.deepEqual(ready(rows).accounts.map((a) => a.id), [agent.accountId]);

    // The agent's refresh token is rejected: the agent becomes reauthorization_required.
    await db.pool.query("UPDATE connected_accounts SET state = 'reauthorization_required' WHERE id = $1", [agent.accountId]);
    const after = await service.listForUser('user-a');
    assert.equal(ready(after).readiness, 'connect_account');
    assert.equal(ready(after).reconnect, true);
    assert.deepEqual(ready(after).accounts, [], 'the own account is not offered');
  } finally {
    await provider.close();
  }
}));
