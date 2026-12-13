import test from 'node:test';
import assert from 'node:assert/strict';
import { browserLoginConfig } from '../src/account/config.js';
import { createApp } from '../src/app.js';
import { validateConfig } from '../src/config.js';
import { listen, rawConfig } from './helpers.js';

const GOOD_ENV = {
  SESSION_SECRET: 'x'.repeat(40),
  OIDC_ISSUER: 'https://tunnus.example.test',
  OIDC_CLIENT_ID: 'gateway-browser',
  OIDC_CLIENT_SECRET: 's'.repeat(20),
  OIDC_REDIRECT_URI: 'https://gateway.example.test/gateway/auth/callback',
};

function recorder() {
  const warnings = [];
  return { warnings, logger: { warn: (obj, msg) => warnings.push({ obj, msg }) } };
}

test('nothing configured means browser login is off, silently', () => {
  const { warnings, logger } = recorder();
  assert.equal(browserLoginConfig({}, { basePath: '', hasDatabase: false, logger }), null);
  assert.equal(browserLoginConfig({}, { basePath: '', hasDatabase: true, logger }), null, 'a database alone is not a partial set');
  assert.deepEqual(warnings, []);
});

test('a partial set switches browser login off and logs the missing names, never the values', () => {
  const { warnings, logger } = recorder();
  const env = { ...GOOD_ENV, OIDC_CLIENT_SECRET: undefined };
  assert.equal(browserLoginConfig(env, { basePath: '/gateway', hasDatabase: true, logger }), null);
  assert.equal(warnings.length, 1);
  assert.deepEqual(warnings[0].obj.missing, ['OIDC_CLIENT_SECRET']);
  assert.ok(!JSON.stringify(warnings).includes(GOOD_ENV.SESSION_SECRET));
});

test('no database counts as a missing setting', () => {
  const { warnings, logger } = recorder();
  assert.equal(browserLoginConfig(GOOD_ENV, { basePath: '/gateway', hasDatabase: false, logger }), null);
  assert.deepEqual(warnings[0].obj.missing, ['DATABASE_URL']);
});

test('a complete set gives the browser client settings, with secure cookies for an https redirect', () => {
  const { logger } = recorder();
  const cfg = browserLoginConfig(GOOD_ENV, { basePath: '/gateway', hasDatabase: true, logger });
  assert.equal(cfg.issuer, 'https://tunnus.example.test');
  assert.equal(cfg.clientId, 'gateway-browser');
  assert.equal(cfg.redirectUri, 'https://gateway.example.test/gateway/auth/callback');
  assert.equal(cfg.secure, true);
});

test('a short SESSION_SECRET, a missing OIDC_ISSUER, and a redirect path that is not /auth/callback fail at startup', () => {
  const { logger } = recorder();
  const run = (env, basePath = '') => browserLoginConfig(env, { basePath, hasDatabase: true, logger });
  assert.throws(() => run({ ...GOOD_ENV, SESSION_SECRET: 'short' }, '/gateway'), /at least 32 characters/);
  assert.throws(() => run({ ...GOOD_ENV, OIDC_ISSUER: undefined }, '/gateway'), /requires OIDC_ISSUER/);
  assert.throws(() => run(GOOD_ENV, ''), /OIDC_REDIRECT_URI path must be \/auth\/callback/);
  assert.throws(() => run({ ...GOOD_ENV, OIDC_REDIRECT_URI: 'http://example.test/auth/callback' }, '/gateway'), /must use https/);
});

test('without a database the account routes do not exist, even with every browser setting present', async () => {
  const config = validateConfig(rawConfig(), { env: {} });
  const h = await listen(createApp({ config, env: { ...GOOD_ENV } }));
  try {
    assert.equal((await fetch(`${h.url}/account`)).status, 404);
    assert.equal((await fetch(`${h.url}/auth/login`, { redirect: 'manual' })).status, 404);
    assert.equal((await fetch(`${h.url}/auth/backchannel-logout`, { method: 'POST' })).status, 404);
  } finally {
    await h.close();
  }
});
