// End to end through /mcp: invoke_capability against both fixture servers, with the downstream
// manager, the catalogue, the invoker and the audit log wired as server.js wires them.
import test from 'node:test';
import assert from 'node:assert/strict';
import pino from 'pino';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createApp } from '../src/app.js';
import { createCatalogue } from '../src/catalogue/index.js';
import { createDownstreamManager } from '../src/downstream/manager.js';
import { validateConfig } from '../src/config.js';
import { startLegacyServer } from './fixtures/legacy-server.js';
import { startStatelessServer } from './fixtures/stateless-server.js';
import { listen } from './helpers.js';

const ENV = { GATEWAY_ALLOW_INSECURE_DOWNSTREAM: 'true' };

/**
 * Starts both fixtures and the gateway. `env` holds the gateway's environment (limits), `statelessLimits`
 * overrides the limits of the stateless server, and `logs` collects every log line as text.
 * @param {{ env?: Record<string, string>, statelessLimits?: object }} [options]
 */
async function startStack({ env = {}, statelessLimits } = {}) {
  const legacy = await startLegacyServer();
  const stateless = await startStatelessServer();
  const logs = [];
  const logger = pino({ level: 'info' }, { write: (line) => { logs.push(line); } });
  const config = validateConfig({
    servers: [
      { id: 'legacy', title: 'Legacy', transport: { type: 'http', url: legacy.url } },
      {
        id: 'stateless',
        title: 'Stateless',
        transport: { type: 'http', url: stateless.url },
        ...(statelessLimits ? { limits: statelessLimits } : {}),
      },
    ],
  }, { env: ENV });
  let manager;
  const catalogue = createCatalogue({ config, isAvailable: (id) => Boolean(manager?.getTools(id)?.available) });
  manager = createDownstreamManager({
    config,
    env: { ...ENV, ...env },
    logger,
    backoffBaseMs: 50,
    backoffCapMs: 400,
    onToolsChanged: (id, tools) => catalogue.ingest(id, tools),
  });
  await manager.start();
  const app = createApp({ config, env, logger, manager, catalogue });
  const h = await listen(app);
  return {
    url: h.url,
    manager,
    legacy,
    stateless,
    logs,
    async stop() {
      await h.close();
      await manager.stop();
      await legacy.stop();
      await stateless.stop();
    },
  };
}

