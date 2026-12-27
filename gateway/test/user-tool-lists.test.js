// @ts-nocheck: test doubles for the connection store and the user object are partial by design.
// Per-user tool lists (toolList 'user'): a closed service's list is read with each user's own connection and
// shown to that user only. Covers the catalogue's isolation, the list service (cache, connection changes,
// disconnect) and the downstream call path, against a closed-list fixture that answers per token.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createCatalogue } from '../src/catalogue/index.js';
import { createDownstreamManager } from '../src/downstream/manager.js';
import { createUserToolLists } from '../src/userlists.js';
import { validateConfig } from '../src/config.js';
import { startClosedListServer, toolFor } from './fixtures/closed-list-server.js';

const ALICE = { sub: 'alice', groups: [] };
const BOB = { sub: 'bob', groups: [] };
const CAROL = { sub: 'carol', groups: [] };

/** @param {string} url @param {Partial<any>} [extra] */
function closedServer(url, extra = {}) {
  return {
    id: 'closed',
    title: 'Closed service',
    description: '',
    enabled: true,
    transport: { type: 'http', url },
    groups: [],
    auth: { mode: 'user', provider: 'p' },
    tools: { allow: [], deny: [], groups: {} },
    policy: { readOnly: false, allowDestructive: true },
    limits: { timeoutMs: 5000, maxResultBytes: 262144 },
    capabilityProvider: false,
    trustUpdates: false,
    requireApproval: true,
    exposeTools: null,
    toolList: 'user',
    ...extra,
  };
}

/** A fake connection store: accounts per user, tokens `tok-<sub>` for the user's own accounts only. */
function fakeConnections(accountsBySub) {
  const calls = { getAccessToken: 0 };
  return {
    calls,
    async listForUser(sub) {
      return (accountsBySub[sub] ?? []).map((a) => ({ ...a }));
    },
    async getAccessToken(accountId, sub) {
      calls.getAccessToken += 1;
      const owned = (accountsBySub[sub] ?? []).some((a) => a.id === accountId);
      if (!owned) throw new Error('account not found');
      return `tok-${sub}`;
    },
    async refreshAfterRejection() {
      const err = new Error('reauthorization required');
      err.code = 'reauthorization_required';
      throw err;
    },
  };
}

function silentLogger() {
  const seen = [];
  const log = (...args) => seen.push(args);
  return { info: log, warn: log, debug: log, error: log, seen };
}

test('config: toolList is shared by default, and "user" needs auth mode user', () => {
  const env = { GATEWAY_ALLOW_INSECURE_DOWNSTREAM: 'true' };
  const plain = validateConfig({ servers: [{ id: 'docs', title: 'Docs', transport: { type: 'http', url: 'http://127.0.0.1:9/mcp' } }] }, { env });
  assert.equal(plain.servers[0].toolList, 'shared');
  assert.throws(() => validateConfig({
    servers: [{ id: 'docs', title: 'Docs', transport: { type: 'http', url: 'http://127.0.0.1:9/mcp' }, toolList: 'user' }],
  }, { env }), /toolList.*auth mode "user"/);
  assert.throws(() => validateConfig({
    servers: [{ id: 'docs', title: 'Docs', transport: { type: 'http', url: 'http://127.0.0.1:9/mcp' }, toolList: 'everyone' }],
  }, { env }), /toolList must be "shared" or "user"/);
});

test('catalogue: one user\'s list is never visible, searchable or usable by another', () => {
  const config = { servers: [closedServer('http://127.0.0.1:9/mcp')], providers: [] };
  const catalogue = createCatalogue({ config });
  catalogue.setUserTools('alice', 'closed', [toolFor('alice')]);
  catalogue.setUserTools('bob', 'closed', [toolFor('bob')]);

  assert.deepEqual(catalogue.visibleCapabilities(ALICE).map((c) => c.id), ['closed.tool-alice']);
  assert.deepEqual(catalogue.visibleCapabilities(BOB).map((c) => c.id), ['closed.tool-bob']);
  assert.equal(catalogue.canUse(BOB, 'closed.tool-alice'), false);
  assert.equal(catalogue.describe(BOB, 'closed.tool-alice'), null);
  assert.deepEqual(catalogue.search(BOB, { query: 'alice' }), []);
  assert.deepEqual(catalogue.visibleCapabilities(null), []);
  assert.equal(catalogue.canUse(null, 'closed.tool-alice'), false);

  catalogue.dropUser('alice');
  assert.deepEqual(catalogue.visibleCapabilities(ALICE), []);
  assert.deepEqual(catalogue.visibleCapabilities(BOB).map((c) => c.id), ['closed.tool-bob']);
});

