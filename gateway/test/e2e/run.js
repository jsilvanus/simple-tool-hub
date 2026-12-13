// Live end-to-end run of the gateway against a running Tunnus (AUTH_MODE=oauth).
//
// Starts a stateless fixture downstream server, starts the gateway (src/server.js) with the
// e2e registry, signs in to Tunnus as the seeded client, and checks through /mcp that:
//   - a token with resource = the gateway URL reaches search_capabilities and invoke_capability,
//   - a token issued for another resource (listed for the same client) is rejected with 401,
//   - a request without a token is rejected with 401,
//   - the access token never appears in the gateway log.
//
// Env (all optional):
//   TUNNUS_ORIGIN   Tunnus origin, default http://127.0.0.1:4000 (issuer is <origin>/id)
//   TUNNUS_LOGS_CMD Command printing the Tunnus log, default "docker logs tunnus 2>&1"
//   GATEWAY_E2E_LOG Gateway log file, default gateway-e2e.log (relative to the gateway directory)
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync, openSync, closeSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { startStatelessServer } from '../fixtures/stateless-server.js';
import { createTunnusClient, decodeJwtPayload } from './tunnus-client.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const gatewayDir = path.resolve(here, '..', '..');
const seeded = JSON.parse(readFileSync(path.join(here, 'clients.json'), 'utf8'))[0];

const TUNNUS_ORIGIN = process.env.TUNNUS_ORIGIN || 'http://127.0.0.1:4000';
const ISSUER = `${TUNNUS_ORIGIN}/id`;
const GATEWAY_PORT = 3100;
const GATEWAY = `http://127.0.0.1:${GATEWAY_PORT}`;
const RESOURCE = `${GATEWAY}/mcp`;
/** Listed for the same client in clients.json; the gateway does not serve it. */
const OTHER_RESOURCE = `${GATEWAY}/other`;
const DOWNSTREAM_PORT = 3101;
const LOG_PATH = path.resolve(gatewayDir, process.env.GATEWAY_E2E_LOG || 'gateway-e2e.log');
const EMAIL = 'gateway.e2e.user@example.org';

/**
 * Polls `probe` until it returns a truthy value or the time runs out.
 * @template T
 * @param {() => Promise<T | undefined | null | false>} probe
 * @param {string} what
 * @param {number} [timeoutMs]
 * @returns {Promise<T>}
 */
async function waitFor(probe, what, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value) return /** @type {T} */ (value);
    } catch (err) {
      lastError = err;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`timed out waiting for ${what}${lastError ? `: ${/** @type {Error} */ (lastError).message}` : ''}`);
}

/**
 * Starts the gateway as a child process. Its stdout and stderr go to the log file.
 * @returns {{ child: import('node:child_process').ChildProcess, exited: Promise<void> }}
 */
function startGateway(downstreamUrl) {
  const fd = openSync(LOG_PATH, 'w');
  // A fixed environment, not a copy of this process's: the gateway must not inherit runner secrets.
  const child = spawn(process.execPath, ['src/server.js'], {
    cwd: gatewayDir,
    stdio: ['ignore', fd, fd],
    env: {
      PATH: process.env.PATH ?? '',
      PORT: String(GATEWAY_PORT),
      BASE_PATH: '',
      AUTH_MODE: 'oauth',
      OIDC_ISSUER: ISSUER,
      GATEWAY_RESOURCE_URL: RESOURCE,
      GATEWAY_ALLOW_INSECURE_DOWNSTREAM: 'true',
      GATEWAY_CONFIG: 'test/e2e/gateway.e2e.config.js',
      GATEWAY_E2E_DOWNSTREAM_URL: downstreamUrl,
      LOG_LEVEL: 'info',
    },
  });
  const exited = new Promise((resolve) => {
    child.once('exit', () => {
      closeSync(fd);
      resolve(undefined);
    });
  });
  return { child, exited };
}

