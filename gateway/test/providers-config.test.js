// Config validation for connected-account providers (docs/mcp-gateway-plan.md section 7). No database needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { validateConfig } from '../src/config.js';

// Providers need the account settings too (DATABASE_URL, GATEWAY_PUBLIC_URL, GATEWAY_STATE_SECRET).
const ENV = {
  PROVIDER_SECRET: 'x'.repeat(20), GATEWAY_ALLOW_INSECURE_DOWNSTREAM: 'true',
  DATABASE_URL: 'postgres://gw@127.0.0.1/gw', GATEWAY_PUBLIC_URL: 'https://gw.example.test', GATEWAY_STATE_SECRET: 'y'.repeat(32),
};

/** A valid discovery provider; tests spread and override it. */
const discovery = {
  id: 'tunnus',
  title: 'Tunnus',
  issuer: 'https://tunnus.example.test',
  clientId: 'gateway-connect',
  clientSecretEnv: 'PROVIDER_SECRET',
  scopes: ['openid', 'offline_access'],
  resource: 'https://downstream.example.test/mcp',
};

const explicit = {
  id: 'plain-oauth',
  title: 'Plain OAuth',
  authorizationEndpoint: 'https://auth.example.test/authorize',
  tokenEndpoint: 'https://auth.example.test/token',
  revocationEndpoint: 'https://auth.example.test/revoke',
  clientId: 'gateway-connect',
  clientSecretEnv: 'PROVIDER_SECRET',
  scopes: ['files.read'],
};

const withProvider = (provider) => ({ servers: [], providers: [provider] });

test('a discovery provider is accepted, with defaults filled in', () => {
  const config = validateConfig(withProvider(discovery), { env: ENV });
  const [p] = config.providers;
  assert.equal(p.issuer, 'https://tunnus.example.test');
  assert.equal(p.authorizationEndpoint, null);
  assert.deepEqual(p.resource, ['https://downstream.example.test/mcp'], 'a single resource becomes a list');
  assert.equal(p.usePkce, true, 'PKCE is on by default');
  assert.equal(p.accountLabelClaim, null);
  assert.ok(Object.isFrozen(p) && Object.isFrozen(config.providers));
});

test('a list of resources is kept in order; no providers means an empty list', () => {
  const config = validateConfig(withProvider({ ...discovery, resource: ['https://a.example.test/mcp', 'https://b.example.test/mcp'] }), { env: ENV });
  assert.deepEqual(config.providers[0].resource, ['https://a.example.test/mcp', 'https://b.example.test/mcp']);
  assert.deepEqual(validateConfig({ servers: [] }, { env: ENV }).providers, []);
});

test('an explicit provider needs both endpoints and may add revocation, userinfo and an issuer identifier', () => {
  const [p] = validateConfig(withProvider(explicit), { env: ENV }).providers;
  assert.equal(p.tokenEndpoint, 'https://auth.example.test/token');
  assert.equal(p.revocationEndpoint, 'https://auth.example.test/revoke');
  assert.equal(p.issuer, null);
  assert.equal(validateConfig(withProvider({ ...explicit, issuer: 'https://auth.example.test' }), { env: ENV }).providers[0].issuer, 'https://auth.example.test');
  assert.throws(() => validateConfig(withProvider({ ...explicit, tokenEndpoint: undefined }), { env: ENV }), /needs both authorizationEndpoint and tokenEndpoint/);
});

test('a provider needs issuer or explicit endpoints, and not both shapes of metadata', () => {
  const bare = { ...discovery, issuer: undefined };
  assert.throws(() => validateConfig(withProvider(bare), { env: ENV }), /needs issuer, or authorizationEndpoint and tokenEndpoint/);
  assert.throws(() => validateConfig(withProvider({ ...discovery, revocationEndpoint: 'https://t.example.test/r' }), { env: ENV }), /only for explicit endpoints/);
  assert.throws(() => validateConfig(withProvider({ ...discovery, userinfoEndpoint: 'https://t.example.test/u' }), { env: ENV }), /only for explicit endpoints/);
});

test('the openid scope needs an issuer, because the ID token is checked against it', () => {
  assert.throws(
    () => validateConfig(withProvider({ ...explicit, scopes: ['openid'] }), { env: ENV }),
    /requests the openid scope, which needs issuer/,
  );
  assert.equal(validateConfig(withProvider({ ...explicit, scopes: ['openid'], issuer: 'https://auth.example.test' }), { env: ENV }).providers[0].scopes[0], 'openid');
});

