import test from 'node:test';
import assert from 'node:assert/strict';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createApp } from '../src/app.js';
import { validateConfig } from '../src/config.js';
import { rawConfig, listen } from './helpers.js';

test('/mcp serves an MCP server named toolhub-gateway with only the capability tools', async () => {
  const config = validateConfig(rawConfig(), { env: {} });
  const h = await listen(createApp({ config, env: {} }));
  const client = new Client({ name: 'gateway-test', version: '0.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${h.url}/mcp`));
  try {
    await client.connect(transport);
    assert.equal(client.getServerVersion()?.name, 'toolhub-gateway');
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), ['describe_capability', 'invoke_capability', 'search_capabilities']);
  } finally {
    await client.close().catch(() => {});
    await h.close();
  }
});
