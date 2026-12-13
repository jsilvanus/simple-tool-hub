// Capability-provider contract v1 at the downstream manager: detection (spec section 1), cp_list
// paging and caps, item validation, reserved tools and id collisions (sections 2.1 and 3).
import test from 'node:test';
import assert from 'node:assert/strict';
import pino from 'pino';
import { validateConfig } from '../src/config.js';
import { createDownstreamManager } from '../src/downstream/manager.js';
import { startProviderServer, PROVIDER_ITEMS } from './fixtures/provider-server.js';

const BASE_ENV = { GATEWAY_ALLOW_INSECURE_DOWNSTREAM: 'true' };

/**
 * A manager over the given servers, logging every line into `logs` (pino JSON lines).
 * @param {any[]} servers
 * @param {{ logs?: string[], onToolsChanged?: (id: string, list: any[]) => void }} [options]
 */
function makeManager(servers, { logs = [], onToolsChanged } = {}) {
  const config = validateConfig({ servers }, { env: BASE_ENV });
  const logger = pino({ level: 'info' }, { write: (line) => { logs.push(line); } });
  return createDownstreamManager({
    config, env: BASE_ENV, logger, backoffBaseMs: 50, backoffCapMs: 400, onToolsChanged,
  });
}

const providerEntry = (url, extra = {}) => ({
  id: 'prov', title: 'Provider', transport: { type: 'http', url }, capabilityProvider: true, ...extra,
});

/** Parsed log entries at warn level or above, as their messages. */
const warnings = (logs) => logs.map((line) => JSON.parse(line)).filter((e) => e.level >= 40).map((e) => e.msg);

const names = (list) => list.map((entry) => entry.name ?? entry.id).sort();

test('a declared, supported provider lists its valid items and keeps its plain tools', async () => {
  const fx = await startProviderServer();
  const manager = makeManager([providerEntry(fx.url)]);
  try {
    await manager.start();
    const status = manager.getStatus('prov');
    assert.equal(status.health, 'ok');
    assert.deepEqual(status.healthReasons, []);
    const { tools, providerItems } = manager.getTools('prov');
    assert.deepEqual(names(tools), ['lookup'], 'the reserved tools are not plain tools');
    assert.deepEqual(names(providerItems), ['errors.forbidden', 'errors.teapot', 'loans.check', 'loans.history', 'loans.renew']);
    assert.equal(providerItems.every((item) => item.source === 'provider'), true);
  } finally {
    await manager.stop();
    await fx.stop();
  }
});

test('the declaration is optional: a provider without it is still a provider', async () => {
  const fx = await startProviderServer({ declare: null });
  const manager = makeManager([providerEntry(fx.url)]);
  try {
    await manager.start();
    assert.equal(manager.getStatus('prov').health, 'ok');
    assert.equal(manager.getTools('prov').providerItems.length, 5);
  } finally {
    await manager.stop();
    await fx.stop();
  }
});

test('a declared extension with the flag off is a warning, and the server is an ordinary server', async () => {
  const fx = await startProviderServer({ declare: 1 });
  const logs = [];
  const manager = makeManager([{ id: 'prov', title: 'Provider', transport: { type: 'http', url: fx.url } }], { logs });
  try {
    await manager.start();
    await manager.discover('prov');
    const { tools, providerItems } = manager.getTools('prov');
    assert.deepEqual(providerItems, []);
    assert.deepEqual(names(tools), ['cp_describe', 'cp_invoke', 'cp_list', 'lookup'], 'the reserved names are ordinary tools here');
    assert.equal(fx.listCalls.length, 0, 'cp_list is never called without the flag');
    const flagWarnings = warnings(logs).filter((m) => m.includes('capabilityProvider is off'));
    assert.equal(flagWarnings.length, 2, 'one warning per discovery');
    assert.equal(manager.getStatus('prov').health, 'ok');
  } finally {
    await manager.stop();
    await fx.stop();
  }
});

