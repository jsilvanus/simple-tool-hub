import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { validateConfig } from '../src/config.js';
import { createApp } from '../src/app.js';
import { createStateStore, parseEnvironments } from '../src/state.js';
import {
  createDiscoveryManager,
  filterServicesByEnvironments,
  mapDiscoveredServices,
  resolveDiscoveryEndpoints,
} from '../src/discovery.js';
import { sign } from '../src/auth/session.js';
import { SESSION_COOKIE } from '../src/auth/index.js';

function startJsonServer(handler) {
  const srv = http.createServer(handler);
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => {
      const { port } = /** @type {import('node:net').AddressInfo} */ (srv.address());
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => srv.close(r)),
      });
    });
  });
}

test('resolveDiscoveryEndpoints normalizes base and explicit discovery URLs', () => {
  assert.deepEqual(resolveDiscoveryEndpoints('https://tunnus.example.org'), [
    'https://tunnus.example.org/api/v1/discovery',
    'https://tunnus.example.org/discovery',
  ]);
  assert.deepEqual(resolveDiscoveryEndpoints('https://tunnus.example.org/id/api/v1/discovery'), [
    'https://tunnus.example.org/id/api/v1/discovery',
  ]);
});

test('environment filtering keeps services without an environment label', () => {
  const source = { environments: ['staging'] };
  const services = [
    { id: 'legacy', name: 'Legacy', environment: null, endpoint_url: 'https://legacy.example.org' },
    { id: 'stage', name: 'Stage', environment: 'staging', endpoint_url: 'https://stage.example.org' },
    { id: 'prod', name: 'Prod', environment: 'production', endpoint_url: 'https://prod.example.org' },
  ];
  assert.deepEqual(filterServicesByEnvironments(source, services).map((s) => s.id), ['legacy', 'stage']);
});

test('MCP endpoint in discovery metadata is mapped to an MCP tool', () => {
  const source = { id: 't1', name: 'Tunnus', url: 'https://tunnus.example.org', enabled: true, createdAt: '' };
  const mapped = mapDiscoveredServices(source, {
    id: 'events',
    name: 'Events',
    type: 'events',
    endpoint_url: 'https://events.example.org',
    ui_url: 'https://events.example.org',
    metadata: { mcp: { endpoint: '/mcp' } },
  });
  assert.equal(mapped.length, 2);
  assert.equal(mapped[0].kind, 'app');
  assert.equal(mapped[0].url, 'https://events.example.org');
  assert.equal(mapped[1].kind, 'mcp');
  assert.equal(mapped[1].url, 'https://events.example.org/mcp');
});

