import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateConfig, loadConfig, isPrivateHost, effectiveExposeTools } from '../src/config.js';
import { rawConfig, baseServer } from './helpers.js';

const env = {};
const insecure = { GATEWAY_ALLOW_INSECURE_DOWNSTREAM: 'true' };

function rejects(raw, pattern, e = env) {
  assert.throws(() => validateConfig(raw, { env: e }), (err) =>
    err instanceof Error && err.message.startsWith('Invalid gateway config: ') && pattern.test(err.message));
}

test('valid config gets defaults and is frozen', () => {
  const cfg = validateConfig(rawConfig(), { env });
  const [s] = cfg.servers;
  assert.equal(s.id, 'docs');
  assert.equal(s.title, 'Docs');
  assert.equal(s.description, '');
  assert.equal(s.enabled, true);
  assert.deepEqual(s.transport, { type: 'http', url: 'https://mcp.example.com/mcp' });
  assert.deepEqual(s.groups, []);
  assert.deepEqual(s.auth, { mode: 'none' });
  assert.deepEqual(s.tools, { allow: [], deny: [], groups: {} });
  assert.deepEqual(s.policy, { readOnly: false, allowDestructive: false });
  assert.deepEqual(s.limits, { timeoutMs: 30000, maxResultBytes: 262144 });
  assert.equal(s.capabilityProvider, false);
  assert.equal(s.trustUpdates, false);
  assert.equal(s.requireApproval, true);
  assert.ok(Object.isFrozen(cfg));
  assert.ok(Object.isFrozen(s.groups));
  assert.ok(Object.isFrozen(s.transport));
});

test('empty server list is valid', () => {
  assert.deepEqual(validateConfig({ servers: [] }, { env }).servers, []);
});

test('explicit values override defaults', () => {
  const cfg = validateConfig(rawConfig({
    description: 'd', enabled: false, groups: ['staff'], policy: { readOnly: true, allowDestructive: true },
    limits: { timeoutMs: 5000, maxResultBytes: 1024 }, capabilityProvider: true, trustUpdates: true, requireApproval: false,
    tools: { allow: ['a*'], deny: ['b'], groups: { a1: ['ops'] } },
  }), { env });
  const [s] = cfg.servers;
  assert.equal(s.enabled, false);
  assert.deepEqual(s.groups, ['staff']);
  assert.deepEqual(s.policy, { readOnly: true, allowDestructive: true });
  assert.deepEqual(s.limits, { timeoutMs: 5000, maxResultBytes: 1024 });
  assert.equal(s.capabilityProvider, true);
  assert.equal(s.trustUpdates, true);
  assert.equal(s.requireApproval, false);
  assert.deepEqual(s.tools, { allow: ['a*'], deny: ['b'], groups: { a1: ['ops'] } });
});

test('rejects non-object config, unknown top-level keys and non-array servers', () => {
  rejects(null, /config must be an object/);
  rejects({ servers: [], extra: 1 }, /unknown key "extra"/);
  rejects({ servers: {} }, /servers must be an array/);
});

test('rejects unknown server keys', () => {
  rejects(rawConfig({ secret: 'x' }), /unknown key "secret"/);
});

test('rejects bad ids and duplicate ids', () => {
  rejects(rawConfig({ id: 'Docs' }), /must match/);
  rejects(rawConfig({ id: 'with_underscore' }), /must match/);
  rejects({ servers: [baseServer, { ...baseServer, title: 'Other' }] }, /duplicate server id "docs"/);
});

test('requires title and a transport', () => {
  rejects(rawConfig({ title: '' }), /title must be a non-empty string/);
  rejects({ servers: [{ id: 'docs', title: 'Docs' }] }, /transport must be an object/);
});

test('only http transport is accepted; stdio is deferred', () => {
  rejects(rawConfig({ transport: { type: 'stdio', command: 'x' } }), /"stdio" is not supported yet/);
  rejects(rawConfig({ transport: { type: 'sse', url: 'https://a.example.com' } }), /must be "http"/);
  rejects(rawConfig({ transport: { type: 'http', url: 'https://a.example.com', headers: {} } }), /unknown key "headers"/);
});

