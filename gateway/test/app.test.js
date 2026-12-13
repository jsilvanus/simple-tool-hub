import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import pino from 'pino';
import { createApp, normalizeBasePath } from '../src/app.js';
import { validateConfig } from '../src/config.js';
import { rawConfig, listen } from './helpers.js';

const config = validateConfig(rawConfig(), { env: {} });

async function start(env = {}, logger) {
  const app = createApp({ config, env, logger });
  return listen(app);
}

test('health returns ok', async () => {
  const h = await start();
  try {
    const r = await fetch(`${h.url}/health`);
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { status: 'ok' });
  } finally {
    await h.close();
  }
});

test('metrics is 404 when METRICS_TOKEN is unset', async () => {
  const h = await start();
  try {
    assert.equal((await fetch(`${h.url}/metrics`)).status, 404);
    assert.equal((await fetch(`${h.url}/metrics`, { headers: { authorization: 'Bearer ' } })).status, 404);
  } finally {
    await h.close();
  }
});

test('metrics requires the bearer token when set', async () => {
  const h = await start({ METRICS_TOKEN: 'metrics-secret-value' });
  try {
    assert.equal((await fetch(`${h.url}/metrics`)).status, 401);
    assert.equal((await fetch(`${h.url}/metrics`, { headers: { authorization: 'Bearer wrong' } })).status, 401);
    assert.equal((await fetch(`${h.url}/metrics`, { headers: { authorization: 'Basic metrics-secret-value' } })).status, 401);
    const ok = await fetch(`${h.url}/metrics`, { headers: { authorization: 'Bearer metrics-secret-value' } });
    assert.equal(ok.status, 200);
    const body = await ok.text();
    assert.match(body, /gateway_http_requests_total/);
    assert.match(body, /process_cpu/);
  } finally {
    await h.close();
  }
});

test('BASE_PATH mounts every route under the prefix only', async () => {
  const h = await start({ BASE_PATH: '/gw/' });
  try {
    assert.equal((await fetch(`${h.url}/health`)).status, 404);
    assert.equal((await fetch(`${h.url}/gw/health`)).status, 200);
    const mcp = await fetch(`${h.url}/gw/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.notEqual(mcp.status, 404);
  } finally {
    await h.close();
  }
});

test('normalizeBasePath matches the portal rules', () => {
  assert.equal(normalizeBasePath(undefined), '');
  assert.equal(normalizeBasePath('/'), '');
  assert.equal(normalizeBasePath('hub/'), '/hub');
  assert.equal(normalizeBasePath(' /a/b '), '/a/b');
});

test('unknown AUTH_MODE fails at startup; oauth needs its environment (see auth.test.js)', () => {
  assert.throws(() => createApp({ config, env: { AUTH_MODE: 'oidc' } }), /AUTH_MODE=oidc is not supported/);
  assert.throws(() => createApp({ config, env: { AUTH_MODE: 'oauth' } }), /AUTH_MODE=oauth requires OIDC_ISSUER/);
  assert.doesNotThrow(() => createApp({ config, env: { AUTH_MODE: 'none' } }));
});

test('request logs never contain request bodies or auth headers', async () => {
  const out = new PassThrough();
  let captured = '';
  out.on('data', (chunk) => { captured += chunk.toString(); });
  const logger = pino({ level: 'info' }, out);
  const h = await start({}, logger);
  try {
    await fetch(`${h.url}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer LEAKED-AUTH-VALUE' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { note: 'BODY-MARKER-XYZ' } }),
    });
    await fetch(`${h.url}/health`);
  } finally {
    await h.close();
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(captured, /"url":"\/health"/);
  assert.doesNotMatch(captured, /BODY-MARKER-XYZ/);
  assert.doesNotMatch(captured, /LEAKED-AUTH-VALUE/);
});

test('a manager must come with the catalogue it feeds', async () => {
  const { createCatalogue: make } = await import('../src/catalogue/index.js');
  const { createDownstreamManager } = await import('../src/downstream/manager.js');
  const manager = createDownstreamManager({ config, env: {} });
  assert.throws(() => createApp({ config, env: {}, manager }), /pass the catalogue/);
  assert.doesNotThrow(() => createApp({ config, env: {}, manager, catalogue: make({ config }) }));
});