async function connect(url) {
  const client = new Client({ name: 'gateway-invoke-e2e', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`)));
  return client;
}

/**
 * Calls invoke_capability. The result is typed loosely because the assertions read structured fields.
 * @param {Client} client @param {string} id @param {Record<string, unknown>} [args] @returns {Promise<any>}
 */
function invoke(client, id, args) {
  return client.callTool({ name: 'invoke_capability', arguments: { id, ...(args ? { arguments: args } : {}) } });
}

/** @param {any} result */
const textOf = (result) => result.content.map((c) => c.text ?? '').join('\n');

/** The audit lines written so far. @param {string[]} logs */
function auditLines(logs) {
  return logs.map((line) => JSON.parse(line)).filter((entry) => entry.audit === 'invoke');
}

test('a successful invoke passes the downstream result through and is audited', async () => {
  const stack = await startStack();
  const client = await connect(stack.url);
  try {
    const result = await invoke(client, 'stateless.sum', { a: 2, b: 3 });
    assert.notEqual(result.isError, true);
    assert.equal(textOf(result), '5');
    const [line] = auditLines(stack.logs);
    assert.equal(line.outcome, 'ok');
    assert.equal(line.capability, 'stateless.sum');
    assert.equal(line.server, 'stateless');
    assert.equal(line.sub, 'anonymous');
    assert.equal(typeof line.durationMs, 'number');
  } finally {
    await client.close().catch(() => {});
    await stack.stop();
  }
});

test('structuredContent from the downstream is passed through', async () => {
  const stack = await startStack();
  const client = await connect(stack.url);
  try {
    const result = await invoke(client, 'stateless.structured', { value: 'x' });
    assert.deepEqual(result.structuredContent, { value: 'x' });
    assert.equal(textOf(result), 'value x');
  } finally {
    await client.close().catch(() => {});
    await stack.stop();
  }
});

test('a downstream tool error (isError) is passed through as the tool result, not a gateway error', async () => {
  const stack = await startStack();
  const client = await connect(stack.url);
  try {
    const result = await invoke(client, 'stateless.fail');
    assert.equal(result.isError, true);
    assert.equal(textOf(result), 'boom');
    assert.equal(result.structuredContent, undefined);
    assert.equal(auditLines(stack.logs)[0].outcome, 'tool_error');
  } finally {
    await client.close().catch(() => {});
    await stack.stop();
  }
});

test('arguments are validated against the pinned schema before any downstream call', async () => {
  const stack = await startStack();
  const client = await connect(stack.url);
  try {
    const before = stack.legacy.requests.length;
    const result = await invoke(client, 'legacy.echo', { text: 12345 });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.error, 'invalid_arguments');
    assert.match(result.structuredContent.message, /^arguments do not match the input schema: \/text /);
    assert.doesNotMatch(result.structuredContent.message, /12345/, 'argument values are never echoed');
    assert.equal(stack.legacy.requests.length, before, 'no downstream request was made');

    const missing = await invoke(client, 'legacy.echo', {});
    assert.match(missing.structuredContent.message, /required property 'text'/);
    assert.equal(auditLines(stack.logs).at(-1).outcome, 'invalid');
  } finally {
    await client.close().catch(() => {});
    await stack.stop();
  }
});

test('a hidden tool is denied by id with the same answer as an unknown id', async () => {
  const stack = await startStack();
  const client = await connect(stack.url);
  try {
    const before = stack.stateless.requests.length;
    const hidden = await invoke(client, 'stateless.delete_file', { path: '/x' });
    const unknown = await invoke(client, 'stateless.does_not_exist', {});
    assert.equal(hidden.isError, true);
    assert.deepEqual(hidden.content, unknown.content);
    assert.equal(hidden.structuredContent, undefined);
    assert.equal(textOf(hidden), 'Capability not found.');
    assert.equal(stack.stateless.requests.length, before, 'no downstream request for a hidden tool');
    const outcomes = auditLines(stack.logs).map((line) => line.outcome);
    assert.deepEqual(outcomes, ['denied', 'denied']);
  } finally {
    await client.close().catch(() => {});
    await stack.stop();
  }
});

test('a result over maxResultBytes keeps the text up to the cap and says so', async () => {
  const stack = await startStack({ statelessLimits: { maxResultBytes: 4000 } });
  const client = await connect(stack.url);
  try {
    const result = await invoke(client, 'stateless.blob', { chars: 10000, imageBytes: 0 });
    const size = Buffer.byteLength(JSON.stringify(result));
    assert.ok(size <= 4000, `result is ${size} bytes`);
    assert.equal(result.structuredContent, undefined);
    const text = result.content[0].text;
    assert.ok(text.length > 0 && text.length < 10000, 'text was cut');
    assert.match(result.content.at(-1).text, /truncated at 4000 bytes/);
  } finally {
    await client.close().catch(() => {});
    await stack.stop();
  }
});

test('an image block that does not fit is replaced by a short note', async () => {
  const stack = await startStack({ statelessLimits: { maxResultBytes: 4000 } });
  const client = await connect(stack.url);
  try {
    const result = await invoke(client, 'stateless.blob', { chars: 100, imageBytes: 10000 });
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 4000);
    assert.ok(result.content.every((block) => block.type === 'text'), 'no image block is returned');
    assert.match(result.content.map((b) => b.text).join('\n'), /image content omitted/);
    assert.match(result.content[0].text, /^a{100}$/);
  } finally {
    await client.close().catch(() => {});
    await stack.stop();
  }
});

test('a slow downstream call times out as a tool error', async () => {
  const stack = await startStack({ statelessLimits: { timeoutMs: 300 } });
  const client = await connect(stack.url);
  try {
    const started = Date.now();
    const result = await invoke(client, 'stateless.slow', { ms: 5000 });
    assert.ok(Date.now() - started < 3000, 'the call was cut at the timeout');
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.error, 'timeout');
    const [line] = auditLines(stack.logs);
    assert.equal(line.outcome, 'timeout');
    assert.equal(line.errorClass, 'timeout');
  } finally {
    await client.close().catch(() => {});
    await stack.stop();
  }
});

test('downstream progress notifications reach the caller under its progress token', async () => {
  const stack = await startStack();
  const client = await connect(stack.url);
  try {
    const progress = [];
    const result = await client.callTool(
      { name: 'invoke_capability', arguments: { id: 'stateless.slow', arguments: { ms: 10 } } },
      { onprogress: (p) => progress.push(p) },
    );
    assert.notEqual(result.isError, true);
    assert.equal(textOf(result), 'slept 10');
    assert.ok(progress.some((p) => p.progress === 1 && p.total === 2), `progress seen: ${JSON.stringify(progress)}`);
  } finally {
    await client.close().catch(() => {});
    await stack.stop();
  }
});

test('cancelling the client call aborts the downstream call', async () => {
  const stack = await startStack();
  const client = await connect(stack.url);
  try {
    const pending = invoke(client, 'stateless.slow', { ms: 20000 }).catch((err) => err);
    await new Promise((resolve) => setTimeout(resolve, 200));
    // Closing the client drops the HTTP connection, which is the only cancellation the gateway sees.
    await client.close();
    await pending;
    const deadline = Date.now() + 5000;
    let line;
    while (!line && Date.now() < deadline) {
      line = auditLines(stack.logs)[0];
      if (!line) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(line, 'an audit line was written after the cancel');
    assert.equal(line.outcome, 'error');
    assert.equal(line.errorClass, 'cancelled');
  } finally {
    await client.close().catch(() => {});
    await stack.stop();
  }
});

test('the per-user rate limit refuses calls with no downstream request', async () => {
  const stack = await startStack({ env: { GATEWAY_RATE_LIMIT_PER_MIN: '3' } });
  const client = await connect(stack.url);
  try {
    for (let i = 0; i < 3; i += 1) {
      assert.notEqual((await invoke(client, 'stateless.sum', { a: i, b: 1 })).isError, true);
    }
    const before = stack.stateless.requests.length;
    const limited = await invoke(client, 'stateless.sum', { a: 1, b: 1 });
    assert.equal(limited.isError, true);
    assert.equal(limited.structuredContent.error, 'rate_limited');
    assert.equal(stack.stateless.requests.length, before, 'no downstream call for a refused invoke');
    assert.equal(auditLines(stack.logs).at(-1).outcome, 'rate_limited');
  } finally {
    await client.close().catch(() => {});
    await stack.stop();
  }
});

test('the concurrency cap refuses a second call while the first is in flight', async () => {
  const stack = await startStack({ env: { GATEWAY_MAX_CONCURRENT: '1' } });
  const first = await connect(stack.url);
  const second = await connect(stack.url);
  try {
    const running = invoke(first, 'stateless.slow', { ms: 600 });
    await new Promise((resolve) => setTimeout(resolve, 150));
    const refused = await invoke(second, 'stateless.sum', { a: 1, b: 2 });
    assert.equal(refused.structuredContent.error, 'rate_limited');
    assert.equal(textOf(await running), 'slept 600');
    // The slot is released when the first call ends.
    assert.equal(textOf(await invoke(second, 'stateless.sum', { a: 1, b: 2 })), '3');
  } finally {
    await first.close().catch(() => {});
    await second.close().catch(() => {});
    await stack.stop();
  }
});

test('audit lines carry only the fixed fields and never argument values', async () => {
  const stack = await startStack();
  const client = await connect(stack.url);
  try {
    await invoke(client, 'legacy.echo', { text: 'SECRET-ARGUMENT-VALUE' });
    await invoke(client, 'stateless.delete_file', { path: 'SECRET-PATH' });
    const raw = stack.logs.filter((line) => line.includes('"audit":"invoke"'));
    assert.equal(raw.length, 2);
    for (const line of raw) {
      assert.doesNotMatch(line, /SECRET/);
      const entry = JSON.parse(line);
      const allowed = new Set(['audit', 'sub', 'capability', 'server', 'outcome', 'durationMs', 'errorClass', 'level', 'time', 'msg', 'pid', 'hostname']);
      for (const key of Object.keys(entry)) assert.ok(allowed.has(key), `unexpected audit field ${key}`);
      for (const key of ['audit', 'sub', 'capability', 'server', 'outcome', 'durationMs']) assert.ok(key in entry, key);
    }
  } finally {
    await client.close().catch(() => {});
    await stack.stop();
  }
});