/** @param {string} url @param {object} body @param {string} [token] */
function postMcp(url, body, token) {
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  if (token !== undefined) headers.authorization = `Bearer ${token}`;
  return fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
}

const tunnus = createTunnusClient({
  issuer: ISSUER,
  clientId: seeded.client_id,
  clientSecret: seeded.client_secret,
  redirectUri: seeded.redirect_uris[0],
  email: EMAIL,
  logsCmd: process.env.TUNNUS_LOGS_CMD || 'docker logs tunnus 2>&1',
});

const downstream = await startStatelessServer({ port: DOWNSTREAM_PORT });
const gateway = startGateway(downstream.url);
let mcp = null;
let exitCode = 0;

try {
  await waitFor(async () => (await fetch(`${GATEWAY}/health`)).ok, 'the gateway /health');

  // 1. Sign in through Tunnus and check the token's audience and groups.
  const token = await tunnus.accessToken(RESOURCE);
  const claims = decodeJwtPayload(token);
  assert.ok([].concat(claims.aud).includes(RESOURCE), 'token audience must be the gateway resource URL');
  assert.equal(claims.iss, ISSUER, 'token issuer must be the Tunnus issuer');
  assert.ok(Array.isArray(claims.groups) && claims.groups.includes('all'), 'token must carry the groups claim');

  // 2. The MCP endpoint with that token: discovery and invocation.
  mcp = new Client({ name: 'gateway-e2e', version: '0.0.0' });
  await mcp.connect(new StreamableHTTPClientTransport(new URL(RESOURCE), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  }));
  const { tools } = await mcp.listTools();
  const names = tools.map((t) => t.name).sort();
  assert.deepEqual(names, ['describe_capability', 'invoke_capability', 'search_capabilities']);

  // The downstream catalogue fills in the background after start-up, so search until it appears.
  const hit = await waitFor(async () => {
    const result = await mcp.callTool({ name: 'search_capabilities', arguments: { query: 'sum' } });
    const items = /** @type {any} */ (result.structuredContent)?.items ?? [];
    return items.find((i) => i.id === 'fixture.sum');
  }, 'fixture.sum in search_capabilities');
  assert.equal(hit.server, 'fixture');

  const invoked = await mcp.callTool({
    name: 'invoke_capability',
    arguments: { id: 'fixture.sum', arguments: { a: 2, b: 3 } },
  });
  assert.notEqual(invoked.isError, true, `invoke failed: ${JSON.stringify(invoked.content)}`);
  assert.equal(invoked.content.map((c) => /** @type {any} */ (c).text ?? '').join(''), '5');

  // 3. A token for another resource that the same client may use is not accepted here.
  const otherToken = await tunnus.accessToken(OTHER_RESOURCE);
  assert.ok([].concat(decodeJwtPayload(otherToken).aud).includes(OTHER_RESOURCE), 'Tunnus issued the wrong audience for the test token');
  const wrongAud = await postMcp(RESOURCE, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, otherToken);
  assert.equal(wrongAud.status, 401, 'a token for another audience must get 401');
  assert.match(wrongAud.headers.get('www-authenticate') ?? '', /error="invalid_token"/);

  // 4. No token at all.
  const anonymous = await postMcp(RESOURCE, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  assert.equal(anonymous.status, 401, 'a request without a token must get 401');

  // 5. The token never reaches the gateway log.
  const log = readFileSync(LOG_PATH, 'utf8');
  assert.ok(!log.includes(token) && !log.includes(otherToken), 'an access token appears in the gateway log');

  console.log('gateway e2e: ok');
} catch (err) {
  exitCode = 1;
  console.error('gateway e2e failed:', err instanceof Error ? err.message : err);
  if (existsSync(LOG_PATH)) console.error(`gateway log: ${LOG_PATH}`);
} finally {
  if (mcp) await mcp.close().catch(() => {});
  gateway.child.kill('SIGTERM');
  await gateway.exited;
  await downstream.stop();
}
process.exitCode = exitCode;
