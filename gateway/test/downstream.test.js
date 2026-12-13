import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Buffer } from 'node:buffer';
import { validateConfig } from '../src/config.js';
import {
  createDownstreamManager, parseRefreshInterval, DownstreamUnavailableError, DEFAULT_REFRESH_INTERVAL_MS,
} from '../src/downstream/manager.js';
import { startLegacyServer, LEGACY_TOOLS } from './fixtures/legacy-server.js';
import { startStatelessServer, STATELESS_TOOLS } from './fixtures/stateless-server.js';

const BASE_ENV = { GATEWAY_ALLOW_INSECURE_DOWNSTREAM: 'true' };

function entry(id, url, extra = {}) {
  return { id, title: id, transport: { type: 'http', url }, ...extra };
}

/** @param {import('node:http').Server} server @param {number} [port] @returns {Promise<void>} */
function listenLocal(server, port = 0) {
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(undefined)));
}

/** @param {import('node:http').Server} server @returns {Promise<void>} */
function closeLocal(server) {
  return new Promise((resolve) => server.close(() => resolve(undefined)));
}

/** Builds a manager with short back-off so failure tests run in milliseconds. */
/** @param {any[]} servers @param {any} [opts] */
function makeManager(servers, { env = {}, ...options } = {}) {
  const merged = { ...BASE_ENV, ...env };
  const config = validateConfig({ servers }, { env: merged });
  return createDownstreamManager({ config, env: merged, backoffBaseMs: 50, backoffCapMs: 400, ...options });
}

const names = (tools) => tools.map((t) => t.name).sort();

async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 25));
  }
}

test('discovers tools from the 2025-era fixture through the initialize fallback', async () => {
  const fx = await startLegacyServer();
  const changes = [];
  const manager = makeManager([entry('legacy', fx.url)], { onToolsChanged: (id, tools) => changes.push([id, names(tools)]) });
  try {
    await manager.start();
    const status = manager.getStatus('legacy');
    assert.equal(status.health, 'ok');
    assert.equal(status.available, true);
    assert.equal(status.protocolVersion, '2025-11-25');
    assert.equal(status.discover, null, 'a 2025 server has no discover result');
    const { tools, available } = manager.getTools('legacy');
    assert.equal(available, true);
    assert.deepEqual(names(tools), names(LEGACY_TOOLS));
    assert.equal(tools.find((t) => t.name === 'echo').annotations.readOnlyHint, true);
    assert.deepEqual(changes, [['legacy', names(LEGACY_TOOLS)]]);
  } finally {
    await manager.stop();
    await fx.stop();
  }
});

test('discovers tools from the 2026-era stateless fixture and persists its discover result', async () => {
  const fx = await startStatelessServer();
  const manager = makeManager([entry('stateless', fx.url)]);
  try {
    await manager.start();
    const status = manager.getStatus('stateless');
    assert.equal(status.health, 'ok');
    assert.equal(status.protocolVersion, '2026-07-28');
    assert.equal(typeof status.discover, 'object');
    assert.deepEqual(names(manager.getTools('stateless').tools), names(STATELESS_TOOLS));
  } finally {
    await manager.stop();
    await fx.stop();
  }
});

test('discovery follows pagination cursors across every page', async () => {
  const fx = await startLegacyServer({ pageSize: 1 });
  const manager = makeManager([entry('paged', fx.url)]);
  try {
    await manager.start();
    assert.deepEqual(names(manager.getTools('paged').tools), names(LEGACY_TOOLS));
    assert.equal(fx.requests.filter((r) => r.method === 'tools/list').length, LEGACY_TOOLS.length);
  } finally {
    await manager.stop();
    await fx.stop();
  }
});

test('rediscovery with an unchanged list does not notify onToolsChanged again', async () => {
  const fx = await startLegacyServer();
  let notifications = 0;
  const manager = makeManager([entry('legacy', fx.url)], { onToolsChanged: () => { notifications += 1; } });
  try {
    await manager.start();
    await manager.discover('legacy');
    assert.equal(notifications, 1);
  } finally {
    await manager.stop();
    await fx.stop();
  }
});

test('header auth sends the configured header on every request', async () => {
  const fx = await startLegacyServer({ token: 'secret-1' });
  const manager = makeManager([entry('hdr', fx.url, {
    auth: { mode: 'header', name: 'Authorization', valueEnv: 'DOWNSTREAM_KEY' },
  })], { env: { DOWNSTREAM_KEY: 'Bearer secret-1' } });
  try {
    await manager.start();
    assert.equal(manager.getStatus('hdr').health, 'ok');
    assert.ok(fx.requests.length > 0);
    assert.ok(fx.requests.every((r) => r.authorization === 'Bearer secret-1'));
  } finally {
    await manager.stop();
    await fx.stop();
  }
});

