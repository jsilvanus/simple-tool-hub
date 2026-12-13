/**
 * Test fixture: a downstream server in user mode. Its one tool, `whoami`, needs a bearer token. The token
 * is checked against the fake provider's userinfo endpoint, and the tool answers with the subject the
 * provider returned, so a test can see which user's token reached the server. tools/list needs no token,
 * as the gateway's discovery is anonymous.
 *
 * Plain JSON-RPC, stateless (no session id), so it does not need either SDK. Options:
 * - `userinfoUrl`: the provider's userinfo endpoint.
 * - `port` (0 for ephemeral).
 * The returned `state` is mutable: `rejectNext` makes the next tools/call answer 401 that many times.
 */
import http from 'node:http';

const LEGACY_PROTOCOL_VERSION = '2025-11-25';
const TOOL = {
  name: 'whoami',
  description: 'Answer with the subject of the bearer token.',
  inputSchema: { type: 'object', properties: {} },
  annotations: { readOnlyHint: true },
};

/** Closes keep-alive sockets too, so the port is free and close() resolves. @returns {Promise<void>} */
function closeServer(server) {
  return new Promise((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
}

/**
 * @param {{ userinfoUrl: string, port?: number }} options
 */
export async function startUserServer({ userinfoUrl, port = 0 }) {
  /** @type {{ requests: { method: string, authorization: string | undefined }[], rejectNext: number }} */
  const state = { requests: [], rejectNext: 0 };

  const server = http.createServer(async (req, res) => {
    const send = (status, body, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(body === undefined ? '' : JSON.stringify(body));
    };
    if (req.method !== 'POST') return send(405);
    let message;
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      message = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      return send(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    }
    const authorization = req.headers.authorization;
    state.requests.push({ method: message.method, authorization });

    if (message.id === undefined) return send(202);
    const ok = (result) => send(200, { jsonrpc: '2.0', id: message.id, result });
    const fail = (code, text) => send(200, { jsonrpc: '2.0', id: message.id, error: { code, message: text } });

    switch (message.method) {
      case 'initialize':
        return ok({
          protocolVersion: LEGACY_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'user-fixture', version: '1.0.0' },
        });
      case 'ping':
        return ok({});
      case 'tools/list':
        return ok({ tools: [TOOL] });
      case 'tools/call': {
        if (message.params?.name !== TOOL.name) return fail(-32602, `Unknown tool: ${message.params?.name}`);
        if (state.rejectNext > 0) {
          state.rejectNext -= 1;
          return send(401, undefined, { 'WWW-Authenticate': 'Bearer error="invalid_token"' });
        }
        const token = (authorization ?? '').replace(/^Bearer /, '');
        if (!authorization) return send(401, undefined, { 'WWW-Authenticate': 'Bearer' });
        const userinfo = await fetch(userinfoUrl, { headers: { authorization: `Bearer ${token}` } });
        if (!userinfo.ok) return send(401, undefined, { 'WWW-Authenticate': 'Bearer error="invalid_token"' });
        const { sub } = await userinfo.json();
        return ok({
          content: [{ type: 'text', text: `subject ${sub}` }],
          structuredContent: { sub },
          isError: false,
        });
      }
      default:
        return fail(-32601, `Method not found: ${message.method}`);
    }
  });

  await new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(undefined)));
  const address = /** @type {import('node:net').AddressInfo} */ (server.address());
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    state,
    stop: () => closeServer(server),
  };
}
