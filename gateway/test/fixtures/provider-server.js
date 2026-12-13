/**
 * Test fixture: a 2026-era stateless MCP server that speaks the capability-provider contract v1
 * (docs/capability-provider-v1.md), built on the SDK v2 server package like stateless-server.js.
 *
 * It exposes one plain tool (`lookup`, which collides with the provider item `lookup`) and the three
 * reserved tools `cp_list`, `cp_describe` and `cp_invoke`. Its default items cover: two pages, a
 * colliding id, an invalid id, a `requiresAccount` item, a destructive item and two error-code items.
 *
 * Options (all optional):
 * - `port`: 0 for an ephemeral port.
 * - `declare`: the contract version to declare under `capabilities.extensions`; `null` declares nothing.
 * - `contract`: when false, the three reserved tools are not registered.
 * - `pageSize`: items per cp_list page (default 4).
 * - `items`: the initial items (default PROVIDER_ITEMS). `handle.setItems()` replaces them later.
 * - `badPage`: `'no-items'` or `'wrong-version'` makes every cp_list return a malformed page.
 * - `accountUserinfo`: the userinfo URL of a provider. When set, cp_invoke of `loans.history` checks the caller's
 *   bearer there and answers with the subject, instead of account_required; without a valid bearer it still refuses.
 *
 * The handle exposes `url`, `port`, `requests` (HTTP method and Authorization per request),
 * `invocations` (the `{ id, arguments }` each cp_invoke received), `listCalls` (the cursor of each
 * cp_list call), `setItems`, `stop`.
 */
import http from 'node:http';
import { z } from 'zod';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';

export const CAPABILITY_PROVIDER_EXTENSION = 'io.github.jsilvanus/capability-provider';

const OBJECT_SCHEMA = { type: 'object', properties: {} };