test('URLs must be https; http only for private hosts with the insecure flag', () => {
  rejects(rawConfig({ transport: { type: 'http', url: 'http://127.0.0.1:9/mcp' } }), /must use https/);
  assert.equal(validateConfig(rawConfig({ transport: { type: 'http', url: 'http://localhost:9/mcp' } }), { env: insecure }).servers[0].transport.url, 'http://localhost:9/mcp');
  rejects(rawConfig({ transport: { type: 'http', url: 'https://user:pw@a.example.com/mcp' } }), /must not contain credentials/);
  rejects(rawConfig({ transport: { type: 'http', url: 'not a url' } }), /not a valid URL/);
  const ok = validateConfig(rawConfig({ transport: { type: 'http', url: 'http://127.0.0.1:9/mcp' } }), { env: insecure });
  assert.equal(ok.servers[0].transport.url, 'http://127.0.0.1:9/mcp');
  rejects(rawConfig({ transport: { type: 'http', url: 'http://mcp.example.com/mcp' } }), /must use https/, insecure);
});

test('isPrivateHost recognises loopback, private and link-local addresses', () => {
  for (const h of ['localhost', 'api.localhost', '127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.1.1', '::1', 'fd00::1', 'fe80::1']) {
    assert.equal(isPrivateHost(h), true, h);
  }
  for (const h of ['8.8.8.8', '172.32.0.1', 'example.com', '2001:db8::1']) {
    assert.equal(isPrivateHost(h), false, h);
  }
});

test('auth header mode requires a valid header name and a set env var', () => {
  const auth = { mode: 'header', name: 'X-Api-Key', valueEnv: 'DOCS_KEY' };
  const cfg = validateConfig(rawConfig({ auth }), { env: { DOCS_KEY: 'v' } });
  assert.deepEqual(cfg.servers[0].auth, auth);
  rejects(rawConfig({ auth }), /DOCS_KEY, which is not set/);
  rejects(rawConfig({ auth: { mode: 'header', name: 'X Bad', valueEnv: 'DOCS_KEY' } }), /valid header name/, { DOCS_KEY: 'v' });
  rejects(rawConfig({ auth: { mode: 'header', name: 'X-Api-Key', valueEnv: 'lower-case' } }), /environment variable name/);
  rejects(rawConfig({ auth: { mode: 'header', name: 'X-Api-Key', valueEnv: 'DOCS_KEY', extra: 1 } }), /unknown key "extra"/, { DOCS_KEY: 'v' });
});

test('auth client_credentials needs exactly one of tokenUrl or issuer and a set secret env', () => {
  const base = { mode: 'client_credentials', clientId: 'gw', clientSecretEnv: 'DOCS_SECRET' };
  const full = { ...base, tokenUrl: 'https://auth.example.com/token', resource: 'https://mcp.example.com', scope: 'mcp' };
  const cfg = validateConfig(rawConfig({ auth: full }), { env: { DOCS_SECRET: 's' } });
  assert.deepEqual(cfg.servers[0].auth, { ...full, issuer: null });
  const byIssuer = validateConfig(rawConfig({ auth: { ...base, issuer: 'https://auth.example.com' } }), { env: { DOCS_SECRET: 's' } });
  const issuerAuth = /** @type {any} */ (byIssuer.servers[0].auth);
  assert.equal(issuerAuth.resource, null);
  assert.equal(issuerAuth.tokenUrl, null);
  rejects(rawConfig({ auth: full }), /DOCS_SECRET, which is not set/);
  rejects(rawConfig({ auth: { ...full, issuer: 'https://auth.example.com' } }), /exactly one of tokenUrl or issuer/, { DOCS_SECRET: 's' });
  rejects(rawConfig({ auth: base }), /exactly one of tokenUrl or issuer/, { DOCS_SECRET: 's' });
  rejects(rawConfig({ auth: { ...full, tokenUrl: 'http://auth.example.com/token' } }), /must use https/, { DOCS_SECRET: 's' });
});

