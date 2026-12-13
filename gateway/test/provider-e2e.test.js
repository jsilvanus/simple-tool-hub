// End to end through /mcp: a provider's items are found with search_capabilities, described with
// describe_capability and invoked with invoke_capability (nested discovery, section 4 of the spec).
import test from 'node:test';
import assert from 'node:assert/strict';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createApp } from '../src/app.js';
import { listen } from './helpers.js';
import { startProviderStack } from './fixtures/provider-stack.js';

/**
 * A tool call with its result typed loosely: the assertions read structured fields.
 * @param {Client} client @param {string} name @param {Record<string, unknown>} [args] @returns {Promise<any>}
 */
function callOn(client, name, args) {
  return client.callTool({ name, ...(args ? { arguments: args } : {}) });
}

/** The gateway's app over a provider stack, plus a connected MCP client. */
async function startGateway(options = {}) {
  const stack = await startProviderStack(options);
  const app = createApp({
    config: stack.config,
    env: {},
    manager: stack.manager,
    catalogue: stack.catalogue,
    logger: undefined,
  });
  const http = await listen(app);
  const client = new Client({ name: 'provider-e2e', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${http.url}/mcp`)));
  return {
    stack,
    client,
    async stop() {
      await client.close().catch(() => {});
      await http.close();
      await stack.stop();
    },
  };
}

test('the gateway exposes only its three tools, and the provider contract tools are not among them', async () => {
  const gw = await startGateway();
  try {
    const { tools } = await gw.client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), ['describe_capability', 'invoke_capability', 'search_capabilities']);
  } finally {
    await gw.stop();
  }
});

test('nested discovery: search finds a provider item, describe explains it, invoke runs it through cp_invoke', async () => {
  const gw = await startGateway();
  try {
    const search = await callOn(gw.client, 'search_capabilities', { query: 'loans' });
    const found = search.structuredContent.items.find((item) => item.id === 'prov.loans.check');
    assert.ok(found, 'the provider item is found by search');
    assert.equal(found.server, 'prov');
    assert.equal(found.readiness, 'ready');
    assert.equal(search.structuredContent.items.some((item) => item.id === 'prov.loans.renew'), false, 'destructive items are hidden');

    const described = await callOn(gw.client, 'describe_capability', { id: found.id });
    assert.equal(described.structuredContent.source, 'provider');
    assert.equal(described.structuredContent.toolName, 'loans.check');
    assert.deepEqual(described.structuredContent.inputSchema, { type: 'object', properties: {} });

    const invoked = await callOn(gw.client, 'invoke_capability', { id: found.id, arguments: { day: 'monday' } });
    assert.notEqual(invoked.isError, true);
    assert.deepEqual(invoked.structuredContent, { ran: 'loans.check', arguments: { day: 'monday' } });
    assert.deepEqual(gw.stack.fx.invocations, [{ id: 'loans.check', arguments: { day: 'monday' } }]);
  } finally {
    await gw.stop();
  }
});

test('a requiresAccount item is found, described as unavailable, and refused on invoke', async () => {
  const gw = await startGateway();
  try {
    const described = await callOn(gw.client, 'describe_capability', { id: 'prov.loans.history' });
    assert.equal(described.structuredContent.readiness, 'unavailable');
    assert.equal(described.structuredContent.requiresAccount, 'library');

    const invoked = await callOn(gw.client, 'invoke_capability', { id: 'prov.loans.history' });
    assert.equal(invoked.isError, true);
    assert.equal(invoked.structuredContent.status, 'unavailable');
    assert.deepEqual(gw.stack.fx.invocations, []);
  } finally {
    await gw.stop();
  }
});

test('a provider error code reaches the AI client as a tool error with the mapped code', async () => {
  const gw = await startGateway();
  try {
    const invoked = await callOn(gw.client, 'invoke_capability', { id: 'prov.errors.forbidden' });
    assert.equal(invoked.isError, true);
    assert.equal(invoked.structuredContent.error, 'forbidden');
  } finally {
    await gw.stop();
  }
});

test('the reserved tools cannot be called through the gateway by name', async () => {
  const gw = await startGateway();
  try {
    let outcome = 'rejected';
    try {
      const result = await callOn(gw.client, 'cp_invoke', { id: 'loans.check', arguments: {} });
      outcome = result.isError === true ? 'tool_error' : 'ok';
    } catch {
      outcome = 'rejected';
    }
    assert.notEqual(outcome, 'ok', 'the gateway does not run cp_invoke for a client');
    assert.deepEqual(gw.stack.fx.invocations, []);
  } finally {
    await gw.stop();
  }
});
