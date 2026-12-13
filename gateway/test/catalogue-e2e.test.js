// End to end: real fixture servers behind the downstream manager, the catalogue, and /mcp.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createApp } from '../src/app.js';
import { createCatalogue } from '../src/catalogue/index.js';
import { createDownstreamManager } from '../src/downstream/manager.js';
import { validateConfig } from '../src/config.js';
import { startLegacyServer, LEGACY_TOOLS } from './fixtures/legacy-server.js';
import { startStatelessServer, STATELESS_TOOLS } from './fixtures/stateless-server.js';
import { listen } from './helpers.js';

const ENV = { GATEWAY_ALLOW_INSECURE_DOWNSTREAM: 'true' };

/** Starts both fixtures, a manager and catalogue wired as server.js does, and the gateway app. */
async function startStack() {
  const legacy = await startLegacyServer();
  const stateless = await startStatelessServer();
  const config = validateConfig({
    servers: [
      { id: 'legacy', title: 'Legacy', transport: { type: 'http', url: legacy.url } },
      { id: 'stateless', title: 'Stateless', transport: { type: 'http', url: stateless.url } },
    ],
  }, { env: ENV });
  let manager;
  const catalogue = createCatalogue({ config, isAvailable: (id) => Boolean(manager?.getTools(id)?.available) });
  manager = createDownstreamManager({
    config,
    env: ENV,
    backoffBaseMs: 50,
    backoffCapMs: 400,
    onToolsChanged: (id, tools) => catalogue.ingest(id, tools),
  });
  await manager.start();
  const app = createApp({ config, env: {}, manager, catalogue });
  const h = await listen(app);
  let legacyStopped = false;
  return {
    url: h.url,
    manager,
    catalogue,
    /** Takes the legacy fixture offline, as an outage would. */
    async stopLegacy() {
      if (!legacyStopped) await legacy.stop();
      legacyStopped = true;
    },
    async stop() {
      await h.close();
      await manager.stop();
      await this.stopLegacy();
      await stateless.stop();
    },
  };
}

async function connect(url) {
  const client = new Client({ name: 'gateway-e2e', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`)));
  return client;
}

function structured(result) {
  return result.structuredContent;
}

test('discovered tools are searchable through /mcp with readiness, and destructive tools stay hidden', async () => {
  const stack = await startStack();
  const client = await connect(stack.url);
  try {
    const search = await client.callTool({ name: 'search_capabilities', arguments: { query: '', limit: 50 } });
    const ids = structured(search).items.map((i) => i.id);
    assert.ok(ids.includes('stateless.get_time'));
    assert.ok(ids.includes('stateless.sum'));
    assert.ok(ids.includes(`legacy.${LEGACY_TOOLS[0].name}`));
    assert.ok(!ids.includes('stateless.delete_file'), 'destructive tool is hidden by default');
    assert.ok(structured(search).items.every((i) => i.readiness === 'ready'));
    assert.match(/** @type {any} */ (search.content[0]).text, /stateless\.get_time \(ready\)/);

    const scoped = await client.callTool({ name: 'search_capabilities', arguments: { query: '', server: 'stateless' } });
    assert.ok(structured(scoped).items.every((i) => i.server === 'stateless'));
  } finally {
    await client.close().catch(() => {});
    await stack.stop();
  }
});

test('describe_capability returns the full record for a visible tool', async () => {
  const stack = await startStack();
  const client = await connect(stack.url);
  try {
    const result = await client.callTool({ name: 'describe_capability', arguments: { id: 'stateless.sum' } });
    assert.notEqual(result.isError, true);
    const item = structured(result);
    assert.equal(item.id, 'stateless.sum');
    assert.equal(item.description, STATELESS_TOOLS[2].description);
    assert.equal(item.readiness, 'ready');
    assert.equal(item.inputSchema.type, 'object');
  } finally {
    await client.close().catch(() => {});
    await stack.stop();
  }
});

test('describing a hidden tool gives the same not-found error as an unknown id', async () => {
  const stack = await startStack();
  const client = await connect(stack.url);
  try {
    const hidden = await client.callTool({ name: 'describe_capability', arguments: { id: 'stateless.delete_file' } });
    const unknown = await client.callTool({ name: 'describe_capability', arguments: { id: 'stateless.does_not_exist' } });
    assert.equal(hidden.isError, true);
    assert.equal(unknown.isError, true);
    assert.deepEqual(hidden.content, unknown.content);
    assert.match(/** @type {any} */ (hidden.content[0]).text, /not found/i);
  } finally {
    await client.close().catch(() => {});
    await stack.stop();
  }
});

test('a server that is down keeps its tools in the catalogue marked unavailable', async () => {
  const stack = await startStack();
  const client = await connect(stack.url);
  try {
    const legacyTool = `legacy.${LEGACY_TOOLS[0].name}`;
    await stack.stopLegacy();
    // Three failed discoveries make the server `down`; it then reports itself unavailable.
    for (let i = 0; i < 3; i += 1) await stack.manager.discover('legacy');
    assert.equal(stack.manager.getStatus('legacy').health, 'down');

    const result = await client.callTool({ name: 'describe_capability', arguments: { id: legacyTool } });
    assert.equal(result.isError, undefined);
    assert.equal(structured(result).readiness, 'unavailable');

    const search = await client.callTool({ name: 'search_capabilities', arguments: { query: 'echo' } });
    assert.ok(structured(search).items.some((i) => i.id === legacyTool && i.readiness === 'unavailable'));
  } finally {
    await client.close().catch(() => {});
    await stack.stop();
  }
});