test('auth user mode needs a configured provider and the account settings', () => {
  const provider = {
    id: 'tunnus', title: 'Tunnus', issuer: 'https://tunnus.example.test', clientId: 'gateway-connect',
    clientSecretEnv: 'PROVIDER_SECRET', scopes: ['openid'], resource: 'https://downstream.example.test/mcp',
  };
  const user = { mode: 'user', provider: 'tunnus' };
  const settings = {
    PROVIDER_SECRET: 'x'.repeat(20), DATABASE_URL: 'postgres://gw@127.0.0.1/gw', AUTH_MODE: 'oauth',
    GATEWAY_PUBLIC_URL: 'https://gw.example.test', GATEWAY_STATE_SECRET: 'y'.repeat(32),
  };
  const withUser = (extra = {}) => ({ ...rawConfig({ auth: user }), providers: [provider], ...extra });

  rejects(rawConfig({ auth: user }), /not a configured provider/, settings);
  rejects(withUser(), /need DATABASE_URL/, { ...settings, DATABASE_URL: undefined });
  rejects(withUser(), /need AUTH_MODE=oauth/, { ...settings, AUTH_MODE: 'none' });
  rejects(withUser(), /need GATEWAY_PUBLIC_URL/, { ...settings, GATEWAY_PUBLIC_URL: undefined });
  rejects(withUser(), /GATEWAY_STATE_SECRET, at least 32/, { ...settings, GATEWAY_STATE_SECRET: 'short' });
  const cfg = validateConfig(withUser(), { env: settings });
  assert.deepEqual(cfg.servers[0].auth, user);
  rejects(rawConfig({ auth: { mode: 'basic' } }), /mode must be one of none, header, client_credentials/);
});

test('tools filter, per-tool groups and policy are normalised', () => {
  rejects(rawConfig({ tools: { allow: 'x' } }), /allow must be an array/);
  rejects(rawConfig({ tools: { foo: [] } }), /unknown key "foo"/);
  rejects(rawConfig({ tools: { groups: { t: 'ops' } } }), /groups.t must be an array/);
  rejects(rawConfig({ policy: { readOnly: 'yes' } }), /readOnly must be true or false/);
  rejects(rawConfig({ policy: { allowDestructiveX: true } }), /unknown key/);
});

test('limits must be positive integers', () => {
  rejects(rawConfig({ limits: { timeoutMs: 0 } }), /timeoutMs must be a positive integer/);
  rejects(rawConfig({ limits: { maxResultBytes: 1.5 } }), /maxResultBytes must be a positive integer/);
  rejects(rawConfig({ limits: { maxResultBytes: '1' } }), /maxResultBytes must be a positive integer/);
});

