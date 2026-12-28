// Readiness of a connected-account capability, per user (docs/mcp-gateway-plan.md section 8). Pure: no database.
import test from 'node:test';
import assert from 'node:assert/strict';
import { accountReadiness, aiVisibleAccounts } from '../src/accounts/readiness.js';

const row = (id, state = 'active', isDefault = false, providerId = 'library') => ({ id, providerId, label: `${id}@x.test`, state, isDefault });
const up = { providerId: 'library', serverUp: true, providerKnown: true, signedIn: true };

test('no account for the provider: connect_account, and no reconnect hint', () => {
  assert.deepEqual(accountReadiness({ ...up, accounts: [] }), { readiness: 'connect_account', accounts: [], reconnect: false });
  // An account of another provider does not count.
  assert.equal(accountReadiness({ ...up, accounts: [row('a', 'active', true, 'other')] }).readiness, 'connect_account');
});

test('one usable account is ready, default or not', () => {
  const result = accountReadiness({ ...up, accounts: [row('a')] });
  assert.equal(result.readiness, 'ready');
  assert.deepEqual(result.accounts, [{ id: 'a', label: 'a@x.test' }]);
});

test('several usable accounts: ready with a default, select_account without one', () => {
  assert.equal(accountReadiness({ ...up, accounts: [row('a', 'active', true), row('b')] }).readiness, 'ready');
  const choice = accountReadiness({ ...up, accounts: [row('a'), row('b')] });
  assert.equal(choice.readiness, 'select_account');
  assert.deepEqual(choice.accounts.map((a) => a.id), ['a', 'b']);
});

test('a suspended or reauthorization_required account is not usable: connect_account, with the reconnect hint', () => {
  for (const state of ['suspended', 'reauthorization_required']) {
    const result = accountReadiness({ ...up, accounts: [row('a', state, true)] });
    assert.equal(result.readiness, 'connect_account', state);
    assert.equal(result.reconnect, true, state);
    assert.deepEqual(result.accounts, [], state);
  }
});

test('a suspended account beside a usable one leaves the usable one in charge, and hints at reconnecting', () => {
  const result = accountReadiness({ ...up, accounts: [row('a'), row('b', 'suspended')] });
  assert.equal(result.readiness, 'ready');
  assert.equal(result.reconnect, true);
  assert.deepEqual(result.accounts.map((a) => a.id), ['a']);
});

test('unavailable when the server is down, the provider is unknown, or nobody is signed in', () => {
  const accounts = [row('a')];
  assert.equal(accountReadiness({ ...up, serverUp: false, accounts }).readiness, 'unavailable');
  assert.equal(accountReadiness({ ...up, providerKnown: false, accounts }).readiness, 'unavailable');
  assert.equal(accountReadiness({ ...up, signedIn: false, accounts }).readiness, 'unavailable');
});

const agentRow = (id, state = 'active', isDefault = false, providerId = 'library') => ({ ...row(id, state, isDefault, providerId), isAgent: true });

test('an active agent account hides the person\'s own accounts of the same provider from the AI', () => {
  const rows = [row('own', 'active', true), agentRow('agent')];
  assert.deepEqual(aiVisibleAccounts(rows).map((a) => a.id), ['agent']);
  const result = accountReadiness({ ...up, accounts: rows });
  assert.equal(result.readiness, 'ready');
  assert.deepEqual(result.accounts, [{ id: 'agent', label: 'agent@x.test' }]);
});

test('a suspended or reauthorization_required agent still hides the person\'s own account, and asks to reconnect', () => {
  for (const state of ['suspended', 'reauthorization_required']) {
    const rows = [row('own', 'active', true), agentRow('agent', state, true)];
    assert.deepEqual(aiVisibleAccounts(rows).map((a) => a.id), ['agent'], state);
    const result = accountReadiness({ ...up, accounts: rows });
    assert.equal(result.readiness, 'connect_account', state);
    assert.equal(result.reconnect, true, state);
    assert.deepEqual(result.accounts, [], state);
  }
});

test('an agent on one provider does not hide the person\'s accounts of another provider', () => {
  const rows = [row('own', 'active', true, 'other'), agentRow('agent', 'active', true, 'library')];
  assert.deepEqual(aiVisibleAccounts(rows).map((a) => a.id), ['own', 'agent']);
});

test('without an agent every account stays visible to the AI', () => {
  const rows = [row('a'), row('b')];
  assert.deepEqual(aiVisibleAccounts(rows), rows);
});