test('a provider whose tool list lacks the contract tools is degraded, keeps its plain tools and lists no items', async () => {
  const fx = await startProviderServer({ contract: false });
  const manager = makeManager([providerEntry(fx.url)]);
  try {
    await manager.start();
    const status = manager.getStatus('prov');
    assert.equal(status.health, 'degraded');
    assert.deepEqual(status.healthReasons, ['provider_contract_missing']);
    assert.equal(status.available, true, 'plain tools still work');
    const { tools, providerItems } = manager.getTools('prov');
    assert.deepEqual(names(tools), ['lookup']);
    assert.deepEqual(providerItems, []);
    assert.equal(status.consecutiveFailures, 0, 'a verdict is not a failed discovery');
  } finally {
    await manager.stop();
    await fx.stop();
  }
});

test('an unsupported declared version is degraded with provider_version_unsupported and cp_list is not called', async () => {
  const fx = await startProviderServer({ declare: 2 });
  const manager = makeManager([providerEntry(fx.url)]);
  try {
    await manager.start();
    const status = manager.getStatus('prov');
    assert.equal(status.health, 'degraded');
    assert.deepEqual(status.healthReasons, ['provider_version_unsupported']);
    assert.deepEqual(manager.getTools('prov').providerItems, []);
    assert.equal(fx.listCalls.length, 0);
  } finally {
    await manager.stop();
    await fx.stop();
  }
});

test('a malformed cp_list page fails the discovery and keeps the last good result', async () => {
  for (const badPage of /** @type {const} */ (['no-items', 'wrong-version'])) {
    const fx = await startProviderServer({ badPage });
    const changes = [];
    const manager = makeManager([providerEntry(fx.url)], { onToolsChanged: (id, list) => changes.push(list) });
    try {
      await manager.start();
      const status = manager.getStatus('prov');
      assert.equal(status.health, 'degraded', badPage);
      assert.equal(status.consecutiveFailures, 1, badPage);
      assert.match(status.lastError, /cp_list/, badPage);
      assert.equal(changes.length, 0, 'nothing was ingested from the malformed listing');
      assert.deepEqual(manager.getTools('prov').providerItems, []);
    } finally {
      await manager.stop();
      await fx.stop();
    }
  }
});

test('invalid items are dropped with a warning and the rest of the page is kept', async () => {
  const fx = await startProviderServer();
  const logs = [];
  const manager = makeManager([providerEntry(fx.url)], { logs });
  try {
    await manager.start();
    const dropped = warnings(logs).filter((m) => m === 'provider item dropped');
    assert.equal(dropped.length, 2, 'the invalid id and the colliding item');
    assert.equal(manager.getTools('prov').providerItems.some((item) => item.name === 'Bad Id'), false);
  } finally {
    await manager.stop();
    await fx.stop();
  }
});

test('items with malformed fields are dropped one by one', async () => {
  const bad = /** @type {any[]} */ ([
    { id: 'ok.one', title: 'Fine', description: 'd', inputSchema: { type: 'object' } },
    { id: 'no.schema', title: 'x', description: 'd' },
    { id: 'wrong.type', title: 'x', description: 'd', inputSchema: { type: 'array' } },
    { id: 'long.title', title: 'x'.repeat(201), description: 'd', inputSchema: { type: 'object' } },
    { id: 'no.description', title: 'x', inputSchema: { type: 'object' } },
    { id: 'bad.account', title: 'x', description: 'd', inputSchema: { type: 'object' }, requiresAccount: '' },
    { id: 'bad.output', title: 'x', description: 'd', inputSchema: { type: 'object' }, outputSchema: 'nope' },
    'not an object',
  ]);
  const fx = await startProviderServer({ items: bad });
  const logs = [];
  const manager = makeManager([providerEntry(fx.url)], { logs });
  try {
    await manager.start();
    assert.deepEqual(names(manager.getTools('prov').providerItems), ['ok.one']);
    assert.equal(warnings(logs).filter((m) => m === 'provider item dropped').length, 7);
  } finally {
    await manager.stop();
    await fx.stop();
  }
});

test('cp_list follows nextCursor across pages', async () => {
  const fx = await startProviderServer({ pageSize: 2 });
  const manager = makeManager([providerEntry(fx.url)]);
  try {
    await manager.start();
    assert.equal(manager.getTools('prov').providerItems.length, 5);
    assert.deepEqual(fx.listCalls, [null, '2', '4', '6']);
  } finally {
    await manager.stop();
    await fx.stop();
  }
});