test('a wrong header value leaves the server unavailable', async () => {
  const fx = await startLegacyServer({ token: 'secret-1' });
  const manager = makeManager([entry('hdr', fx.url, {
    auth: { mode: 'header', name: 'Authorization', valueEnv: 'DOWNSTREAM_KEY' },
  })], { env: { DOWNSTREAM_KEY: 'Bearer wrong' } });
  try {
    await manager.start();
    const status = manager.getStatus('hdr');
    assert.equal(status.available, false);
    assert.notEqual(status.health, 'ok');
    assert.ok(status.lastError);
  } finally {
    await manager.stop();
    await fx.stop();
  }
});

test('client_credentials: the token is fetched once, cached, and sent as Bearer', async () => {
  const tokenCalls = [];
  const tokenServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      tokenCalls.push({ method: req.method, auth: req.headers.authorization, body: new URLSearchParams(body) });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'tok-1', token_type: 'Bearer', expires_in: 3600 }));
    });
  });
  await listenLocal(tokenServer);
  const tokenUrl = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (tokenServer.address()).port}/token`;
  const fx = await startLegacyServer({ token: 'tok-1' });
  let manager = null;
  try {
    manager = makeManager([entry('svc', fx.url, {
      auth: { mode: 'client_credentials', tokenUrl, clientId: 'gw', clientSecretEnv: 'GW_SECRET', resource: fx.url, scope: 'mcp' },
    })], { env: { GW_SECRET: 'shh' } });
    await manager.start();
    await manager.discover('svc');
    await manager.discover('svc');
    assert.equal(manager.getStatus('svc').health, 'ok');
    assert.equal(tokenCalls.length, 1, 'the token endpoint is called once');
    assert.equal(tokenCalls[0].method, 'POST');
    assert.equal(tokenCalls[0].body.get('grant_type'), 'client_credentials');
    assert.equal(tokenCalls[0].body.get('scope'), 'mcp');
    assert.equal(tokenCalls[0].auth, `Basic ${Buffer.from('gw:shh').toString('base64')}`);
    assert.ok(fx.requests.every((r) => r.authorization === 'Bearer tok-1'));
  } finally {
    await manager?.stop();
    await fx.stop();
    tokenServer.closeAllConnections();
    await closeLocal(tokenServer);
  }
});

test('a server that never answers times out and is reported degraded', async () => {
  const blackhole = http.createServer(() => {});
  await listenLocal(blackhole);
  const url = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (blackhole.address()).port}/mcp`;
  const manager = makeManager([entry('slow', url, { limits: { timeoutMs: 300, maxResultBytes: 1024 } })]);
  try {
    const started = Date.now();
    await manager.start();
    assert.ok(Date.now() - started < 5000, 'start() is bounded by the timeout');
    const status = manager.getStatus('slow');
    assert.equal(status.health, 'degraded');
    assert.equal(status.available, false);
    assert.match(status.lastError, /^\w+: /);
  } finally {
    await manager.stop();
    blackhole.closeAllConnections();
    await closeLocal(blackhole);
  }
});

test('a down server keeps its last tools as unavailable, backs off, and recovers', async () => {
  const fx = await startLegacyServer();
  // Failures are only noticed on a refresh, so use the shortest allowed refresh interval.
  const manager = makeManager([entry('legacy', fx.url)], { env: { GATEWAY_REFRESH_INTERVAL_MS: '1000' } });
  let restarted = null;
  try {
    await manager.start();
    assert.equal(manager.getStatus('legacy').health, 'ok');

    await fx.stop();
    await waitFor(() => manager.getStatus('legacy').health === 'down', 10_000);
    const down = manager.getStatus('legacy');
    assert.equal(down.available, false);
    assert.ok(down.consecutiveFailures >= 3);
    // Back-off after the third failure is at least 4 x the base (50 ms).
    assert.ok(down.nextAttemptAt - down.lastAttemptAt >= 200, 'delay grows with the failure count');

    const held = manager.getTools('legacy');
    assert.equal(held.available, false);
    assert.deepEqual(names(held.tools), names(LEGACY_TOOLS), 'last known tools are kept');
    await assert.rejects(manager.callTool('legacy', 'echo', { text: 'x' }), DownstreamUnavailableError);

    restarted = await startLegacyServer({ port: fx.port });
    await waitFor(() => manager.getStatus('legacy').health === 'ok', 10_000);
    assert.equal(manager.getStatus('legacy').available, true);
    assert.equal(manager.getStatus('legacy').consecutiveFailures, 0);
  } finally {
    await manager.stop();
    await restarted?.stop();
  }
});

test('callTool forwards to the server and rejects tools that were not discovered', async () => {
  const legacy = await startLegacyServer();
  const stateless = await startStatelessServer();
  const manager = makeManager([entry('legacy', legacy.url), entry('stateless', stateless.url)]);
  try {
    await manager.start();
    const echoed = await manager.callTool('legacy', 'echo', { text: 'hi' });
    assert.equal(echoed.content[0].text, 'hi');
    const sum = await manager.callTool('stateless', 'sum', { a: 2, b: 3 });
    assert.equal(sum.content[0].text, '5');
    await assert.rejects(manager.callTool('legacy', 'no_such_tool', {}), /unknown tool/);
  } finally {
    await manager.stop();
    await legacy.stop();
    await stateless.stop();
  }
});

