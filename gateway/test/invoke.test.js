// Unit tests for the invoke engine: result cap, argument summaries, failure translation, the
// per-user limiter and audit lines. The e2e tests in invoke-e2e.test.js cover the same paths through /mcp.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { ProtocolError, SdkError, SdkErrorCode } from '@modelcontextprotocol/client';
import {
  capResult, createInvoker, parseInvokeLimits, summariseIssues, translateFailure, toolError, notFound,
  DEFAULT_RATE_LIMIT_PER_MIN, DEFAULT_MAX_CONCURRENT, TRUNCATION_RESERVE_BYTES,
} from '../src/invoke.js';
import { createUserLimiter, LIMIT_WINDOW_MS } from '../src/limits.js';
import { auditInvoke } from '../src/audit.js';
import { validateConfig } from '../src/config.js';

const size = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8');

test('capResult passes a small result through with only content, structuredContent and isError', () => {
  const raw = { content: [{ type: 'text', text: 'hi' }], structuredContent: { a: 1 }, isError: false, _meta: { extra: true } };
  assert.deepEqual(capResult(raw, 10_000), { content: [{ type: 'text', text: 'hi' }], structuredContent: { a: 1 }, isError: false });
});

test('capResult cuts text to fit, drops structuredContent and keeps isError', () => {
  const max = 2000;
  const result = capResult({ content: [{ type: 'text', text: 'x'.repeat(5000) }], structuredContent: { big: true }, isError: true }, max);
  assert.equal(result.structuredContent, undefined);
  assert.equal(result.isError, true);
  assert.ok(size(result) <= max, `size ${size(result)}`);
  assert.equal(result.content.at(-1).text, `[result truncated at ${max} bytes]`);
  const kept = result.content[0].text;
  assert.ok(kept.length > 0 && /^x+$/.test(kept));
});

test('capResult never splits a multi-byte character', () => {
  const max = TRUNCATION_RESERVE_BYTES + 200;
  const result = capResult({ content: [{ type: 'text', text: '€'.repeat(2000) }] }, max);
  const text = result.content[0].text;
  assert.ok([...text].every((ch) => ch === '€'), 'every kept character is whole');
  assert.ok(size(result) <= max);
});

test('capResult replaces non-text blocks that do not fit with a note and keeps the ones that do', () => {
  const max = 4000;
  const small = { type: 'image', data: 'AAAA', mimeType: 'image/png' };
  const large = { type: 'audio', data: 'B'.repeat(10_000), mimeType: 'audio/wav' };
  const result = capResult({ content: [small, large] }, max);
  assert.deepEqual(result.content[0], small);
  assert.match(result.content[1].text, /audio content omitted/);
  assert.ok(size(result) <= max);
});

test('summariseIssues reports at most five issues and never values', () => {
  const errors = Array.from({ length: 7 }, (_, i) => ({ instancePath: `/p${i}`, message: 'must be string' }));
  const text = summariseIssues(errors);
  assert.equal(text.split('; ').length, 6, 'five issues plus the "more" count');
  assert.match(text, /; and 2 more$/);
  assert.equal(summariseIssues([{ message: "must have required property 'x'" }]), "arguments must have required property 'x'");
});

test('translateFailure maps protocol errors, timeouts and unavailability to fixed codes', () => {
  const ctx = { callerAborted: false, timedOut: false, timeoutMs: 100 };
  const protocol = translateFailure(Object.assign(new Error('secret downstream text'), { code: -32021 }), ctx);
  assert.equal(protocol.errorClass, 'downstream_error');
  assert.equal(protocol.result.structuredContent.error, 'downstream_error');
  assert.match(protocol.result.structuredContent.message, /-32021/);
  assert.doesNotMatch(protocol.result.structuredContent.message, /secret/);

  const sdk = translateFailure(new SdkError(SdkErrorCode.RequestTimeout, 'timed out'), ctx);
  assert.equal(sdk.outcome, 'timeout');
  assert.equal(sdk.result.structuredContent.error, 'timeout');

  const timedOut = translateFailure(new Error('aborted'), { ...ctx, timedOut: true });
  assert.equal(timedOut.outcome, 'timeout');

  const generic = translateFailure(new Error('socket hang up'), ctx);
  assert.equal(generic.result.structuredContent.error, 'downstream_error');
  assert.equal(generic.result.structuredContent.message, 'the downstream call failed');
});

test('a ProtocolError from the SDK is also a downstream_error', () => {
  const failure = translateFailure(new ProtocolError(-32042, 'url elicitation required'), { callerAborted: false, timedOut: false, timeoutMs: 1 });
  assert.equal(failure.result.structuredContent.error, 'downstream_error');
  assert.match(failure.result.structuredContent.message, /-32042/);
});

test('parseInvokeLimits uses the defaults and rejects non-positive values', () => {
  assert.deepEqual(parseInvokeLimits({}), { perMinute: DEFAULT_RATE_LIMIT_PER_MIN, maxConcurrent: DEFAULT_MAX_CONCURRENT });
  assert.deepEqual(parseInvokeLimits({ GATEWAY_RATE_LIMIT_PER_MIN: '5', GATEWAY_MAX_CONCURRENT: '2' }), { perMinute: 5, maxConcurrent: 2 });
  assert.throws(() => parseInvokeLimits({ GATEWAY_RATE_LIMIT_PER_MIN: '0' }), /GATEWAY_RATE_LIMIT_PER_MIN/);
  assert.throws(() => parseInvokeLimits({ GATEWAY_MAX_CONCURRENT: 'many' }), /GATEWAY_MAX_CONCURRENT/);
});

