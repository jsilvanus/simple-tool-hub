/**
 * Test fixture: a downstream server with a closed tool list. tools/list needs a bearer token and answers with
 * a tool that belongs to the token's subject only. The bearer token is `tok-<sub>`; tools/call succeeds only
 * for the subject's own tool, and answers 403 for anyone else's.
 *
 * Plain JSON-RPC, stateless, the same as user-server.js. Option `port` (0 for ephemeral). `state.requests`
 * records each method and whether it carried a bearer token (never the token itself).
 */
import http from 'node:http';

const LEGACY_PROTOCOL_VERSION = '2025-11-25';

/** @param {string | undefined} authorization @returns {string | null} the subject, or null */
export function subjectOf(authorization) {
  const match = /^Bearer tok-([a-z0-9]+)$/.exec(authorization ?? '');
  return match ? match[1] : null;
}

/** @param {{ port?: number }} [options] */
export async function startClosedListServer({ port = 0 } = {}) {
  /** @type {{ requests: { method: string, authenticated: boolean }[] }} */
  const state = { requests: [] };

  const server = http.createServer(async (req, res) => {
    const send = (status, body, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(body === undefined ? '' : JSON.stringify(body));
    };
    if (req.method !== 'POST') return send(405);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let message;
    try {
      message = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      return send(400);
    }
    const authorization = req.headers.authorization;
    const sub = subjectOf(authorization);
    state.requests.push({ method: message.method, authenticated: sub !== null });
    if (message.id === undefined) return send(202);
    const ok = (result) => send(200, { jsonrpc: '2.0', id: message.id, result });
    const fail = (code, text) => send(200, { jsonrpc: '2.0', id: message.id, error: { code, message: text } });

    switch (message.method) {
      case 'initialize':
        return ok({
          protocolVersion: LEGACY_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'closed-list-fixture', version: '1.0.0' },
        });
      case 'ping':
        return ok({});
      case 'tools/list':
        if (sub === null) return send(401, undefined, { 'WWW-Authenticate': 'Bearer' });
        return ok({ tools: [toolFor(sub)] });
      case 'tools/call': {
        if (sub === null) return send(401, undefined, { 'WWW-Authenticate': 'Bearer' });
        const name = message.params?.name;
        if (name !== toolFor(sub).name) return send(403, { error: 'forbidden' });
        return ok({ content: [{ type: 'text', text: `called by ${sub}` }], structuredContent: { sub }, isError: false });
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
    stop: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve(undefined));
    }),
  };
}

/** @param {string} sub */
export function toolFor(sub) {
  return {
    name: `tool-${sub}`,
    description: `The tool of ${sub} only.`,
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  };
}
