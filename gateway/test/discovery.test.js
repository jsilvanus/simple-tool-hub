import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import pino from 'pino';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { validateConfig } from '../src/config.js';
import { createDiscoverySync } from '../src/discovery.js';
import { createCatalogue } from '../src/catalogue/index.js';
import { createDownstreamManager } from '../src/downstream/manager.js';
import { createApp } from '../src/app.js';
import { startStatelessServer } from './fixtures/stateless-server.js';
import { listen } from './helpers.js';

const ENV = { GATEWAY_ALLOW_INSECURE_DOWNSTREAM: 'true' };

/**
 * Start a fake Tunnus discovery HTTP server.
 * @param {{ useFallbackPath?: boolean }} [options]
 */
async function startFakeDiscovery({ useFallbackPath = false } = {}) {
  const state = {
    services: /** @type {any[]} */ ([]),
    etag: '"v1"',
    statusOverride: /** @type {number | null} */ (null),
    requests: /** @type {{ path: string, ifNoneMatch: string | null }[]} */ ([]),
  };
  const server = http.createServer((req, res) => {
    const urlPath = req.url?.split('?')[0] ?? '/';
    const ifNoneMatch = req.headers['if-none-match'] ?? null;
    state.requests.push({ path: urlPath, ifNoneMatch: typeof ifNoneMatch === 'string' ? ifNoneMatch : null });

    if (state.statusOverride !== null) {
      res.writeHead(state.statusOverride);
      res.end('error');
      return;
    }

    const expectedPath = useFallbackPath ? '/discovery' : '/api/v1/discovery';
    if (urlPath !== expectedPath) {
      res.writeHead(404);
      res.end('not found');
      return;
    }

    if (ifNoneMatch && ifNoneMatch === state.etag) {
      res.writeHead(304, { ETag: state.etag });
      res.end();
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json', ETag: state.etag });
    res.end(JSON.stringify({ services: state.services }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const addr = /** @type {import('node:net').AddressInfo} */ (server.address());
  return {
    url: `http://127.0.0.1:${addr.port}`,
    state,
    stop: () => new Promise((resolve) => server.close(() => resolve(undefined))),
  };
}

test('discovers MCPs from mcp_url, endpoints.mcp, and type===mcp, filters environments, and maps auth/groups', async () => {
  const fake = await startFakeDiscovery({ useFallbackPath: true });
  try {
    fake.state.services = [
      {
        id: 'svc-one',
        name: 'Service One',
        environment: 'staging',
        mcp_url: 'https://one.example.test/mcp',
        metadata: { groups: ['ops'] },
        auth: { type: 'oidc' },
      },
      {
        id: 'svc-two',
        name: 'Service Two',
        environment: 'staging',
        endpoints: { mcp: 'https://two.example.test/mcp' },
      },
      {
        id: 'svc-three',
        name: 'Service Three',
        environment: 'staging',
        type: 'mcp',
        endpoint_url: 'https://three.example.test/mcp',
      },
      {
        id: 'svc-shared',
        name: 'Shared Service',
        environment: null,
        mcp_url: 'https://shared.example.test/mcp',
      },
      {
        id: 'svc-self',
        name: 'Gateway Self',
        environment: 'staging',
        mcp_url: 'https://gw.example.test/toolhub/mcp/',
      },
      {
        id: 'svc-prod',
        name: 'Prod Only',
        environment: 'production',
        mcp_url: 'https://prod.example.test/mcp',
      },
      {
        id: 'svc-web',
        name: 'Plain Web App',
        environment: 'staging',
        type: 'web',
        url: 'https://web.example.test',
      },
    ];

    const config = validateConfig({
      providers: [{
        id: 'tunnus',
        title: 'Tunnus',
        issuer: 'https://tunnus.example.test',
        clientId: 'gw',
        clientSecretEnv: 'TUNNUS_SECRET',
      }],
      discoveries: [{
        name: 'main',
        url: fake.url,
        environments: ['staging'],
        groups: ['staff'],
        provider: 'tunnus',
        trustUpdates: true,
        requireApproval: false,
      }],
    }, {
      env: {
        ...ENV,
        TUNNUS_SECRET: 'secret',
        DATABASE_URL: 'postgres://unused.example.test/gw',
        GATEWAY_PUBLIC_URL: 'https://gw.example.test',
        GATEWAY_STATE_SECRET: '0123456789abcdef0123456789abcdef',
      },
    });

    /** @type {import('../src/config.js').ServerConfig[]} */
    let synced = [];
    const sync = createDiscoverySync({
      discoveries: config.discoveries,
      env: { ...ENV, GATEWAY_RESOURCE_URL: 'https://gw.example.test/toolhub/mcp' },
      onSync: (servers) => {
        synced = servers;
      },
    });

    await sync.syncOnce();
    assert.equal(synced.length, 4);
    assert.deepEqual(synced.map((s) => s.id), ['disc-main-svc-one', 'disc-main-svc-two', 'disc-main-svc-three', 'disc-main-svc-shared']);
    assert.equal(synced[0].transport.url, 'https://one.example.test/mcp');
    assert.deepEqual(synced[0].groups, ['ops', 'staff']);
    assert.deepEqual(synced[0].auth, { mode: 'user', provider: 'tunnus' });
    assert.equal(synced[0].trustUpdates, true);
    assert.equal(synced[0].requireApproval, false);

    assert.equal(synced[1].transport.url, 'https://two.example.test/mcp');
    assert.deepEqual(synced[1].auth, { mode: 'none' });
    assert.equal(synced[2].transport.url, 'https://three.example.test/mcp');
    assert.equal(synced[3].transport.url, 'https://shared.example.test/mcp');

    // ETag 304 keeps last-known services
    await sync.syncOnce();
    assert.equal(fake.state.requests.at(-1)?.ifNoneMatch, '"v1"');
    assert.equal(synced.length, 4);

    // Transient 500 keeps last-known services
    fake.state.statusOverride = 500;
    await sync.syncOnce();
    assert.equal(synced.length, 4);

    await sync.stop();
  } finally {
    await fake.stop();
  }
});

test('static config.servers takes precedence on ID conflict', async () => {
  const fake = await startFakeDiscovery();
  try {
    fake.state.services = [
      { id: 'docs', name: 'Discovered Docs', mcp_url: 'https://discovered.example.test/mcp' },
      { id: 'other', name: 'Other', mcp_url: 'https://other.example.test/mcp' },
    ];
    const config = validateConfig({
      servers: [{
        id: 'disc-tunnus-docs',
        title: 'Static Docs',
        transport: { type: 'http', url: 'https://static.example.test/mcp' },
      }],
      discoveries: [{ name: 'tunnus', url: fake.url }],
    }, { env: ENV });

    /** @type {import('../src/config.js').ServerConfig[]} */
    let synced = [];
    const sync = createDiscoverySync({
      discoveries: config.discoveries,
      staticServerIds: new Set(config.servers.map((s) => s.id)),
      staticTransportUrls: config.servers.map((s) => s.transport.url),
      env: ENV,
      onSync: (servers) => {
        synced = servers;
      },
    });
    await sync.syncOnce();
    assert.deepEqual(synced.map((s) => s.id), ['disc-tunnus-other']);
    await sync.stop();
  } finally {
    await fake.stop();
  }
});

test('end-to-end: search_capabilities and invoke_capability route to a discovered MCP fixture server, and removal cleans up', async () => {
  const fake = await startFakeDiscovery();
  const stateless = await startStatelessServer();
  const logger = pino({ level: 'silent' });
  const config = validateConfig({
    discoveries: [{ name: 'tunnus', url: fake.url, requireApproval: false }],
  }, { env: ENV });

  let manager;
  const catalogue = createCatalogue({
    config,
    logger,
    isAvailable: (id) => Boolean(manager?.getTools(id)?.available),
  });
  manager = createDownstreamManager({
    config,
    env: ENV,
    logger,
    onToolsChanged: (id, tools) => catalogue.ingest(id, tools),
  });
  await manager.start();

  let activeIds = new Set();
  const discovery = createDiscoverySync({
    discoveries: config.discoveries,
    staticServerIds: new Set(config.servers.map((s) => s.id)),
    env: ENV,
    logger,
    onSync: async (servers) => {
      const nextIds = new Set(servers.map((s) => s.id));
      for (const oldId of activeIds) {
        if (!nextIds.has(oldId)) catalogue.removeServer(oldId);
      }
      for (const s of servers) catalogue.upsertServer(s);
      activeIds = nextIds;
      await manager.syncDiscoveredServers(servers);
    },
  });

  const app = createApp({ config, env: ENV, logger, manager, catalogue });
  const gw = await listen(app);
  const client = new Client({ name: 'discovery-e2e', version: '0.0.0' });

  try {
    fake.state.services = [
      { id: 'stateless', name: 'Stateless Fixture', type: 'mcp', url: stateless.url },
    ];
    await discovery.syncOnce();

    await client.connect(new StreamableHTTPClientTransport(new URL(`${gw.url}/mcp`)));

    const search = /** @type {any} */ (await client.callTool({
      name: 'search_capabilities',
      arguments: { query: 'sum' },
    }));
    const found = search.structuredContent.items;
    const sumItem = found.find((/** @type {any} */ item) => item.id === 'disc-tunnus-stateless.sum');
    assert.ok(sumItem);
    assert.equal(sumItem.readiness, 'ready');

    const invoked = /** @type {any} */ (await client.callTool({
      name: 'invoke_capability',
      arguments: { id: 'disc-tunnus-stateless.sum', arguments: { a: 2, b: 5 } },
    }));
    assert.notEqual(invoked.isError, true);
    assert.equal(invoked.content[0].text, '7');

    // Removing the service from discovery removes its capabilities
    fake.state.services = [];
    fake.state.etag = '"v2"';
    await discovery.syncOnce();

    const searchAfter = /** @type {any} */ (await client.callTool({
      name: 'search_capabilities',
      arguments: { query: 'sum' },
    }));
    assert.equal(searchAfter.structuredContent.items.length, 0);
  } finally {
    await client.close().catch(() => {});
    await gw.close();
    await discovery.stop();
    await manager.stop();
    await stateless.stop();
    await fake.stop();
  }
});
