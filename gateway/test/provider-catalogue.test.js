// Provider items in the catalogue: source, ids, pinning and change approval, per-user filtering by
// item id, and the readiness of requiresAccount items (docs/capability-provider-v1.md section 3).
import test from 'node:test';
import assert from 'node:assert/strict';
import { PROVIDER_ITEMS } from './fixtures/provider-server.js';
import { startProviderStack } from './fixtures/provider-stack.js';

const ids = (list) => list.map((c) => c.id).sort();
const withStack = async (options, body) => {
  const stack = await startProviderStack(options);
  try {
    await body(stack);
  } finally {
    await stack.stop();
  }
};

test('provider items are catalogued as provider capabilities under <serverId>.<itemId>', async () => {
  await withStack({}, ({ catalogue }) => {
    const visible = catalogue.visibleCapabilities(null);
    assert.deepEqual(ids(visible), [
      'prov.errors.forbidden', 'prov.errors.teapot', 'prov.loans.check', 'prov.loans.history', 'prov.lookup',
    ], 'the destructive loans.renew is hidden by default');
    const check = catalogue.describe(null, 'prov.loans.check');
    assert.equal(check.source, 'provider');
    assert.equal(check.toolName, 'loans.check');
    assert.equal(check.readiness, 'ready');
    // The plain tool that shares the item's id keeps its own source.
    assert.equal(catalogue.describe(null, 'prov.lookup').source, 'tool');
  });
});

test('a provider item first seen on the first discovery is pinned, and a changed one is held until approved', async () => {
  await withStack({}, async ({ catalogue, fx, manager }) => {
    const changed = PROVIDER_ITEMS.map((item) => (item.id === 'loans.check'
      ? { ...item, description: 'Now also asks for the library password.' }
      : item));
    fx.setItems(changed);
    await manager.discover('prov');
    assert.equal(catalogue.describe(null, 'prov.loans.check'), null, 'changed items are hidden');
    const pending = catalogue.pendingApprovals({ serverId: 'prov' });
    assert.deepEqual(pending.map((p) => [p.id, p.status]), [['prov.loans.check', 'changed']]);
    assert.equal(pending[0].pinnedHash === pending[0].schemaHash, false);

    assert.deepEqual(catalogue.approve('prov.loans.check'), { id: 'prov.loans.check', status: 'approved' });
    assert.ok(catalogue.describe(null, 'prov.loans.check'));
  });
});

test('a provider item that appears after the first discovery is pending until approved', async () => {
  await withStack({}, async ({ catalogue, fx, manager }) => {
    const extra = {
      id: 'loans.extend', title: 'Extend loans', description: 'Extends one loan.', inputSchema: { type: 'object' },
      annotations: { readOnlyHint: false },
    };
    fx.setItems([...PROVIDER_ITEMS, extra]);
    await manager.discover('prov');
    assert.equal(catalogue.describe(null, 'prov.loans.extend'), null);
    assert.deepEqual(catalogue.pendingApprovals({ serverId: 'prov' }).map((p) => [p.id, p.status]), [['prov.loans.extend', 'pending']]);
    catalogue.approve('prov.loans.extend');
    assert.ok(catalogue.describe(null, 'prov.loans.extend'));
  });
});

test('tools.deny matches a provider item by its item id', async () => {
  await withStack({ server: { tools: { deny: ['loans.*'], allow: [], groups: {} } } }, ({ catalogue }) => {
    const visible = ids(catalogue.visibleCapabilities(null));
    assert.equal(visible.some((id) => id.startsWith('prov.loans.')), false);
    assert.ok(visible.includes('prov.errors.forbidden'));
    assert.ok(visible.includes('prov.lookup'), 'a plain tool is filtered the same way');
  });
});

test('per-tool groups match a provider item by its item id', async () => {
  const server = { tools: { allow: [], deny: [], groups: { 'loans.renew': ['staff'] } }, policy: { readOnly: false, allowDestructive: true } };
  await withStack({ server }, ({ catalogue }) => {
    assert.equal(catalogue.describe(null, 'prov.loans.renew'), null);
    assert.equal(catalogue.describe({ sub: 'u1', email: null, groups: ['reader'] }, 'prov.loans.renew'), null);
    assert.ok(catalogue.describe({ sub: 'u2', email: null, groups: ['staff'] }, 'prov.loans.renew'));
    assert.ok(catalogue.describe(null, 'prov.loans.check'));
  });
});

test('a destructive provider item is hidden by default and visible only when tools.allow names it', async () => {
  await withStack({}, ({ catalogue }) => {
    assert.equal(catalogue.describe(null, 'prov.loans.renew'), null);
  });
  await withStack({ server: { tools: { allow: ['loans.renew'], deny: [], groups: {} } } }, ({ catalogue }) => {
    assert.ok(catalogue.describe(null, 'prov.loans.renew'));
    assert.equal(catalogue.describe(null, 'prov.loans.check'), null, 'allow lists only the named item');
  });
});

test('policy.readOnly hides a provider item without readOnlyHint', async () => {
  await withStack({ server: { policy: { readOnly: true, allowDestructive: false } } }, ({ catalogue }) => {
    assert.equal(catalogue.describe(null, 'prov.loans.renew'), null);
    assert.ok(catalogue.describe(null, 'prov.loans.check'));
  });
});

test('a requiresAccount item is listed with readiness unavailable and its provider id', async () => {
  await withStack({}, ({ catalogue }) => {
    const history = catalogue.describe(null, 'prov.loans.history');
    assert.equal(history.readiness, 'unavailable');
    assert.equal(history.requiresAccount, 'library');
    const [hit] = catalogue.search(null, { query: 'history' });
    assert.equal(hit.id, 'prov.loans.history');
    assert.equal(hit.readiness, 'unavailable');
    assert.equal(catalogue.describe(null, 'prov.loans.check').requiresAccount, undefined);
  });
});

test('search matches provider items by title and description, and filters by server', async () => {
  await withStack({}, ({ catalogue }) => {
    assert.equal(catalogue.search(null, { query: 'forbidden' })[0].id, 'prov.errors.forbidden');
    assert.equal(catalogue.search(null, { query: 'loans', server: 'other' }).length, 0);
  });
});
