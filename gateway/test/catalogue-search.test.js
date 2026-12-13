import test from 'node:test';
import assert from 'node:assert/strict';
import { createCatalogue, rankCapabilities } from '../src/catalogue/index.js';
import { DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT } from '../src/catalogue/search.js';
import { validateConfig } from '../src/config.js';

const cap = (id, title, description) => ({ id, title, description, serverId: id.split('.')[0] });

test('rankCapabilities weights id over title over description', () => {
  const list = [
    cap('a.other', 'Other', 'mentions invoice here'),
    cap('a.invoice_tool', 'Something', 'nothing'),
    cap('a.plain', 'Invoice list', 'nothing'),
  ];
  const ranked = rankCapabilities(list, { query: 'invoice' });
  assert.deepEqual(ranked.map((c) => c.id), ['a.invoice_tool', 'a.plain', 'a.other']);
});

test('ties are ordered by id, so results are deterministic', () => {
  const list = [cap('b.x', 'Same', 'q'), cap('a.x', 'Same', 'q'), cap('c.x', 'Same', 'q')];
  assert.deepEqual(rankCapabilities(list, { query: 'q' }).map((c) => c.id), ['a.x', 'b.x', 'c.x']);
});

test('non-matching candidates are dropped, and the query is case-insensitive', () => {
  const list = [cap('a.one', 'Weather', 'Forecast for today'), cap('a.two', 'Clock', 'Time now')];
  assert.deepEqual(rankCapabilities(list, { query: 'FORECAST' }).map((c) => c.id), ['a.one']);
  assert.deepEqual(rankCapabilities(list, { query: 'nothing matches' }), []);
});

test('an empty query lists every candidate ordered by id', () => {
  const list = [cap('b.two', 'B', ''), cap('a.one', 'A', '')];
  assert.deepEqual(rankCapabilities(list, { query: '' }).map((c) => c.id), ['a.one', 'b.two']);
});

test('limit defaults to 20 and never exceeds 50', () => {
  const many = Array.from({ length: 80 }, (_, i) => cap(`a.t${String(i).padStart(2, '0')}`, 'Tool', 'match'));
  assert.equal(rankCapabilities(many, { query: 'match' }).length, DEFAULT_SEARCH_LIMIT);
  assert.equal(rankCapabilities(many, { query: 'match', limit: 5 }).length, 5);
  assert.equal(rankCapabilities(many, { query: 'match', limit: 500 }).length, MAX_SEARCH_LIMIT);
});

test('the server filter keeps only that server', () => {
  const list = [cap('a.match', 'M', ''), cap('b.match', 'M', '')];
  assert.deepEqual(rankCapabilities(list, { query: 'match', server: 'b' }).map((c) => c.id), ['b.match']);
});

test('catalogue search returns the summary, readiness and server, and never hidden tools', () => {
  const config = validateConfig({
    servers: [
      { id: 'svc', title: 'Svc', transport: { type: 'http', url: 'https://svc.example/mcp' }, policy: { readOnly: true } },
    ],
  }, { env: {} });
  const catalogue = createCatalogue({ config, isAvailable: () => true });
  catalogue.ingest('svc', [
    { name: 'lookup', title: 'Lookup', description: '\nFind a thing.\nMore detail.', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
    { name: 'secret_lookup', description: 'lookup secrets', inputSchema: { type: 'object' }, annotations: {} },
  ]);
  const [item] = catalogue.search(null, { query: 'lookup' });
  assert.deepEqual(item, { id: 'svc.lookup', title: 'Lookup', summary: 'Find a thing.', server: 'svc', readiness: 'ready' });
  assert.deepEqual(catalogue.search(null, { query: 'secrets' }), []);
});

test('describe_capability data: hidden and unknown ids both give null', () => {
  const config = validateConfig({
    servers: [{ id: 'svc', title: 'Svc', transport: { type: 'http', url: 'https://svc.example/mcp' } }],
  }, { env: {} });
  const catalogue = createCatalogue({ config });
  catalogue.ingest('svc', [{ name: 'nuke', inputSchema: { type: 'object' }, annotations: { destructiveHint: true } }]);
  assert.equal(catalogue.describe(null, 'svc.nuke'), null);
  assert.equal(catalogue.describe(null, 'svc.nope'), null);
});

test('describe returns the full record for a visible capability', () => {
  const config = validateConfig({
    servers: [{ id: 'svc', title: 'Svc', transport: { type: 'http', url: 'https://svc.example/mcp' } }],
  }, { env: {} });
  const catalogue = createCatalogue({ config, isAvailable: () => false });
  const outputSchema = { type: 'object', properties: { ok: { type: 'boolean' } } };
  catalogue.ingest('svc', [{ name: 'check', description: 'Check it.', inputSchema: { type: 'object' }, outputSchema, annotations: { readOnlyHint: true } }]);
  const c = catalogue.describe(null, 'svc.check');
  assert.equal(c.description, 'Check it.');
  assert.deepEqual(c.outputSchema, outputSchema);
  assert.deepEqual(c.annotations, { readOnlyHint: true });
  assert.equal(c.readiness, 'unavailable');
});
