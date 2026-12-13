/**
 * Test fixture: a 2026-era stateless MCP server over Streamable HTTP, built on the SDK v2 server
 * package (`createMcpHandler`, legacy 'stateless'), as the gateway would meet it in production.
 *
 * Options: `port` (0 for ephemeral) and `token` (when set, every request needs
 * `Authorization: Bearer <token>`).
 */
import http from 'node:http';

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
];

function buildServer() {
  const server = new McpServer({ name: 'stateless-fixture', version: '1.0.0' });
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
  return server;
}

/**
 * @param {{ port?: number, token?: string | null }} [options]
 */
export function startStatelessServer({ port = 0, token = null } = {}) {
  const handler = createMcpHandler(() => buildServer(), {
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
        stop: () => closeServer(server),
      });
    });
  });
}
