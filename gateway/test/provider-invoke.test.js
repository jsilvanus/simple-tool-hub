// invoke_capability for provider items (docs/capability-provider-v1.md sections 2.3, 2.4 and 3):
// routing through cp_invoke, the same checks, limits and audit as plain tools, and error mapping.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mapProviderErrorCode } from '../src/invoke.js';
import { startProviderStack } from './fixtures/provider-stack.js';

const textOf = (result) => result.content.map((c) => c.text ?? '').join('\n');

test('a provider item is invoked through cp_invoke with { id: itemId, arguments }', async () => {
  const stack = await startProviderStack();
  try {
    /** @type {any} */ const result = await stack.invoker.invoke({ user: null, capabilityId: 'prov.loans.check', arguments: { day: 'monday' } });
    assert.notEqual(result.isError, true);
    assert.equal(textOf(result), 'ran loans.check');
    assert.deepEqual(stack.fx.invocations, [{ id: 'loans.check', arguments: { day: 'monday' } }]);
    const [line] = stack.audit();
    assert.equal(line.capability, 'prov.loans.check');
    assert.equal(line.server, 'prov');
    assert.equal(line.outcome, 'ok');
  } finally {
    await stack.stop();
  }
});

test('the pinned input schema is checked before the provider is called', async () => {
  const stack = await startProviderStack();
  try {
    /** @type {any} */ const result = await stack.invoker.invoke({ user: null, capabilityId: 'prov.lookup', arguments: {} });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.error, 'invalid_arguments');
    assert.deepEqual(stack.fx.invocations, [], 'lookup is the plain tool here, so the provider is not called');
    /** @type {any} */ const plain = await stack.invoker.invoke({ user: null, capabilityId: 'prov.lookup', arguments: { q: 'x' } });
    assert.equal(textOf(plain), 'plain lookup x');
  } finally {
    await stack.stop();
  }
});

test('a provider error code is mapped to the gateway code, with the provider message', async () => {
  const stack = await startProviderStack();
  try {
    /** @type {any} */ const forbidden = await stack.invoker.invoke({ user: null, capabilityId: 'prov.errors.forbidden', arguments: undefined });
    assert.equal(forbidden.isError, true);
    assert.deepEqual(forbidden.structuredContent, { error: 'forbidden', message: 'the provider refused with forbidden' });
    assert.equal(stack.audit().at(-1).outcome, 'tool_error');
    assert.equal(stack.audit().at(-1).errorClass, 'forbidden');
  } finally {
    await stack.stop();
  }
});

test('an unknown provider error code is treated as unavailable', async () => {
  const stack = await startProviderStack();
  try {
    /** @type {any} */ const result = await stack.invoker.invoke({ user: null, capabilityId: 'prov.errors.teapot', arguments: undefined });
    assert.equal(result.structuredContent.error, 'unavailable');
    assert.equal(stack.audit().at(-1).errorClass, 'unavailable');
  } finally {
    await stack.stop();
  }
});

test('error codes map as the spec table says', () => {
  assert.equal(mapProviderErrorCode('unknown_capability'), 'not_found');
  assert.equal(mapProviderErrorCode('invalid_arguments'), 'invalid_arguments');
  assert.equal(mapProviderErrorCode('account_required'), 'account_required');
  assert.equal(mapProviderErrorCode('forbidden'), 'forbidden');
  assert.equal(mapProviderErrorCode('unavailable'), 'unavailable');
  assert.equal(mapProviderErrorCode('teapot'), 'unavailable');
  assert.equal(mapProviderErrorCode('toString'), 'unavailable', 'inherited names are not codes');
  assert.equal(mapProviderErrorCode(undefined), 'unavailable');
});

test('a requiresAccount item is refused as unavailable, without calling the provider', async () => {
  const stack = await startProviderStack();
  try {
    /** @type {any} */ const result = await stack.invoker.invoke({ user: null, capabilityId: 'prov.loans.history', arguments: {} });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.status, 'unavailable');
    assert.equal(result.structuredContent.error, 'unavailable');
    assert.deepEqual(stack.fx.invocations, []);
    const [line] = stack.audit();
    assert.equal(line.outcome, 'error');
    assert.equal(line.errorClass, 'unavailable');
  } finally {
    await stack.stop();
  }
});

test('a destructive provider item that is not allowed is not found, and the provider is not called', async () => {
  const stack = await startProviderStack();
  try {
    /** @type {any} */ const result = await stack.invoker.invoke({ user: null, capabilityId: 'prov.loans.renew', arguments: {} });
    assert.equal(result.isError, true);
    assert.equal(textOf(result), 'Capability not found.');
    assert.deepEqual(stack.fx.invocations, []);
    assert.equal(stack.audit()[0].outcome, 'denied');
  } finally {
    await stack.stop();
  }
});

test('an unknown provider item id is not found and does not reach the provider', async () => {
  const stack = await startProviderStack();
  try {
    /** @type {any} */ const result = await stack.invoker.invoke({ user: null, capabilityId: 'prov.loans.nope', arguments: {} });
    assert.equal(textOf(result), 'Capability not found.');
    assert.deepEqual(stack.fx.invocations, []);
  } finally {
    await stack.stop();
  }
});

test('the reserved tools are not capabilities, so invoking their names is not found', async () => {
  const stack = await startProviderStack();
  try {
    /** @type {any} */ const result = await stack.invoker.invoke({ user: null, capabilityId: 'prov.cp_invoke', arguments: {} });
    assert.equal(textOf(result), 'Capability not found.');
    assert.deepEqual(stack.fx.invocations, []);
  } finally {
    await stack.stop();
  }
});

test('the result size cap applies to provider results', async () => {
  const stack = await startProviderStack({ server: { limits: { timeoutMs: 30000, maxResultBytes: 400 } } });
  try {
    /** @type {any} */ const result = await stack.invoker.invoke({
      user: null, capabilityId: 'prov.loans.check', arguments: { pad: 'x'.repeat(1000) },
    });
    assert.equal(result.structuredContent, undefined, 'structuredContent is dropped when over the cap');
    assert.match(textOf(result), /result truncated at 400 bytes/);
  } finally {
    await stack.stop();
  }
});

test('invocations of provider items count against the per-user rate limit', async () => {
  const stack = await startProviderStack({ env: { GATEWAY_RATE_LIMIT_PER_MIN: '1' } });
  try {
    /** @type {any} */ const first = await stack.invoker.invoke({ user: null, capabilityId: 'prov.loans.check', arguments: {} });
    assert.notEqual(first.isError, true);
    /** @type {any} */ const second = await stack.invoker.invoke({ user: null, capabilityId: 'prov.loans.check', arguments: {} });
    assert.equal(second.structuredContent.error, 'rate_limited');
    assert.equal(stack.fx.invocations.length, 1);
  } finally {
    await stack.stop();
  }
});