test('provider ids follow the server id rules and are unique', () => {
  assert.throws(() => validateConfig(withProvider({ ...discovery, id: 'Tunnus' }), { env: ENV }), /must match/);
  assert.throws(() => validateConfig(withProvider({ ...discovery, id: 'a_b' }), { env: ENV }), /must match/);
  assert.throws(
    () => validateConfig({ servers: [], providers: [discovery, { ...explicit, id: 'tunnus' }] }, { env: ENV }),
    /duplicate provider id "tunnus"/,
  );
});

test('provider URLs must be https, or private http with the insecure flag; no credentials or query', () => {
  assert.throws(
    () => validateConfig(withProvider({ ...discovery, issuer: 'http://tunnus.example.test' }), { env: {} }),
    /must use https/,
  );
  assert.equal(
    validateConfig(withProvider({ ...discovery, issuer: 'http://127.0.0.1:9' }), { env: ENV }).providers[0].issuer,
    'http://127.0.0.1:9',
  );
  assert.throws(
    () => validateConfig(withProvider({ ...explicit, tokenEndpoint: 'https://user:pw@auth.example.test/token' }), { env: ENV }),
    /must not contain credentials/,
  );
  assert.throws(
    () => validateConfig(withProvider({ ...discovery, issuer: 'https://tunnus.example.test/?x=1' }), { env: ENV }),
    /must not have a query or fragment/,
  );
  assert.throws(
    () => validateConfig(withProvider({ ...discovery, resource: 'https://downstream.example.test/mcp#frag' }), { env: ENV }),
    /must not have a fragment \(RFC 8707\)/,
  );
});

test('the client secret must name an environment variable that is set', () => {
  assert.throws(() => validateConfig(withProvider({ ...discovery, clientSecretEnv: 'sk live-literal' }), { env: ENV }), /must be an environment variable name/);
  assert.throws(() => validateConfig(withProvider({ ...discovery, clientSecretEnv: 'UNSET_ONE' }), { env: ENV }), /UNSET_ONE, which is not set/);
});

test('scopes are a list without spaces; resources are a non-empty list when given as a list', () => {
  assert.throws(() => validateConfig(withProvider({ ...discovery, scopes: 'openid email' }), { env: ENV }), /must be an array/);
  assert.throws(() => validateConfig(withProvider({ ...discovery, scopes: ['read write'] }), { env: ENV }), /must not contain spaces/);
  assert.throws(() => validateConfig(withProvider({ ...discovery, resource: [] }), { env: ENV }), /non-empty array/);
});

test('the label claim is a plain claim name, and usePkce is a boolean', () => {
  assert.equal(validateConfig(withProvider({ ...discovery, accountLabelClaim: 'preferred_username' }), { env: ENV }).providers[0].accountLabelClaim, 'preferred_username');
  assert.throws(() => validateConfig(withProvider({ ...discovery, accountLabelClaim: 'a b' }), { env: ENV }), /must be a claim name/);
  assert.equal(validateConfig(withProvider({ ...discovery, usePkce: false }), { env: ENV }).providers[0].usePkce, false);
  assert.throws(() => validateConfig(withProvider({ ...discovery, usePkce: 'no' }), { env: ENV }), /must be true or false/);
});

test('unknown provider keys and a non-array providers value are refused', () => {
  assert.throws(() => validateConfig(withProvider({ ...discovery, tokenUrl: 'https://x.example.test' }), { env: ENV }), /unknown key "tokenUrl"/);
  assert.throws(() => validateConfig({ servers: [], providers: discovery }, { env: ENV }), /providers must be an array/);
});

test('user mode on a server needs AUTH_MODE=oauth, so each call has a signed-in gateway user', () => {
  const server = { id: 's', title: 's', transport: { type: 'http', url: 'https://s.example.test/mcp' }, auth: { mode: 'user', provider: 'tunnus' } };
  assert.throws(() => validateConfig({ servers: [server], providers: [discovery] }, { env: ENV }), /need AUTH_MODE=oauth/);
  assert.doesNotThrow(() => validateConfig({ servers: [server], providers: [discovery] }, { env: { ...ENV, AUTH_MODE: 'oauth' } }));
});
