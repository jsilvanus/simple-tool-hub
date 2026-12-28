// @ts-nocheck: test stubs stand in for the real connection, manager and catalogue objects.
// Account choice in invoke, with an agent account beside the person's own (docs/gateway-tunnus.md, 10.4).
// The AI must use the agent's token only, never the person's, and a hand-off must not fall back to the person.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createInvoker } from '../src/invoke.js';
import { createUserLimiter } from '../src/limits.js';
import { validateConfig } from '../src/config.js';

const CONFIG = validateConfig({ servers: [{ id: 'svc', title: 'Svc', transport: { type: 'http', url: 'https://svc.example.com/mcp' } }] });
const USER = { sub: 'user-a', email: 'a@example.test', groups: [] };
const OWN = { id: 'own-1', providerId: 'fake', label: 'own', state: 'active', isDefault: true, isAgent: false };
const agent = (state = 'active') => ({ id: 'agent-1', providerId: 'fake', label: 'Kanttori-agentti', state, isDefault: false, isAgent: true });

const CAPABILITY = {
  serverId: 'svc', source: 'tool', toolName: 'do', inputSchema: { type: 'object' }, schemaHash: 'h-agent',
  requiresAccount: 'fake', readiness: 'ready',
};

/** Builds an invoker over stubbed accounts and a stubbed downstream; records which account's token was requested. */
function setup({ rows, handoffs = [] }) {
  const tokensRequested = [];
  const tokensUsed = [];
  const connections = {
    hasProvider: () => true,
    listForUser: async () => rows,
    getAccessToken: async (id) => { tokensRequested.push(id); return `tok-${id}`; },
    refreshAfterRejection: async () => { throw new Error('not expected'); },
  };
  const manager = {
    callAsUser: async (_server, { token }) => { tokensUsed.push(token); return { content: [{ type: 'text', text: 'ok' }] }; },
    callTool: async () => ({ content: [{ type: 'text', text: 'shared' }] }),
  };
  const handoff = {
    start: async ({ providerId, reconnect }) => { handoffs.push({ providerId, reconnect }); return { url: 'https://gw.example.test/connect', pending: 'p' }; },
    producedAccount: async () => null,
  };
  const invoker = createInvoker({
    catalogue: { canUse: () => true, isServerAvailable: () => true, describe: () => CAPABILITY },
    manager,
    config: CONFIG,
    limiter: createUserLimiter({ perMinute: 100, maxConcurrent: 10 }),
    connections,
    handoff,
  });
  const invoke = (account) => invoker.invoke({ user: USER, capabilityId: 'svc.do', arguments: {}, account });
  return { invoke, tokensRequested, tokensUsed, handoffs };
}

test('with an active agent beside the own default account, the call uses the agent token only', async () => {
  const env = setup({ rows: [OWN, agent()] });
  const result = await env.invoke();
  assert.notEqual(result.isError, true, JSON.stringify(result));
  assert.deepEqual(env.tokensRequested, ['agent-1']);
  assert.deepEqual(env.tokensUsed, ['tok-agent-1']);
});

test('naming the own account id while an agent exists is refused, and no token is requested', async () => {
  const env = setup({ rows: [OWN, agent()] });
  const result = await env.invoke('own-1');
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent?.error, 'not_found');
  assert.deepEqual(env.tokensRequested, []);
});

for (const state of ['suspended', 'reauthorization_required']) {
  test(`with the agent ${state}, the call hands off with reconnect and never uses the own account`, async () => {
    const handoffs = [];
    const env = setup({ rows: [OWN, agent(state)], handoffs });
    const result = await env.invoke();
    assert.ok(result.handoff, JSON.stringify(result));
    assert.deepEqual(handoffs, [{ providerId: 'fake', reconnect: true }]);
    assert.deepEqual(env.tokensRequested, [], 'no token was requested, own or agent');
    assert.deepEqual(env.tokensUsed, []);
  });
}

test('naming the own account id with a suspended agent is refused, not used', async () => {
  const env = setup({ rows: [OWN, agent('suspended')] });
  const result = await env.invoke('own-1');
  assert.equal(result.structuredContent?.error, 'not_found');
  assert.deepEqual(env.tokensRequested, []);
});
