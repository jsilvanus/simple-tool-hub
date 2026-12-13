/**
 * Test fixture: a 2026-era stateless MCP server over Streamable HTTP, built on the SDK v2 server
 * package (`createMcpHandler`, legacy 'stateless'), as the gateway would meet it in production.
 *
 * Options: `port` (0 for ephemeral) and `token` (when set, every request needs
 * `Authorization: Bearer <token>`).
 */
import http from 'node:http';
import { Buffer } from 'node:buffer';

/** Closes keep-alive sockets too, so the port is free and close() resolves. @returns {Promise<void>} */
function closeServer(server) {
  return new Promise((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
}
import { z } from 'zod';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';

export const STATELESS_TOOLS = [
  { name: 'get_time', description: 'Return the current time as an ISO string.', annotations: { readOnlyHint: true } },
  { name: 'delete_file', description: 'Delete a file.', annotations: { destructiveHint: true } },
  { name: 'sum', description: 'Add two numbers.' },
  { name: 'slow', description: 'Wait for the given milliseconds, reporting progress first.' },
  { name: 'blob', description: 'Return a text block and an image block of the given sizes.' },
  { name: 'structured', description: 'Return structuredContent and a text summary.' },
  { name: 'fail', description: 'Return a tool error result.' },
];

/**
 * Builds the fixture server. `extraTools` are registered after the fixed ones; each echoes its
 * arguments as text.
 * @param {{ name: string, description?: string }[]} [extraTools]
 */
function buildServer(extraTools = []) {
  const server = new McpServer({ name: 'stateless-fixture', version: '1.0.0' });
  for (const extra of extraTools) {
    server.registerTool(extra.name, {
      description: extra.description ?? `${extra.name} (added at runtime)`,
      inputSchema: z.object({ text: z.string().optional() }),
    }, async (args) => ({ content: [{ type: 'text', text: JSON.stringify(args) }] }));
  }
  server.registerTool('get_time', {
    description: STATELESS_TOOLS[0].description,
    annotations: STATELESS_TOOLS[0].annotations,
  }, async () => ({ content: [{ type: 'text', text: new Date(0).toISOString() }] }));
  server.registerTool('delete_file', {
    description: STATELESS_TOOLS[1].description,
    inputSchema: z.object({ path: z.string() }),
    annotations: STATELESS_TOOLS[1].annotations,
  }, async ({ path }) => ({ content: [{ type: 'text', text: `deleted ${path}` }] }));
  server.registerTool('sum', {
    description: STATELESS_TOOLS[2].description,
    inputSchema: z.object({ a: z.number(), b: z.number() }),
  }, async ({ a, b }) => ({ content: [{ type: 'text', text: String(a + b) }] }));
  server.registerTool('slow', {
    description: STATELESS_TOOLS[3].description,
    inputSchema: z.object({ ms: z.number().int().min(0).max(60000) }),
  }, async ({ ms }, ctx) => {
    const token = /** @type {any} */ (ctx.mcpReq)._meta?.progressToken;
    if (token !== undefined) {
      await ctx.mcpReq.notify({ method: 'notifications/progress', params: { progressToken: token, progress: 1, total: 2, message: 'halfway' } });
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve({ content: [{ type: 'text', text: `slept ${ms}` }] }), ms);
      ctx.mcpReq.signal.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(new Error('aborted'));
      }, { once: true });
    });
  });
  server.registerTool('blob', {
    description: STATELESS_TOOLS[4].description,
    inputSchema: z.object({ chars: z.number().int().min(0).max(1_000_000), imageBytes: z.number().int().min(0).max(1_000_000) }),
  }, async ({ chars, imageBytes }) => ({
    content: [
      { type: 'text', text: 'a'.repeat(chars) },
      { type: 'image', data: Buffer.alloc(imageBytes, 7).toString('base64'), mimeType: 'image/png' },
    ],
  }));
  server.registerTool('structured', {
    description: STATELESS_TOOLS[5].description,
    inputSchema: z.object({ value: z.string() }),
  }, async ({ value }) => ({
    content: [{ type: 'text', text: `value ${value}` }],
    structuredContent: { value },
  }));
  server.registerTool('fail', {
    description: STATELESS_TOOLS[6].description,
  }, async () => ({ isError: true, content: [{ type: 'text', text: 'boom' }] }));
  return server;
}

/**
 * @param {{ port?: number, token?: string | null, extraTools?: { name: string, description?: string }[] }} [options]
 *   `extraTools` is read on every request, so the returned `extraTools` array can be changed later;
 *   `notifyToolsChanged()` then publishes notifications/tools/list_changed on open subscriptions.
 */
export function startStatelessServer({ port = 0, token = null, extraTools = [] } = {}) {
  const handler = createMcpHandler(() => buildServer(extraTools), {
    legacy: 'stateless',
    onerror: () => {},
    logger: { debug: () => {}, warn: () => {} },
  });
  const mcpNode = toNodeHandler(handler);
  const requests = [];

  const server = http.createServer((req, res) => {
    const authorization = req.headers.authorization;
    requests.push({ method: req.method, authorization });
    if (token && authorization !== `Bearer ${token}`) {
      res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end();
      return;
    }
    mcpNode(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500).end();
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const actualPort = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
      resolve({
        url: `http://127.0.0.1:${actualPort}/mcp`,
        port: actualPort,
        requests,
        extraTools,
        notifyToolsChanged: () => handler.notify.toolsChanged(),
        stop: () => closeServer(server),
      });
    });
  });
}
