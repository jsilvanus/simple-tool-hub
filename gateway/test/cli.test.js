import test from 'node:test';
import assert from 'node:assert/strict';
import { run, formatTable } from '../src/cli.js';
import { createApp } from '../src/app.js';
import { createCatalogue } from '../src/catalogue/index.js';
import { createDownstreamManager } from '../src/downstream/manager.js';
import { validateConfig } from '../src/config.js';
import { startLegacyServer, LEGACY_TOOLS } from './fixtures/legacy-server.js';
import { listen } from './helpers.js';

const TOKEN = 'cli-admin-token-for-tests';
const ENV = { GATEWAY_ALLOW_INSECURE_DOWNSTREAM: 'true' };

/** A gateway with a real manager over the legacy fixture, and one extra tool awaiting approval. */
async function gateway() {
  const fx = await startLegacyServer();
  const config = validateConfig({ servers: [{ id: 'legacy', title: 'Legacy', transport: { type: 'http', url: fx.url } }] }, { env: ENV });
  let manager;
  const catalogue = createCatalogue({ config, isAvailable: (id) => Boolean(manager?.getTools(id)?.available) });
  manager = createDownstreamManager({ config, env: ENV, onToolsChanged: (id, tools) => catalogue.ingest(id, tools) });
  await manager.start();
  catalogue.ingest('legacy', [...LEGACY_TOOLS, { name: 'extra', inputSchema: { type: 'object' }, annotations: {} }]);
  const h = await listen(createApp({ config, env: { GATEWAY_ADMIN_TOKEN: TOKEN }, manager, catalogue }));
  return {
    ...h,
    async close() {
      await h.close();
      await manager.stop();
      await fx.stop();
    },
  };
}

/** Runs the CLI against a gateway and collects its output. */
/**
 * @param {string[]} args
 * @param {{ url?: string, token?: string }} [opts]
 */
async function cli(args, { url, token = TOKEN } = {}) {
  const out = [];
  const err = [];
  const env = { GATEWAY_URL: url, GATEWAY_ADMIN_TOKEN: token };
  const code = await run(args, { env, out: (s) => out.push(s), err: (s) => err.push(s) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

test('formatTable aligns columns', () => {
  assert.equal(formatTable(['A', 'BB'], [['x', 'yyy'], ['longer', 'z']]), 'A       BB\nx       yyy\nlonger  z');
});

test('usage errors exit 2 and print usage', async () => {
  const r = await cli(['frobnicate']);
  assert.equal(r.code, 2);
  assert.match(r.err, /Usage: gateway-admin/);
  assert.equal((await cli(['refresh'], { url: 'http://x' })).code, 2);
});

test('missing configuration exits 2 without printing the token', async () => {
  const out = [];
  const err = [];
  const code = await run(['servers'], { env: { GATEWAY_ADMIN_TOKEN: 'secret-value-123' }, out: (s) => out.push(s), err: (s) => err.push(s) });
  assert.equal(code, 2);
  assert.match(err.join(''), /GATEWAY_URL and GATEWAY_ADMIN_TOKEN/);
  assert.doesNotMatch(err.join(''), /secret-value-123/);
});

test('servers, pending-approvals and approve talk to the admin API', async () => {
  const h = await gateway();
  try {
    const servers = await cli(['servers'], { url: h.url });
    assert.equal(servers.code, 0);
    assert.match(servers.out, /ID\s+HEALTH\s+TOOLS\s+PENDING/);
    assert.match(servers.out, new RegExp(`legacy\\s+ok\\s+${LEGACY_TOOLS.length}\\s+1\\s+yes`));

    const pending = await cli(['pending-approvals'], { url: h.url });
    assert.match(pending.out, /legacy\.extra\s+pending\s+legacy/);

    const refreshed = await cli(['refresh', 'legacy'], { url: h.url });
    assert.equal(refreshed.code, 0);
    assert.match(refreshed.out, /legacy: health ok, \d+ tools/);

    const approved = await cli(['approve', 'legacy.extra'], { url: `${h.url}/` });
    assert.equal(approved.code, 0);
    assert.equal(approved.out, 'approved legacy.extra');

    assert.equal((await cli(['pending-approvals'], { url: h.url })).out, 'No capabilities are waiting for approval.');
  } finally {
    await h.close();
  }
});

test('a wrong token exits 1 with a message that does not echo the token', async () => {
  const h = await gateway();
  try {
    const r = await cli(['servers'], { url: h.url, token: 'not-the-token' });
    assert.equal(r.code, 1);
    assert.match(r.err, /unauthorized/);
    assert.doesNotMatch(r.err, /not-the-token/);
  } finally {
    await h.close();
  }
});

test('an unknown approve target exits 1', async () => {
  const h = await gateway();
  try {
    const r = await cli(['approve', 'docs.nothing'], { url: h.url });
    assert.equal(r.code, 1);
    assert.match(r.err, /not found/);
  } finally {
    await h.close();
  }
});