test('the limiter enforces a sliding window and frees slots on release', () => {
  let t = 0;
  const limiter = createUserLimiter({ perMinute: 2, maxConcurrent: 10, now: () => t });
  const a = limiter.acquire('u');
  a.ok && a.release();
  assert.equal(limiter.acquire('u').ok, true);
  const third = limiter.acquire('u');
  assert.deepEqual(third, { ok: false, reason: 'rate' });
  t += LIMIT_WINDOW_MS + 1;
  assert.equal(limiter.acquire('u').ok, true, 'the window slid past the old calls');
  assert.equal(limiter.acquire('other').ok, true, 'limits are per key');
});

test('the limiter caps concurrency, ignores a double release and sweeps idle keys', () => {
  let t = 0;
  const limiter = createUserLimiter({ perMinute: 100, maxConcurrent: 1, now: () => t });
  const first = limiter.acquire('u');
  assert.equal(first.ok, true);
  assert.deepEqual(limiter.acquire('u'), { ok: false, reason: 'concurrency' });
  if (first.ok) {
    first.release();
    first.release();
  }
  const second = limiter.acquire('u');
  assert.equal(second.ok, true);
  if (second.ok) second.release();
  const last = limiter.acquire('u');
  assert.equal(last.ok, true);
  if (last.ok) last.release();
  t += LIMIT_WINDOW_MS * 2;
  limiter.acquire('someone-else');
  assert.equal(limiter.size(), 1, 'the idle key was swept');
});

test('auditInvoke writes only the fixed fields', () => {
  /** @type {object[]} */
  const lines = [];
  auditInvoke({ info: (obj, msg) => lines.push({ ...obj, msg }) }, {
    sub: 'abc', capability: 'legacy.echo', server: 'legacy', outcome: 'error', durationMs: 4, errorClass: 'timeout',
  });
  assert.deepEqual(lines, [{
    audit: 'invoke', sub: 'abc', capability: 'legacy.echo', server: 'legacy', outcome: 'error', durationMs: 4, errorClass: 'timeout', msg: 'audit',
  }]);
});

test('toolError and notFound have the documented shapes', () => {
  assert.deepEqual(toolError('timeout', 'slow'), {
    isError: true, content: [{ type: 'text', text: 'slow' }], structuredContent: { error: 'timeout', message: 'slow' },
  });
  assert.deepEqual(notFound(), { isError: true, content: [{ type: 'text', text: 'Capability not found.' }] });
});

/**
 * Runs invoker.invoke. The result is typed loosely because the assertions read structured fields.
 * @param {ReturnType<typeof createInvoker>} invoker @param {object} input @returns {Promise<any>}
 */
function invokeOn(invoker, input) {
  return invoker.invoke(/** @type {any} */ (input));
}

/** A catalogue stub that approves one capability with the given schema. */
function fakeCatalogue(capability) {
  return {
    canUse: () => true,
    isServerAvailable: () => true,
    describe: () => ({ readiness: 'ready', ...capability }),
  };
}

const CONFIG = validateConfig({ servers: [{ id: 'svc', title: 'Svc', transport: { type: 'http', url: 'https://svc.example.com/mcp' } }] });

function invokerWith({ catalogue, manager, logs = [] }) {
  return createInvoker({
    catalogue,
    manager,
    config: CONFIG,
    limiter: createUserLimiter({ perMinute: 100, maxConcurrent: 10 }),
    logger: { info: (obj, msg) => logs.push({ ...obj, msg }), warn() {}, error() {} },
  });
}

test('a schema that does not compile is an invalid_schema tool error', async () => {
  const logs = [];
  const invoker = invokerWith({
    catalogue: fakeCatalogue({ id: 'svc.bad', serverId: 'svc', toolName: 'bad', schemaHash: 'h-bad', inputSchema: { type: 'not-a-type' } }),
    manager: { callTool: async () => { throw new Error('must not be called'); } },
    logs,
  });
  const result = await invokeOn(invoker, { user: null, capabilityId: 'svc.bad', arguments: {} });
  assert.equal(result.structuredContent.error, 'invalid_schema');
  assert.equal(logs[0].outcome, 'error');
  assert.equal(logs[0].errorClass, 'invalid_schema');
});

test('the caller cancellation reaches the downstream call as an aborted signal', async () => {
  const logs = [];
  let seen = null;
  const invoker = invokerWith({
    catalogue: fakeCatalogue({ id: 'svc.wait', serverId: 'svc', toolName: 'wait', schemaHash: 'h-wait', inputSchema: { type: 'object' } }),
    manager: {
      callTool: (_server, _name, _args, { signal }) => new Promise((_resolve, reject) => {
        seen = signal;
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      }),
    },
    logs,
  });
  const controller = new AbortController();
  const pending = invokeOn(invoker, { user: null, capabilityId: 'svc.wait', arguments: {}, signal: controller.signal });
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  const result = await pending;
  assert.equal(seen.aborted, true);
  assert.equal(result.structuredContent.error, 'downstream_error');
  assert.equal(logs[0].errorClass, 'cancelled');
});

test('an invoke with no downstream manager is unavailable, not a crash', async () => {
  const logs = [];
  const invoker = invokerWith({
    catalogue: fakeCatalogue({ id: 'svc.x', serverId: 'svc', toolName: 'x', schemaHash: 'h-x', inputSchema: { type: 'object' } }),
    manager: undefined,
    logs,
  });
  const result = await invokeOn(invoker, { user: null, capabilityId: 'svc.x', arguments: {} });
  assert.equal(result.structuredContent.error, 'unavailable');
  assert.equal(logs[0].errorClass, 'unavailable');
});