test('paging stops at 50 pages and keeps what it has', async () => {
  const items = Array.from({ length: 60 }, (_, i) => ({
    id: `gen.${String(i).padStart(3, '0')}`, title: `Item ${i}`, description: 'd', inputSchema: { type: 'object' },
  }));
  const fx = await startProviderServer({ items, pageSize: 1 });
  const logs = [];
  const manager = makeManager([providerEntry(fx.url)], { logs });
  try {
    await manager.start();
    assert.equal(fx.listCalls.length, 50);
    assert.equal(manager.getTools('prov').providerItems.length, 50);
    assert.equal(manager.getStatus('prov').health, 'ok', 'hitting the cap is not a failure');
    assert.ok(warnings(logs).some((m) => m.includes('paging cap')));
  } finally {
    await manager.stop();
    await fx.stop();
  }
});

test('listing stops at 1 000 items and keeps what it has', async () => {
  const items = Array.from({ length: 1100 }, (_, i) => ({
    id: `gen.${i}`, title: `Item ${i}`, description: 'd', inputSchema: { type: 'object' },
  }));
  const fx = await startProviderServer({ items, pageSize: 100 });
  const logs = [];
  const manager = makeManager([providerEntry(fx.url)], { logs });
  try {
    await manager.start();
    assert.equal(manager.getTools('prov').providerItems.length, 1000);
    assert.equal(fx.listCalls.length, 10, 'no page is fetched once the item cap is reached');
    assert.ok(warnings(logs).some((m) => m.includes('paging cap')));
  } finally {
    await manager.stop();
    await fx.stop();
  }
});

test('a plain tool wins over a provider item with the same id, with a warning', async () => {
  const fx = await startProviderServer();
  const logs = [];
  const manager = makeManager([providerEntry(fx.url)], { logs });
  try {
    await manager.start();
    assert.equal(manager.getTools('prov').providerItems.some((item) => item.name === 'lookup'), false);
    const result = await manager.callTool('prov', 'lookup', { q: 'x' });
    assert.equal(result.content[0].text, 'plain lookup x');
    assert.ok(warnings(logs).length > 0);
  } finally {
    await manager.stop();
    await fx.stop();
  }
});

test('the reserved tools are not callable as plain tools through the manager', async () => {
  const fx = await startProviderServer();
  const manager = makeManager([providerEntry(fx.url)]);
  try {
    await manager.start();
    await assert.rejects(manager.callTool('prov', 'cp_invoke', { id: 'loans.check' }), /unknown tool/);
    await assert.rejects(manager.callTool('prov', 'cp_list', {}), /unknown tool/);
    assert.equal(fx.invocations.length, 0);
  } finally {
    await manager.stop();
    await fx.stop();
  }
});

test('a refresh picks up changed items and reports them to the catalogue', async () => {
  const fx = await startProviderServer();
  const changes = [];
  const manager = makeManager([providerEntry(fx.url)], { onToolsChanged: (id, list) => changes.push(list) });
  try {
    await manager.start();
    assert.equal(changes.length, 1);
    fx.setItems([PROVIDER_ITEMS[0]]);
    await manager.discover('prov');
    assert.equal(changes.length, 2);
    assert.deepEqual(names(changes[1]), ['loans.check', 'lookup']);
    assert.deepEqual(names(manager.getTools('prov').providerItems), ['loans.check']);
    await manager.discover('prov');
    assert.equal(changes.length, 2, 'an unchanged refresh does not report a change');
  } finally {
    await manager.stop();
    await fx.stop();
  }
});

test('onToolsChanged receives plain tools and provider items together, distinguished by source', async () => {
  const fx = await startProviderServer();
  const changes = [];
  const manager = makeManager([providerEntry(fx.url)], { onToolsChanged: (id, list) => changes.push(list) });
  try {
    await manager.start();
    const sources = changes[0].map((entry) => `${entry.name}:${entry.source ?? 'tool'}`).sort();
    assert.ok(sources.includes('lookup:tool'));
    assert.ok(sources.includes('loans.check:provider'));
  } finally {
    await manager.stop();
    await fx.stop();
  }
});
