import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { createCatalogue } from '../src/catalogue/index.js';
import { createDownstreamManager } from '../src/downstream/manager.js';
import { validateConfig } from '../src/config.js';
import { startLegacyServer } from './fixtures/legacy-server.js';
import { listen } from './helpers.js';

const TOKEN = 'admin-token-value-for-tests';
const ENV = { GATEWAY_ALLOW_INSECURE_DOWNSTREAM: 'true' };

function serverEntry(url, extra = {}) {
  return { id: 'docs', title: 'Docs', transport: { type: 'http', url }, ...extra };
}

/** A gateway with an admin token and a catalogue that already holds one pending capability. */
/** @param {{ env?: Record<string, string> }} [options] */
async function startAdmin({ env = { GATEWAY_ADMIN_TOKEN: TOKEN } } = {}) {
  const config = validateConfig({ servers: [serverEntry('https://docs.example/mcp')] }, { env: {} });
  const catalogue = createCatalogue({ config });
  const base = { inputSchema: { type: 'object' }, annotations: {} };
  catalogue.ingest('docs', [{ name: 'one', ...base }]);
  catalogue.ingest('docs', [{ name: 'one', ...base }, { name: 'two', ...base }]);
  const app = createApp({ config, env, catalogue });
  const h = await listen(app);
  return { ...h, catalogue };
}

const auth = (t) => ({ authorization: `Bearer ${t}` });

test('without GATEWAY_ADMIN_TOKEN the admin routes do not exist (404)', async () => {
  const h = await startAdmin({ env: {} });
  try {
    assert.equal((await fetch(`${h.url}/admin/servers`, { headers: auth(TOKEN) })).status, 404);
    assert.equal((await fetch(`${h.url}/admin/capabilities/docs.two/approve`, { method: 'POST', headers: auth(TOKEN) })).status, 404);
  } finally {
    await h.close();
  }
});

test('a missing, wrong or differently-schemed token gets 401', async () => {
  const h = await startAdmin();
  try {
    assert.equal((await fetch(`${h.url}/admin/servers`)).status, 401);
    assert.equal((await fetch(`${h.url}/admin/servers`, { headers: auth('wrong') })).status, 401);
    assert.equal((await fetch(`${h.url}/admin/servers`, { headers: auth(`${TOKEN}x`) })).status, 401);
    assert.equal((await fetch(`${h.url}/admin/servers`, { headers: { authorization: `Basic ${TOKEN}` } })).status, 401);
    const denied = await fetch(`${h.url}/admin/pending-approvals`, { headers: auth('wrong') });
    assert.equal(denied.headers.get('www-authenticate'), 'Bearer');
  } finally {
    await h.close();
  }
});

test('pending approvals are listed and approve re-pins them', async () => {
  const h = await startAdmin();
  try {
    const list = await (await fetch(`${h.url}/admin/pending-approvals`, { headers: auth(TOKEN) })).json();
    assert.deepEqual(list.items.map((i) => [i.id, i.status]), [['docs.two', 'pending']]);

    const ok = await fetch(`${h.url}/admin/capabilities/docs.two/approve`, { method: 'POST', headers: auth(TOKEN) });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { id: 'docs.two', status: 'approved' });
    const after = await (await fetch(`${h.url}/admin/pending-approvals`, { headers: auth(TOKEN) })).json();
    assert.deepEqual(after.items, []);

    const unknown = await fetch(`${h.url}/admin/capabilities/docs.missing/approve`, { method: 'POST', headers: auth(TOKEN) });
    assert.equal(unknown.status, 404);
  } finally {
    await h.close();
  }
});

test('servers and refresh work with a manager; an unknown server gives 404', async () => {
  const fx = await startLegacyServer();
  const config = validateConfig({ servers: [{ id: 'legacy', title: 'Legacy', transport: { type: 'http', url: fx.url } }] }, { env: ENV });
  const catalogue = createCatalogue({ config });
  const manager = createDownstreamManager({
    config, env: ENV, onToolsChanged: (id, tools) => catalogue.ingest(id, tools),
  });
  const app = createApp({ config, env: { GATEWAY_ADMIN_TOKEN: TOKEN }, manager, catalogue });
  const h = await listen(app);
  try {
    await manager.start();
    const servers = await (await fetch(`${h.url}/admin/servers`, { headers: auth(TOKEN) })).json();
    assert.equal(servers.servers[0].id, 'legacy');
    assert.equal(servers.servers[0].health, 'ok');
    assert.ok(servers.servers[0].toolCount > 0);

    const refreshed = await fetch(`${h.url}/admin/servers/legacy/refresh`, { method: 'POST', headers: auth(TOKEN) });
    assert.equal(refreshed.status, 200);
    assert.equal((await refreshed.json()).health, 'ok');

    const missing = await fetch(`${h.url}/admin/servers/nope/refresh`, { method: 'POST', headers: auth(TOKEN) });
    assert.equal(missing.status, 404);
  } finally {
    await h.close();
    await manager.stop();
    await fx.stop();
  }
});