test('state store persists multiple discoveries and manual apps across reloads', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'toolhub-state-'));
  const file = path.join(dir, 'state.json');
  try {
    const s1 = await createStateStore(file, {
      initialDiscoveries: [{ name: 'Primary Tunnus', url: 'https://tunnus1.example.org' }],
    });
    assert.equal(s1.listDiscoveries().length, 1);
    const d2 = await s1.addDiscovery({ name: 'Secondary Tunnus', url: 'https://tunnus2.example.org' });
    const a1 = await s1.addManualApp({
      title: 'Manual Portal',
      url: 'https://portal.example.org',
      kind: 'app',
      groups: 'staff',
    });

    const s2 = await createStateStore(file);
    assert.equal(s2.listDiscoveries().length, 2);
    assert.equal(s2.getDiscovery(d2.id)?.name, 'Secondary Tunnus');
    assert.equal(s2.listManualApps().length, 1);
    assert.deepEqual(s2.getManualApp(a1.id)?.groups, ['staff']);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('discovery manager syncs multiple Tunnus sources, handles 304 and transient errors', async () => {
  let failFirst = false;
  const tunnusA = await startJsonServer((req, res) => {
    if (failFirst) {
      res.writeHead(503);
      return res.end('down');
    }
    if (req.url === '/api/v1/discovery') {
      if (req.headers['if-none-match'] === '"v1"') {
        res.writeHead(304);
        return res.end();
      }
      res.writeHead(200, { 'content-type': 'application/json', etag: '"v1"' });
      return res.end(
        JSON.stringify({
          updated_at: '2026-12-16T10:00:00Z',
          services: [
            {
              id: 'palaute',
              name: 'Palaute',
              type: 'app',
              venue: 'riihimaki',
              environment: 'production',
              endpoint_url: 'https://palaute.example.org',
              metadata: { description: 'Feedback app' },
            },
            {
              id: 'ptv-mcp',
              name: 'PTV MCP',
              type: 'mcp',
              venue: 'riihimaki',
              environment: 'staging',
              endpoint_url: 'https://kehitys.example.org/ptv/mcp',
              capabilities: ['search', 'read'],
              metadata: { groups: ['staff'] },
            },
          ],
        }),
      );
    }
    res.writeHead(404).end();
  });

  const tunnusB = await startJsonServer((req, res) => {
    if (req.url === '/discovery') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(
        JSON.stringify({
          updated_at: '2026-12-16T11:00:00Z',
          services: [
            {
              id: 'media-mcp',
              name: 'Media MCP',
              type: 'mcp',
              endpoint_url: 'https://media.example.org/mcp',
            },
          ],
        }),
      );
    }
    res.writeHead(404).end();
  });

  try {
    const store = await createStateStore(null, {
      initialDiscoveries: [
        { name: 'Tunnus A', url: tunnusA.url },
        { name: 'Tunnus B', url: tunnusB.url },
      ],
    });
    const manager = createDiscoveryManager(store);
    await manager.syncAll();

    const tools = manager.getDiscoveredTools();
    assert.equal(tools.length, 3);
    assert.equal(tools.filter((t) => t.kind === 'mcp').length, 2);
    assert.equal(tools.filter((t) => t.kind === 'app').length, 1);

    // ETag 304 keeps tools
    await manager.syncAll();
    assert.equal(manager.getDiscoveredTools().length, 3);

    // Transient error keeps last-known tools and records error
    failFirst = true;
    await manager.syncAll();
    assert.equal(manager.getDiscoveredTools().length, 3);
    const statusA = manager.getDiscoveryStatuses().find((d) => d.name === 'Tunnus A');
    assert.equal(statusA?.status, 'error');
    assert.match(statusA?.lastError || '', /503/);
  } finally {
    await tunnusA.close();
    await tunnusB.close();
  }
});