test('a disabled server is validated but never contacted', async () => {
  let hits = 0;
  const counter = http.createServer((_req, res) => { hits += 1; res.writeHead(500).end(); });
  await listenLocal(counter);
  const port = /** @type {import('node:net').AddressInfo} */ (counter.address()).port;
  const manager = makeManager([entry('off', `http://127.0.0.1:${port}/mcp`, { enabled: false })]);
  try {
    await manager.start();
    await manager.discover('off');
    assert.equal(hits, 0);
    assert.equal(manager.getStatus('off').enabled, false);
    assert.equal(manager.getStatus('off').available, false);
  } finally {
    await manager.stop();
    counter.closeAllConnections();
    await closeLocal(counter);
  }
});

test('unknown server ids are rejected, and getTools returns null for them', async () => {
  const manager = makeManager([]);
  await assert.rejects(manager.discover('nope'), /unknown downstream server/);
  assert.equal(manager.getTools('nope'), null);
  assert.deepEqual(manager.listStatus(), []);
});

test('the refresh interval comes from GATEWAY_REFRESH_INTERVAL_MS and is validated', () => {
  assert.equal(parseRefreshInterval(undefined), DEFAULT_REFRESH_INTERVAL_MS);
  assert.equal(DEFAULT_REFRESH_INTERVAL_MS, 600000);
  assert.equal(parseRefreshInterval('60000'), 60000);
  assert.throws(() => parseRefreshInterval('5'), /GATEWAY_REFRESH_INTERVAL_MS/);
  assert.throws(() => parseRefreshInterval('10m'), /GATEWAY_REFRESH_INTERVAL_MS/);
  const config = validateConfig({ servers: [] }, { env: {} });
  assert.throws(() => createDownstreamManager({ config, env: { GATEWAY_REFRESH_INTERVAL_MS: 'x' } }), /GATEWAY_REFRESH_INTERVAL_MS/);
});

test('a 2026-era server reconnects with its stored discover verdict after an outage', async () => {
  const fx = await startStatelessServer();
  const manager = makeManager([entry('stateless', fx.url)], { env: { GATEWAY_REFRESH_INTERVAL_MS: '1000' } });
  let restarted = null;
  try {
    await manager.start();
    assert.equal(manager.getStatus('stateless').protocolVersion, '2026-07-28');
    await fx.stop();
    await waitFor(() => manager.getStatus('stateless').health === 'down', 10_000);
    restarted = await startStatelessServer({ port: fx.port });
    await waitFor(() => manager.getStatus('stateless').health === 'ok', 10_000);
    assert.equal(manager.getStatus('stateless').protocolVersion, '2026-07-28');
    assert.deepEqual(names(manager.getTools('stateless').tools), names(STATELESS_TOOLS));
  } finally {
    await manager.stop();
    await restarted?.stop();
  }
});

test('a degraded server reconnects lazily on callTool once it is reachable again', async () => {
  const fx = await startStatelessServer();
  const manager = makeManager([entry('stateless', fx.url)]);
  let restarted = null;
  try {
    await manager.start();
    assert.equal(manager.getStatus('stateless').health, 'ok');

    // One failed refresh makes the server degraded: the session is gone, but it is not yet down.
    await fx.stop();
    await manager.discover('stateless');
    assert.equal(manager.getStatus('stateless').health, 'degraded');

    // Still unreachable: the lazy attempt fails and the call is refused as unavailable.
    await assert.rejects(manager.callTool('stateless', 'sum', { a: 1, b: 2 }), DownstreamUnavailableError);

    restarted = await startStatelessServer({ port: fx.port });
    const result = await manager.callTool('stateless', 'sum', { a: 1, b: 2 });
    assert.equal(result.content[0].text, '3');
    assert.equal(manager.getStatus('stateless').health, 'ok');
    assert.equal(manager.getStatus('stateless').available, true);
  } finally {
    await manager.stop();
    await restarted?.stop();
  }
});

test('a down server fails fast on callTool without attempting a connection', async () => {
  const fx = await startLegacyServer();
  const manager = makeManager([entry('legacy', fx.url)]);
  try {
    await manager.start();
    await fx.stop();
    for (let i = 0; i < 3; i += 1) await manager.discover('legacy');
    assert.equal(manager.getStatus('legacy').health, 'down');

    const before = manager.getStatus('legacy').lastAttemptAt;
    await assert.rejects(manager.callTool('legacy', 'echo', { text: 'x' }), DownstreamUnavailableError);
    assert.equal(manager.getStatus('legacy').lastAttemptAt, before, 'no reconnect was attempted');
  } finally {
    await manager.stop();
  }
});