/** The default items: page 1 has four entries (one invalid), page 2 has three. */
export const PROVIDER_ITEMS = [
  {
    id: 'loans.check',
    title: 'Check loans',
    description: 'Lists the loans that are due.',
    inputSchema: OBJECT_SCHEMA,
    annotations: { readOnlyHint: true },
  },
  {
    id: 'loans.renew',
    title: 'Renew loans',
    description: 'Renews all loans that can be renewed.',
    inputSchema: { type: 'object', properties: { loanId: { type: 'string' } } },
    outputSchema: { type: 'object' },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
  {
    // Invalid: the id has an upper-case letter and a space.
    id: 'Bad Id',
    title: 'Invalid item',
    description: 'Must be dropped by the gateway.',
    inputSchema: OBJECT_SCHEMA,
  },
  {
    // Collides with the plain tool `lookup`: the plain tool wins.
    id: 'lookup',
    title: 'Provider lookup',
    description: 'Looks a record up through the provider.',
    inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
    annotations: { readOnlyHint: true },
  },
  {
    id: 'loans.history',
    title: 'Loan history',
    description: 'Lists past loans. Needs a library account.',
    inputSchema: OBJECT_SCHEMA,
    annotations: { readOnlyHint: true },
    requiresAccount: 'library',
  },
  {
    id: 'errors.forbidden',
    title: 'Forbidden example',
    description: 'Always answers with the forbidden error code.',
    inputSchema: OBJECT_SCHEMA,
    annotations: { readOnlyHint: true },
  },
  {
    id: 'errors.teapot',
    title: 'Unknown code example',
    description: 'Always answers with a code the gateway does not know.',
    inputSchema: OBJECT_SCHEMA,
    annotations: { readOnlyHint: true },
  },
];

/** The plain tool list of the fixture. */
export const PLAIN_TOOLS = ['lookup'];

/** @param {any[]} items @param {string | undefined} cursor @param {number} pageSize */
function pageOf(items, cursor, pageSize) {
  const start = cursor === undefined ? 0 : Number(cursor);
  const slice = items.slice(start, start + pageSize);
  const page = { version: 1, items: slice };
  if (start + pageSize < items.length) page.nextCursor = String(start + pageSize);
  return page;
}

/**
 * @param {any} config
 * @param {{ invocations: object[], listCalls: (string | null)[], authorization?: string }} log
 */
function buildServer(config, log) {
  const capabilities = config.declare === null
    ? undefined
    : { extensions: { [CAPABILITY_PROVIDER_EXTENSION]: { version: config.declare } } };
  const server = new McpServer({ name: 'provider-fixture', version: '1.0.0' }, capabilities ? { capabilities } : {});

  server.registerTool('lookup', {
    description: 'A plain tool that shares its name with a provider item.',
    inputSchema: z.object({ q: z.string() }),
    annotations: { readOnlyHint: true },
  }, async ({ q }) => ({ content: [{ type: 'text', text: `plain lookup ${q}` }] }));

  if (!config.contract) return server;

  server.registerTool('cp_list', {
    description: 'List provider capabilities.',
    inputSchema: z.object({ cursor: z.string().optional() }),
    annotations: { readOnlyHint: true },
  }, async ({ cursor }) => {
    log.listCalls.push(cursor ?? null);
    if (config.badPage === 'no-items') {
      return { content: [{ type: 'text', text: 'bad page' }], structuredContent: { version: 1 } };
    }
    if (config.badPage === 'wrong-version') {
      return { content: [{ type: 'text', text: 'bad page' }], structuredContent: { version: 2, items: [] } };
    }
    const page = pageOf(config.items, cursor, config.pageSize);
    return { content: [{ type: 'text', text: `${page.items.length} items` }], structuredContent: page };
  });

  server.registerTool('cp_describe', {
    description: 'Describe one provider capability.',
    inputSchema: z.object({ id: z.string() }),
    annotations: { readOnlyHint: true },
  }, async ({ id }) => {
    const item = config.items.find((candidate) => candidate.id === id);
    if (!item) {
      return { isError: true, content: [{ type: 'text', text: 'unknown' }], structuredContent: { error: 'unknown_capability' } };
    }
    return { content: [{ type: 'text', text: item.title }], structuredContent: item };
  });

  server.registerTool('cp_invoke', {
    description: 'Invoke one provider capability.',
    inputSchema: z.object({ id: z.string(), arguments: z.record(z.string(), z.unknown()).optional() }),
  }, async ({ id, arguments: args }) => {
    log.invocations.push({ id, arguments: args ?? {} });
    const item = config.items.find((candidate) => candidate.id === id);
    if (!item) {
      return { isError: true, content: [{ type: 'text', text: 'unknown' }], structuredContent: { error: 'unknown_capability' } };
    }
    if (id === 'loans.history' && config.accountUserinfo) {
      // The caller's own bearer, as the gateway sends it for a requiresAccount item.
      const token = (log.authorization ?? '').replace(/^Bearer /, '');
      const info = token ? await fetch(config.accountUserinfo, { headers: { authorization: `Bearer ${token}` } }) : null;
      if (!info?.ok) return { isError: true, content: [{ type: 'text', text: 'link a library account' }], structuredContent: { error: 'account_required' } };
      const { sub } = await info.json();
      return { content: [{ type: 'text', text: `subject ${sub}` }], structuredContent: { sub } };
    }
    if (id === 'loans.history') {
      return { isError: true, content: [{ type: 'text', text: 'link a library account' }], structuredContent: { error: 'account_required' } };
    }
    if (id.startsWith('errors.')) {
      const code = id.slice('errors.'.length);
      return {
        isError: true,
        content: [{ type: 'text', text: `provider says ${code}` }],
        structuredContent: { error: code, message: `the provider refused with ${code}` },
      };
    }
    return {
      content: [{ type: 'text', text: `ran ${id}` }],
      structuredContent: { ran: id, arguments: args ?? {} },
    };
  });

  return server;
}

/**
 * @param {{
 *   port?: number,
 *   declare?: number | null,
 *   contract?: boolean,
 *   pageSize?: number,
 *   items?: object[],
 *   badPage?: 'no-items' | 'wrong-version' | null,
 * }} [options]
 */
/**
 * @param {{ port?: number, declare?: number | null, contract?: boolean, pageSize?: number, items?: object[],
 *   badPage?: 'no-items' | 'wrong-version' | null, accountUserinfo?: string | null }} [options]
 */
export function startProviderServer({
  port = 0,
  declare = 1,
  contract = true,
  pageSize = 4,
  items = PROVIDER_ITEMS,
  badPage = null,
  accountUserinfo = null,
} = {}) {
  const config = { declare, contract, pageSize, items: [...items], badPage, accountUserinfo };
  const log = { invocations: [], listCalls: [], authorization: /** @type {string | undefined} */ (undefined) };
  const requests = [];
  const handler = createMcpHandler(() => buildServer(config, log), {
    legacy: 'stateless',
    onerror: () => {},
    logger: { debug: () => {}, warn: () => {} },
  });
  const mcpNode = toNodeHandler(handler);

  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, authorization: req.headers.authorization });
    log.authorization = req.headers.authorization;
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
        invocations: log.invocations,
        listCalls: log.listCalls,
        /** @param {any[]} next */
        setItems(next) {
          config.items = [...next];
        },
        stop: () => new Promise((done) => {
          server.closeAllConnections();
          server.close(() => done(undefined));
        }),
      });
    });
  });
}