test('loadConfig reads GATEWAY_CONFIG and validates it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-config-'));
  const file = path.join(dir, 'gateway.config.js');
  fs.writeFileSync(file, `export default { servers: [{ id: 'a', title: 'A', transport: { type: 'http', url: 'https://a.example.com' } }] };\n`);
  try {
    const cfg = await loadConfig({ GATEWAY_CONFIG: file });
    assert.equal(cfg.servers[0].id, 'a');
    await assert.rejects(loadConfig({}), /GATEWAY_CONFIG must name a config file/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('exposeTools defaults to generic at gateway level and inherits per server', () => {
  const cfg = validateConfig(rawConfig(), { env });
  assert.equal(cfg.exposeTools, 'generic');
  assert.equal(cfg.servers[0].exposeTools, null);
  assert.equal(effectiveExposeTools(cfg, cfg.servers[0]), 'generic');
});

test('exposeTools at gateway level and per server override, and the server value wins', () => {
  const cfg = validateConfig({
    exposeTools: 'direct',
    servers: [
      { ...baseServer, id: 'inherits' },
      { ...baseServer, id: 'generic-only', exposeTools: 'generic' },
      { ...baseServer, id: 'direct-only', exposeTools: 'direct' },
    ],
  }, { env });
  const [inherits, generic, direct] = cfg.servers;
  assert.equal(effectiveExposeTools(cfg, inherits), 'direct');
  assert.equal(effectiveExposeTools(cfg, generic), 'generic');
  assert.equal(effectiveExposeTools(cfg, direct), 'direct');
  const flipped = validateConfig({ exposeTools: 'generic', servers: [{ ...baseServer, exposeTools: 'direct' }] }, { env });
  assert.equal(effectiveExposeTools(flipped, flipped.servers[0]), 'direct');
});

test('exposeTools rejects any value other than generic or direct, at both levels', () => {
  rejects({ exposeTools: 'all', servers: [] }, /^Invalid gateway config: exposeTools must be one of generic, direct$/);
  rejects({ exposeTools: true, servers: [] }, /exposeTools must be one of generic, direct/);
  rejects({ exposeTools: null, servers: [] }, /exposeTools must be one of generic, direct/);
  rejects(rawConfig({ exposeTools: 'Direct' }), /servers\[docs\].exposeTools must be one of generic, direct/);
  rejects(rawConfig({ exposeTools: [] }), /exposeTools must be one of generic, direct/);
});

test('exposeTools is frozen with the rest of the config', () => {
  const cfg = validateConfig({ exposeTools: 'direct', servers: [] }, { env });
  assert.throws(() => { /** @type {any} */ (cfg).exposeTools = 'generic'; }, TypeError);
});

test('discoveries config validates, defaults servers to [], and freezes', () => {
  const cfg = validateConfig({
    discoveries: [{ url: 'https://tunnus.example.com' }],
  }, { env });
  assert.deepEqual(cfg.servers, []);
  assert.equal(cfg.discoveries.length, 1);
  assert.deepEqual(cfg.discoveries[0], {
    name: null,
    url: 'https://tunnus.example.com/',
    environments: [],
    groups: [],
    provider: null,
    trustUpdates: false,
    requireApproval: true,
  });
  assert.ok(Object.isFrozen(cfg.discoveries));
  assert.ok(Object.isFrozen(cfg.discoveries[0]));
});

test('discoveries config validates optional fields and rejects invalid entries', () => {
  const cfg = validateConfig({
    discoveries: [{
      name: 'tunnus-main',
      url: 'http://127.0.0.1:4000',
      environments: ['staging', 'production'],
      groups: ['staff'],
      trustUpdates: true,
      requireApproval: false,
    }],
  }, { env: insecure });
  assert.equal(cfg.discoveries[0].name, 'tunnus-main');
  assert.deepEqual(cfg.discoveries[0].environments, ['staging', 'production']);
  assert.deepEqual(cfg.discoveries[0].groups, ['staff']);
  assert.equal(cfg.discoveries[0].trustUpdates, true);
  assert.equal(cfg.discoveries[0].requireApproval, false);

  rejects({ discoveries: 'bad' }, /discoveries must be an array/);
  rejects({ discoveries: [{ url: 'https://t.example.com', extra: 1 }] }, /unknown key "extra"/);
  rejects({ discoveries: [{ url: 'http://tunnus.example.com' }] }, /must use https/);
  rejects({ discoveries: [{ url: 'https://t.example.com', provider: 'missing' }] }, /not a configured provider/);
  rejects({ discoveries: [{ url: 'https://t.example.com', provider: 'Bad_Id' }] }, /must match/);
});

test('loadConfig supports TUNNUS_DISCOVERY_URLS and TUNNUS_DISCOVERY_ENVIRONMENTS without GATEWAY_CONFIG', async () => {
  const cfg = await loadConfig({
    TUNNUS_DISCOVERY_URLS: 'https://a.example.com, http://127.0.0.1:8080 ',
    TUNNUS_DISCOVERY_ENVIRONMENTS: 'staging, production',
    GATEWAY_ALLOW_INSECURE_DOWNSTREAM: 'true',
  });
  assert.deepEqual(cfg.servers, []);
  assert.equal(cfg.discoveries.length, 2);
  assert.equal(cfg.discoveries[0].url, 'https://a.example.com/');
  assert.equal(cfg.discoveries[1].url, 'http://127.0.0.1:8080/');
  assert.deepEqual(cfg.discoveries[0].environments, ['staging', 'production']);
  assert.deepEqual(cfg.discoveries[1].environments, ['staging', 'production']);
});

test('loadConfig merges TUNNUS_DISCOVERY_URLS with GATEWAY_CONFIG discoveries', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-cfg-'));
  const file = path.join(dir, 'gateway.config.mjs');
  fs.writeFileSync(file, `export default { discoveries: [{ name: 'local', url: 'https://a.example.com/' }] };\n`);
  try {
    const cfg = await loadConfig({
      GATEWAY_CONFIG: file,
      TUNNUS_DISCOVERY_URLS: 'https://a.example.com/, https://b.example.com',
      TUNNUS_DISCOVERY_ENVIRONMENTS: 'staging',
    });
    assert.equal(cfg.discoveries.length, 2);
    assert.equal(cfg.discoveries[0].name, 'local');
    assert.equal(cfg.discoveries[1].url, 'https://b.example.com/');
    assert.deepEqual(cfg.discoveries[1].environments, ['staging']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
