/**
 * Test fixture: a 2025-era MCP server over Streamable HTTP.
 *
 * It is written as plain JSON-RPC so tests do not need SDK v1. It has the 2025 behaviour the
 * gateway must handle: `initialize` issues an `Mcp-Session-Id`, later requests must carry it, GET
 * (the optional server-to-client stream) is refused with 405, and unknown methods such as
 * `server/discover` get -32601, so auto negotiation falls back to `initialize`.
 *
 * Options: `port` (0 for ephemeral), `pageSize` (tools per tools/list page, default 50), and
 * `token` (when set, every request needs `Authorization: Bearer <token>`).
 */
import http from 'node:http';

/** Closes keep-alive sockets too, so the port is free and close() resolves. @returns {Promise<void>} */
function closeServer(server) {
  return new Promise((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
}
import { randomUUID } from 'node:crypto';

export const LEGACY_PROTOCOL_VERSION = '2025-11-25';

export const LEGACY_TOOLS = [
  {
    name: 'echo',
    description: 'Return the given text.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'add_item',
    description: 'Add an item to the list.',
    inputSchema: { type: 'object', properties: { item: { type: 'string' } }, required: ['item'] },
  },
  {
    name: 'remove_item',
    description: 'Remove an item from the list.',
    inputSchema: { type: 'object', properties: { item: { type: 'string' } }, required: ['item'] },
    annotations: { destructiveHint: true },
  },
];

const KNOWN_METHODS = new Set(['initialize', 'notifications/initialized', 'ping', 'tools/list', 'tools/call']);

function rpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

/**
 * @param {{ port?: number, pageSize?: number, token?: string | null }} [options]
 * @returns {Promise<{ url: string, port: number, requests: { method: string, authorization: string | undefined }[], stop: () => Promise<void> }>}
 */
export function startLegacyServer({ port = 0, pageSize = 50, token = null } = {}) {
  const sessions = new Set();
  const requests = [];
  const items = [];

  const server = http.createServer(async (req, res) => {
    const authorization = req.headers.authorization;
    if (token && authorization !== `Bearer ${token}`) {
      res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end();
      return;
    }
    if (req.method === 'GET') {
      res.writeHead(405).end();
      return;
    }
    if (req.method === 'DELETE') {
      const id = req.headers['mcp-session-id'];
      if (id) sessions.delete(id);
      res.writeHead(200).end();
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }

    let message;
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      message = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify(rpcError(null, -32700, 'Parse error')));
      return;
    }
    requests.push({ method: message.method, authorization });

    const send = (status, body, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body));
    };

    if (message.id === undefined) {
      // Notifications get 202 with no body.
      res.writeHead(202).end();
      return;
    }
    if (!KNOWN_METHODS.has(message.method)) {
      send(200, rpcError(message.id, -32601, `Method not found: ${message.method}`));
      return;
    }
    if (message.method === 'initialize') {
      const sessionId = randomUUID();
      sessions.add(sessionId);
      send(200, rpcResult(message.id, {
        protocolVersion: LEGACY_PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'legacy-fixture', version: '1.0.0' },
      }), { 'mcp-session-id': sessionId });
      return;
    }
    if (!sessions.has(req.headers['mcp-session-id'])) {
      res.writeHead(400, { 'content-type': 'application/json' })
        .end(JSON.stringify(rpcError(message.id, -32000, 'Bad Request: missing or unknown session')));
      return;
    }
    if (message.method === 'ping') {
      send(200, rpcResult(message.id, {}));
      return;
    }
    if (message.method === 'tools/list') {
      const offset = message.params?.cursor === undefined ? 0 : Number(message.params.cursor);
      if (!Number.isInteger(offset) || offset < 0 || offset > LEGACY_TOOLS.length) {
        send(200, rpcError(message.id, -32602, 'Invalid cursor'));
        return;
      }
      const page = LEGACY_TOOLS.slice(offset, offset + pageSize);
      const next = offset + pageSize < LEGACY_TOOLS.length ? { nextCursor: String(offset + pageSize) } : {};
      send(200, rpcResult(message.id, { tools: page, ...next }));
      return;
    }
    if (message.method === 'tools/call') {
      const { name, arguments: args = {} } = message.params ?? {};
      if (name === 'echo') {
        send(200, rpcResult(message.id, { content: [{ type: 'text', text: String(args.text ?? '') }] }));
      } else if (name === 'add_item' || name === 'remove_item') {
        if (name === 'add_item') items.push(String(args.item));
        else items.splice(items.indexOf(String(args.item)), 1);
        send(200, rpcResult(message.id, { content: [{ type: 'text', text: `${name} ok` }] }));
      } else {
        send(200, rpcError(message.id, -32602, `Unknown tool: ${name}`));
      }
      return;
    }
    // notifications/initialized carries no id and was handled above.
    send(200, rpcResult(message.id, {}));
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