test('admin UI/API enforces Tunnus admin group and surfaces discovered + manual apps', async () => {
  const tunnusSrv = await startJsonServer((req, res) => {
    if (req.url === '/api/v1/discovery') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(
        JSON.stringify({
          updated_at: '2026-12-16T12:00:00Z',
          services: [
            { id: 'vuorot', name: 'Vuorot', type: 'app', endpoint_url: 'https://vuorot.example.org' },
            { id: 'anno-mcp', name: 'Anno MCP', type: 'mcp', endpoint_url: 'https://vuosi.example.org/mcp', metadata: { groups: ['admins'] } },
          ],
        }),
      );
    }
    res.writeHead(404).end();
  });

  const secret = 's'.repeat(40);
  const config = validateConfig({ name: 'Riihimäki Hub', basePath: '/hub', adminGroups: ['admins'] });
  const store = await createStateStore(null);
  const discovery = createDiscoveryManager(store);
  const auth = { mode: /** @type {const} */ ('oidc'), secret, groupsClaim: 'groups', secure: false, oidc: /** @type {any} */ ({}) };
  const app = await createApp(config, { auth, store, discovery });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`;

  const staffCookie = `${SESSION_COOKIE}=${sign({ sub: 'u1', email: 'staff@example.org', groups: ['staff'] }, secret, 3600)}`;
  const adminCookie = `${SESSION_COOKIE}=${sign({ sub: 'u2', email: 'admin@example.org', groups: ['admins'] }, secret, 3600)}`;

  try {
    // Unauthenticated API -> 401
    assert.equal((await fetch(`${baseUrl}/hub/api/admin/state`)).status, 401);
    // Non-admin -> 403
    assert.equal((await fetch(`${baseUrl}/hub/api/admin/state`, { headers: { cookie: staffCookie } })).status, 403);
    assert.equal((await fetch(`${baseUrl}/hub/admin`, { headers: { cookie: staffCookie } })).status, 403);

    // Admin adds a Tunnus discovery via JSON API
    const addDisc = await fetch(`${baseUrl}/hub/api/admin/discoveries`, {
      method: 'POST',
      headers: { cookie: adminCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Main Tunnus', url: tunnusSrv.url }),
    });
    assert.equal(addDisc.status, 201);

    // Admin adds a manual app via HTML form
    const addApp = await fetch(`${baseUrl}/hub/admin/apps`, {
      method: 'POST',
      headers: { cookie: adminCookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        title: 'Katrina Manual',
        url: 'https://events.example.org',
        kind: 'app',
        description: 'Manual event portal',
      }).toString(),
      redirect: 'manual',
    });
    assert.equal(addApp.status, 302);

    // Staff user sees Vuorot + Katrina Manual, but NOT admins-only Anno MCP
    const staffCatRes = await fetch(`${baseUrl}/hub/api/catalog`, { headers: { cookie: staffCookie } });
    assert.equal(staffCatRes.status, 200);
    const staffCat = await staffCatRes.json();
    assert.equal(staffCat.apps.length, 2);
    assert.equal(staffCat.mcps.length, 0);

    // Admin sees all including Anno MCP + Admin link on landing page
    const adminCat = await (await fetch(`${baseUrl}/hub/api/catalog`, { headers: { cookie: adminCookie } })).json();
    assert.equal(adminCat.apps.length, 2);
    assert.equal(adminCat.mcps.length, 1);

    const landingHtml = await (await fetch(`${baseUrl}/hub/`, { headers: { cookie: adminCookie } })).text();
    assert.match(landingHtml, /\/hub\/admin/);
    assert.match(landingHtml, /Vuorot/);
    assert.match(landingHtml, /Anno MCP/);
    assert.match(landingHtml, /Katrina Manual/);
  } finally {
    await new Promise((r) => server.close(r));
    await tunnusSrv.close();
  }
});

test('multi-environment selection, filtering, ui_url/mcp_url mapping, and inline admin updates', async () => {
  assert.deepEqual(parseEnvironments('Production, staging , PRODUCTION'), ['production', 'staging']);
  assert.deepEqual(parseEnvironments([' Staging ', 'dev']), ['staging', 'dev']);
  assert.equal(parseEnvironments('  '), undefined);
  assert.equal(parseEnvironments([]), undefined);

  const tunnusSrv = await startJsonServer((req, res) => {
    if (req.url === '/api/v1/discovery') {
      if (req.headers['if-none-match'] === '"env-v1"') {
        res.writeHead(304);
        return res.end();
      }
      res.writeHead(200, { 'content-type': 'application/json', etag: '"env-v1"' });
      return res.end(
        JSON.stringify({
          updated_at: '2026-12-16T14:00:00Z',
          services: [
            {
              id: 'palaute-prod',
              name: 'Palaute Prod',
              type: 'app',
              environment: 'production',
              endpoint_url: 'https://palaute.example.org',
            },
            {
              id: 'palaute-stage',
              name: 'Palaute Stage',
              type: 'app',
              environment: 'staging',
              endpoint_url: 'https://kehitys.example.org/palaute',
            },
            {
              id: 'dual-svc',
              name: 'Dual Service',
              type: 'app',
              environment: 'development',
              ui_url: 'https://dev.example.org/dual',
              mcp_url: 'https://dev.example.org/dual/mcp',
            },
          ],
        }),
      );
    }
    res.writeHead(404).end();
  });

  const secret = 's'.repeat(40);
  const config = validateConfig({ name: 'Riihimäki Hub', basePath: '/hub', adminGroups: ['admins'] });
  const store = await createStateStore(null);
  const discovery = createDiscoveryManager(store);
  const auth = { mode: /** @type {const} */ ('oidc'), secret, groupsClaim: 'groups', secure: false, oidc: /** @type {any} */ ({}) };
  const app = await createApp(config, { auth, store, discovery });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`;
  const adminCookie = `${SESSION_COOKIE}=${sign({ sub: 'u2', email: 'admin@example.org', groups: ['admins'] }, secret, 3600)}`;

  try {
    // Unit check for ui_url + mcp_url surfacing both app and MCP tools
    const mappedDual = mapDiscoveredServices(
      { id: 't1', name: 'T', url: tunnusSrv.url, enabled: true, createdAt: '' },
      {
        id: 'dual',
        name: 'Dual',
        ui_url: 'https://dual.example.org',
        mcp_url: 'https://dual.example.org/mcp',
      },
    );
    assert.equal(mappedDual.length, 2);
    assert.equal(mappedDual[0].kind, 'app');
    assert.equal(mappedDual[0].url, 'https://dual.example.org');
    assert.equal(mappedDual[1].kind, 'mcp');
    assert.equal(mappedDual[1].url, 'https://dual.example.org/mcp');

    // Add discovery via HTML form with multiple environments (checkboxes + custom)
    const formBody = new URLSearchParams();
    formBody.append('name', 'Env Tunnus');
    formBody.append('url', tunnusSrv.url);
    formBody.append('environments', 'production');
    formBody.append('environmentsCustom', 'staging');

    const addRes = await fetch(`${baseUrl}/hub/admin/discoveries`, {
      method: 'POST',
      headers: { cookie: adminCookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: formBody.toString(),
      redirect: 'manual',
    });
    assert.equal(addRes.status, 302);

    const state1 = await (await fetch(`${baseUrl}/hub/api/admin/state`, { headers: { cookie: adminCookie } })).json();
    assert.equal(state1.discoveries.length, 1);
    const discId = state1.discoveries[0].id;
    assert.deepEqual(state1.discoveries[0].environments, ['production', 'staging']);
    assert.deepEqual(state1.discoveries[0].availableEnvironments, ['development', 'production', 'staging']);

    // Only production + staging services should appear in catalog
    const cat1 = await (await fetch(`${baseUrl}/hub/api/catalog`, { headers: { cookie: adminCookie } })).json();
    assert.deepEqual(
      cat1.apps.map((a) => a.title).sort(),
      ['Palaute Prod', 'Palaute Stage'],
    );
    assert.equal(cat1.mcps.length, 0);

    // Update environments via HTML inline edit route to include development (triggers 304 + re-filter)
    const editBody = new URLSearchParams();
    editBody.append('environments', 'production');
    editBody.append('environments', 'development');
    const editRes = await fetch(`${baseUrl}/hub/admin/discoveries/${discId}/environments`, {
      method: 'POST',
      headers: { cookie: adminCookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: editBody.toString(),
      redirect: 'manual',
    });
    assert.equal(editRes.status, 302);

    const cat2 = await (await fetch(`${baseUrl}/hub/api/catalog`, { headers: { cookie: adminCookie } })).json();
    assert.deepEqual(
      cat2.apps.map((a) => a.title).sort(),
      ['Dual Service', 'Palaute Prod'],
    );
    assert.deepEqual(
      cat2.mcps.map((m) => m.title),
      ['Dual Service (MCP)'],
    );

    // Update via JSON PATCH to empty array (all environments)
    const patchRes = await fetch(`${baseUrl}/hub/api/admin/discoveries/${discId}`, {
      method: 'PATCH',
      headers: { cookie: adminCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ environments: [] }),
    });
    assert.equal(patchRes.status, 200);
    const patched = await patchRes.json();
    assert.equal(patched.environments, undefined);

    const cat3 = await (await fetch(`${baseUrl}/hub/api/catalog`, { headers: { cookie: adminCookie } })).json();
    assert.equal(cat3.apps.length, 3);
    assert.equal(cat3.mcps.length, 1);

    // Admin HTML renders environment picker, available environments, and responsive data-labels
    const adminHtml = await (await fetch(`${baseUrl}/hub/admin`, { headers: { cookie: adminCookie } })).text();
    assert.match(adminHtml, /Edit environments/);
    assert.match(adminHtml, /Available: development, production, staging/);
    assert.match(adminHtml, /data-label="Environments"/);
  } finally {
    await new Promise((r) => server.close(r));
    await tunnusSrv.close();
  }
});
