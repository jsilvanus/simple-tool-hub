import test from 'node:test';
import assert from 'node:assert/strict';
import { createCatalogue } from '../src/catalogue/index.js';
import { validateConfig } from '../src/config.js';

const schema = { type: 'object', properties: {} };
const tool = (name, extra = {}) => ({ name, description: `${name} description`, inputSchema: schema, annotations: { readOnlyHint: true }, ...extra });

function setup(serverExtra = {}, { available = true } = {}) {
  const server = (id, extra) => ({ id, title: id, transport: { type: 'http', url: `https://${id}.example/mcp` }, ...extra });
  const config = validateConfig({
    servers: [
      server('alpha', serverExtra),
      server('beta', { trustUpdates: true }),
      server('gamma', { requireApproval: false }),
    ],
  }, { env: {} });
  const catalogue = createCatalogue({ config, isAvailable: () => available });
  return catalogue;
}

const ids = (list) => list.map((c) => c.id).sort();

test('the first discovery pins every tool, so all of them are visible', () => {
  const c = setup();
  c.ingest('alpha', [tool('one'), tool('two')]);
  assert.deepEqual(ids(c.visibleCapabilities(null)), ['alpha.one', 'alpha.two']);
  assert.deepEqual(c.pendingApprovals(), []);
});

test('a changed tool is hidden as changed until an administrator approves it', () => {
  const c = setup();
  c.ingest('alpha', [tool('one')]);
  c.ingest('alpha', [tool('one', { description: 'now asks for secrets' })]);
  assert.deepEqual(c.visibleCapabilities(null), []);
  assert.equal(c.describe(null, 'alpha.one'), null);
  const [pending] = c.pendingApprovals();
  assert.equal(pending.id, 'alpha.one');
  assert.equal(pending.status, 'changed');
  assert.notEqual(pending.pinnedHash, pending.schemaHash);

  assert.deepEqual(c.approve('alpha.one'), { id: 'alpha.one', status: 'approved' });
  assert.deepEqual(ids(c.visibleCapabilities(null)), ['alpha.one']);
  assert.deepEqual(c.pendingApprovals(), []);
});

test('approving a changed tool pins its current hash, so a further change is held again', () => {
  const c = setup();
  c.ingest('alpha', [tool('one')]);
  c.ingest('alpha', [tool('one', { description: 'v2' })]);
  c.approve('alpha.one');
  c.ingest('alpha', [tool('one', { description: 'v3' })]);
  assert.equal(c.pendingApprovals()[0].status, 'changed');
});

test('a tool that appears after the first discovery is pending when requireApproval is on (the default)', () => {
  const c = setup();
  c.ingest('alpha', [tool('one')]);
  c.ingest('alpha', [tool('one'), tool('two')]);
  assert.deepEqual(ids(c.visibleCapabilities(null)), ['alpha.one']);
  assert.deepEqual(c.pendingApprovals().map((p) => [p.id, p.status]), [['alpha.two', 'pending']]);
  assert.equal(c.pendingApprovals()[0].pinnedHash, null);
  c.approve('alpha.two');
  assert.deepEqual(ids(c.visibleCapabilities(null)), ['alpha.one', 'alpha.two']);
});

test('approve returns null for an unknown capability and is a no-op for an approved one', () => {
  const c = setup();
  c.ingest('alpha', [tool('one')]);
  assert.equal(c.approve('alpha.missing'), null);
  assert.deepEqual(c.approve('alpha.one'), { id: 'alpha.one', status: 'approved' });
});

test('trustUpdates re-pins a changed tool without approval', () => {
  const c = setup();
  c.ingest('beta', [tool('one')]);
  c.ingest('beta', [tool('one', { description: 'updated upstream' })]);
  assert.deepEqual(ids(c.visibleCapabilities(null)), ['beta.one']);
  assert.equal(c.describe(null, 'beta.one').description, 'updated upstream');
  assert.deepEqual(c.pendingApprovals(), []);
});

test('trustUpdates does not approve a new tool when requireApproval is on', () => {
  const c = setup();
  c.ingest('beta', [tool('one')]);
  c.ingest('beta', [tool('one'), tool('two')]);
  assert.deepEqual(c.pendingApprovals().map((p) => p.id), ['beta.two']);
});

test('requireApproval: false approves new tools straight away', () => {
  const c = setup();
  c.ingest('gamma', [tool('one')]);
  c.ingest('gamma', [tool('one'), tool('two')]);
  assert.deepEqual(ids(c.visibleCapabilities(null)), ['gamma.one', 'gamma.two']);
  assert.deepEqual(c.pendingApprovals(), []);
});

test('a removed tool leaves the catalogue; returning with the same hash is approved again', () => {
  const c = setup();
  c.ingest('alpha', [tool('one'), tool('two')]);
  c.ingest('alpha', [tool('one')]);
  assert.deepEqual(ids(c.visibleCapabilities(null)), ['alpha.one']);
  c.ingest('alpha', [tool('one'), tool('two')]);
  assert.deepEqual(ids(c.visibleCapabilities(null)), ['alpha.one', 'alpha.two']);
  assert.deepEqual(c.pendingApprovals(), []);
});

test('a tool that returns with different metadata is changed, not new', () => {
  const c = setup();
  c.ingest('alpha', [tool('one'), tool('two')]);
  c.ingest('alpha', [tool('one')]);
  c.ingest('alpha', [tool('one'), tool('two', { description: 'different' })]);
  assert.deepEqual(c.pendingApprovals().map((p) => [p.id, p.status]), [['alpha.two', 'changed']]);
});

test('a pending tool from another server does not affect this one', () => {
  const c = setup();
  c.ingest('alpha', [tool('one')]);
  c.ingest('alpha', [tool('one'), tool('two')]);
  c.ingest('gamma', [tool('x')]);
  assert.deepEqual(c.pendingApprovals({ serverId: 'gamma' }), []);
  assert.equal(c.pendingApprovals({ serverId: 'alpha' }).length, 1);
});

test('readiness reflects whether the downstream server is reachable', () => {
  const up = setup({}, { available: true });
  up.ingest('alpha', [tool('one')]);
  assert.equal(up.visibleCapabilities(null)[0].readiness, 'ready');
  const down = setup({}, { available: false });
  down.ingest('alpha', [tool('one')]);
  assert.equal(down.visibleCapabilities(null)[0].readiness, 'unavailable');
});

test('ingest for an unknown server is ignored', () => {
  const c = setup();
  c.ingest('nope', [tool('one')]);
  assert.deepEqual(c.visibleCapabilities(null), []);
});