test('per-user lists: each user gets their own list, a user without a connection gets none, and nothing is read anonymously', async () => {
  const fixture = await startClosedListServer();
  try {
    const config = { servers: [closedServer(fixture.url)], providers: [] };
    const manager = createDownstreamManager({ config, env: {} });
    await manager.start();
    assert.equal(fixture.state.requests.length, 0, 'start() must not read a closed list anonymously');

    const connections = fakeConnections({
      alice: [{ id: 'a1', providerId: 'p', state: 'active', isDefault: false, label: 'A' }],
      bob: [{ id: 'b1', providerId: 'p', state: 'active', isDefault: false, label: 'B' }],
      carol: [],
    });
    const catalogue = createCatalogue({ config, isAvailable: () => true });
    const lists = createUserToolLists({ config, catalogue, manager, connections, logger: silentLogger() });

    await lists.ensure(ALICE);
    await lists.ensure(BOB);
    await lists.ensure(CAROL);

    assert.deepEqual(catalogue.visibleCapabilities(ALICE).map((c) => c.id), ['closed.tool-alice']);
    assert.deepEqual(catalogue.visibleCapabilities(BOB).map((c) => c.id), ['closed.tool-bob']);
    assert.deepEqual(catalogue.visibleCapabilities(CAROL), []);
    assert.deepEqual(lists.needsConnection(CAROL), [{ id: 'closed', title: 'Closed service' }]);
    assert.deepEqual(lists.needsConnection(ALICE), []);
    // Every read of the closed list carried a user's token.
    assert.ok(fixture.state.requests.filter((r) => r.method === 'tools/list').every((r) => r.authenticated));

    // A user's own call goes through with their token; another user's tool name is refused downstream.
    const own = await manager.callAsUser('closed', {
      kind: 'tool', name: 'tool-alice', args: {}, token: 'tok-alice', refresh: async () => { throw new Error('no refresh'); },
    });
    assert.equal(own.structuredContent.sub, 'alice');
    await assert.rejects(manager.callAsUser('closed', {
      kind: 'tool', name: 'tool-bob', args: {}, token: 'tok-alice', refresh: async () => { throw new Error('no refresh'); },
    }));
  } finally {
    await fixture.stop();
  }
});

test('per-user lists: cached per user, re-read when the account changes, dropped on disconnect', async () => {
  const fixture = await startClosedListServer();
  try {
    const config = { servers: [closedServer(fixture.url)], providers: [] };
    const manager = createDownstreamManager({ config, env: {} });
    await manager.start();
    let clock = 1_000;
    const accounts = { alice: [{ id: 'a1', providerId: 'p', state: 'active', isDefault: false, label: 'A' }] };
    const connections = fakeConnections(accounts);
    const catalogue = createCatalogue({ config, isAvailable: () => true });
    const lists = createUserToolLists({ config, catalogue, manager, connections, logger: silentLogger(), now: () => clock, ttlMs: 60_000 });
    const listCalls = () => fixture.state.requests.filter((r) => r.method === 'tools/list').length;

    await lists.ensure(ALICE);
    const afterFirst = listCalls();
    await lists.ensure(ALICE);
    assert.equal(listCalls(), afterFirst, 'a fresh cached list is not read again');

    clock += 60_001;
    await lists.ensure(ALICE);
    assert.ok(listCalls() > afterFirst, 'an expired list is read again');

    // A new account for the same user: the list is read with it.
    accounts.alice = [{ id: 'a2', providerId: 'p', state: 'active', isDefault: false, label: 'A2' }];
    const beforeSwap = listCalls();
    await lists.ensure(ALICE);
    assert.ok(listCalls() > beforeSwap, 'a changed account triggers a read');
    assert.deepEqual(catalogue.visibleCapabilities(ALICE).map((c) => c.id), ['closed.tool-alice']);

    // The account goes away (no usable connection): the list is dropped at once.
    accounts.alice = [];
    await lists.ensure(ALICE);
    assert.deepEqual(catalogue.visibleCapabilities(ALICE), []);
    assert.deepEqual(lists.needsConnection(ALICE), [{ id: 'closed', title: 'Closed service' }]);

    // Disconnect (dropUser) clears everything for the user, even before the next request.
    accounts.alice = [{ id: 'a3', providerId: 'p', state: 'active', isDefault: false, label: 'A3' }];
    await lists.ensure(ALICE);
    assert.equal(catalogue.visibleCapabilities(ALICE).length, 1);
    lists.dropUser('alice');
    assert.deepEqual(catalogue.visibleCapabilities(ALICE), []);
  } finally {
    await fixture.stop();
  }
});

test('per-user lists: a failed read shows no tools and does not throw', async () => {
  const fixture = await startClosedListServer();
  const config = { servers: [closedServer(fixture.url)], providers: [] };
  const manager = createDownstreamManager({ config, env: {} });
  await manager.start();
  await fixture.stop();
  const connections = fakeConnections({ alice: [{ id: 'a1', providerId: 'p', state: 'active', isDefault: false, label: 'A' }] });
  const catalogue = createCatalogue({ config, isAvailable: () => true });
  const logger = silentLogger();
  const lists = createUserToolLists({ config, catalogue, manager, connections, logger });
  await lists.ensure(ALICE);
  assert.deepEqual(catalogue.visibleCapabilities(ALICE), []);
  // The warning names the server and a code, never a tool name or a token.
  const text = JSON.stringify(logger.seen);
  assert.ok(!text.includes('tok-alice'));
  assert.ok(!text.includes('tool-alice'));
});

test('per-user lists: a group-restricted server is not shown to users outside its groups, and a shared list is refused', async () => {
  const fixture = await startClosedListServer();
  try {
    const config = { servers: [closedServer(fixture.url, { groups: ['staff'] })], providers: [] };
    const manager = createDownstreamManager({ config, env: {} });
    await manager.start();
    const connections = fakeConnections({});
    const catalogue = createCatalogue({ config, isAvailable: () => true });
    const lists = createUserToolLists({ config, catalogue, manager, connections, logger: silentLogger() });
    const outsider = { sub: 'dave', groups: ['other'] };
    await lists.ensure(outsider);
    assert.deepEqual(lists.needsConnection(outsider), []);
    const member = { sub: 'erin', groups: ['staff'] };
    await lists.ensure(member);
    assert.deepEqual(lists.needsConnection(member), [{ id: 'closed', title: 'Closed service' }]);
    // A shared list for a per-user server never reaches the shared records.
    catalogue.ingest('closed', [toolFor('anyone')]);
    assert.deepEqual(catalogue.visibleCapabilities(member), []);
    assert.deepEqual(catalogue.visibleCapabilities(outsider), []);
  } finally {
    await fixture.stop();
  }
});
