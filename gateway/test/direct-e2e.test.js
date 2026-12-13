// Direct mode end to end: real downstream fixtures behind the manager and catalogue, the gateway
// app over /mcp, and MCP clients that act for different users. Covers listing per user, routing
// through the invoke engine, the not-found answer for hidden tools, list_changed in both directions
// and the list cache hints.
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import pino from 'pino';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createApp } from '../src/app.js';
import { createCatalogue } from '../src/catalogue/index.js';
import { validateConfig } from '../src/config.js';
import { createDownstreamManager } from '../src/downstream/manager.js';
import { startProviderServer } from './fixtures/provider-server.js';
import { startStatelessServer } from './fixtures/stateless-server.js';
import { listen } from './helpers.js';

const ENV = { GATEWAY_ALLOW_INSECURE_DOWNSTREAM: 'true' };

const USERS = {
  alice: { sub: 'alice', email: null, groups: ['staff', 'finance'] },
  bob: { sub: 'bob', email: null, groups: ['staff'] },
  carol: { sub: 'carol', email: null, groups: [] },
};

/**
 * The gateway over two downstream fixtures, with a stand-in for the auth gate: a request's
 * `x-test-user` header picks the user the transport hands the gateway as authInfo.
 */
async function startStack() {
  const stateless = await startStatelessServer({ extraTools: [] });
  const provider = await startProviderServer();
  const logs = [];
  const logger = pino({ level: 'info' }, { write: (line) => { logs.push(line); } });
  const config = validateConfig({
    servers: [
      {
        id: 'stateless',
        title: 'Stateless',
        transport: { type: 'http', url: stateless.url },
        exposeTools: 'direct',
        requireApproval: false,
        groups: ['staff'],
        policy: { allowDestructive: true },
        tools: { allow: [], deny: [], groups: { sum: ['finance'] } },
      },
      {
        id: 'prov',
        title: 'Provider',
        transport: { type: 'http', url: provider.url },
        capabilityProvider: true,
        exposeTools: 'direct',
      },
    ],
  }, { env: ENV });
  /** @type {ReturnType<typeof createDownstreamManager>} */
  let manager;
  const catalogue = createCatalogue({ config, logger, isAvailable: (id) => Boolean(manager?.getTools(id)?.available) });
  manager = createDownstreamManager({
    config,
    env: ENV,
    logger,
    backoffBaseMs: 50,
    backoffCapMs: 400,
    listChangedDebounceMs: 50,
    onToolsChanged: (id, tools) => catalogue.ingest(id, tools),
  });
  await manager.start();
  const app = createApp({ config, env: {}, manager, catalogue, logger });
  const outer = express();
  outer.use((req, _res, next) => {
    const user = USERS[/** @type {string} */ (req.headers['x-test-user'])];
    if (user) /** @type {any} */ (req).auth = { token: 'test', clientId: 'test', scopes: [], extra: user };
    next();
  });
  outer.use(app);
  const http = await listen(outer);
  return {
    url: http.url,
    catalogue,
    manager,
    stateless,
    provider,
    logs,
    async stop() {
      await http.close();
      await manager.stop();
      await stateless.stop();
      await provider.stop();
    },
  };
}

/** A connected MCP client acting for one user (or for no user when `who` is omitted). */
async function connectAs(url, who) {
  // Probe for the 2026 revision, so subscriptions/listen and the cache hints are in play.
  const client = new Client({ name: 'direct-e2e', version: '0.0.0' }, {
    versionNegotiation: { mode: 'auto', probe: { timeoutMs: 5000 } },
  });
  const headers = who ? { 'x-test-user': who } : {};
  await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers } }));
  return client;
}

const GENERIC = ['describe_capability', 'invoke_capability', 'search_capabilities'];

/** Names of the tools a user is offered, without the three generic ones. */
async function directNamesFor(client) {
  const { tools } = await client.listTools();
  const names = tools.map((tool) => tool.name);
  assert.deepEqual(names.slice(0, 3).sort(), GENERIC, 'the generic tools come first');
  return names.slice(3);
}

test('each user is offered the direct tools of the capabilities visible to them, sorted by name', async () => {
  const stack = await startStack();
  try {
    const alice = await connectAs(stack.url, 'alice');
    const bob = await connectAs(stack.url, 'bob');
    const carol = await connectAs(stack.url, 'carol');
    try {
      const aliceNames = await directNamesFor(alice);
      // Alice is staff and finance: every stateless tool, and every provider item but the destructive one.
      assert.deepEqual(aliceNames, [
        'prov__errors_forbidden',
        'prov__errors_teapot',
        'prov__loans_check',
        'prov__loans_history',
        'prov__lookup',
        'stateless__blob',
        'stateless__delete_file',
        'stateless__fail',
        'stateless__get_time',
        'stateless__slow',
        'stateless__structured',
        'stateless__sum',
      ]);
      // Groups decide: bob has no finance group, so sum is hidden from him; carol sees no stateless tools.
      const bobNames = await directNamesFor(bob);
      assert.ok(!bobNames.includes('stateless__sum'));
      assert.ok(bobNames.includes('stateless__get_time'));
      const carolNames = await directNamesFor(carol);
      assert.ok(carolNames.every((n) => n.startsWith('prov__')));
      assert.ok(!carolNames.some((n) => n.startsWith('stateless__')));
      // loans.renew is destructive and prov does not allow destructive tools, so it stays hidden.
      assert.ok(!aliceNames.includes('prov__loans_renew'));
    } finally {
      await Promise.all([alice.close(), bob.close(), carol.close()]);
    }
  } finally {
    await stack.stop();
  }
});

test('a provider item is listed under its dotted id with dots replaced; a colliding plain tool keeps its name', async () => {
  const stack = await startStack();
  try {
    const alice = await connectAs(stack.url, 'alice');
    try {
      const names = await directNamesFor(alice);
      assert.ok(names.includes('prov__loans_check'));
      assert.ok(names.includes('prov__lookup'), 'the plain tool lookup wins over the provider item of the same id');
      assert.ok(!names.some((n) => n.includes('.')));
    } finally {
      await alice.close();
    }
  } finally {
    await stack.stop();
  }
});

test('a direct call goes through the invoke engine: the same result and an audit line as invoke_capability', async () => {
  const stack = await startStack();
  try {
    const alice = await connectAs(stack.url, 'alice');
    try {
      const direct = await alice.callTool({ name: 'stateless__sum', arguments: { a: 2, b: 3 } });
      const generic = await alice.callTool({ name: 'invoke_capability', arguments: { id: 'stateless.sum', arguments: { a: 2, b: 3 } } });
      assert.deepEqual(direct.content, [{ type: 'text', text: '5' }]);
      assert.deepEqual(direct, generic);
      const audits = stack.logs.map((line) => JSON.parse(line)).filter((e) => e.audit === 'invoke');
      const forSum = audits.filter((e) => e.capability === 'stateless.sum');
      assert.equal(forSum.length, 2, 'both calls are audited');
      assert.ok(forSum.every((e) => e.outcome === 'ok'));
    } finally {
      await alice.close();
    }
  } finally {
    await stack.stop();
  }
});

test('a direct call with arguments that break the input schema is refused by the invoke engine', async () => {
  const stack = await startStack();
  try {
    const alice = await connectAs(stack.url, 'alice');
    try {
      const result = await alice.callTool({ name: 'stateless__sum', arguments: { a: 'two', b: 3 } });
      assert.equal(result.isError, true);
      assert.equal(/** @type {any} */ (result.structuredContent)?.error, 'invalid_arguments');
    } finally {
      await alice.close();
    }
  } finally {
    await stack.stop();
  }
});

test('a hidden direct tool answers exactly like a name that does not exist', async () => {
  const stack = await startStack();
  try {
    const bob = await connectAs(stack.url, 'bob');
    try {
      // sum needs the finance group, which bob does not have.
      const hidden = /** @type {any} */ (await bob.callTool({ name: 'stateless__sum', arguments: { a: 1, b: 1 } }).catch((err) => err));
      const unknown = /** @type {any} */ (await bob.callTool({ name: 'stateless__nothing_here', arguments: { a: 1, b: 1 } }).catch((err) => err));
      assert.ok(hidden instanceof Error && unknown instanceof Error, 'both are refused');
      assert.equal(/** @type {any} */ (hidden).code, /** @type {any} */ (unknown).code);
      assert.equal(
        hidden.message.replace('stateless__sum', 'NAME'),
        unknown.message.replace('stateless__nothing_here', 'NAME'),
      );
    } finally {
      await bob.close();
    }
  } finally {
    await stack.stop();
  }
});

test('a user with no visible direct tool cannot call a direct tool of another user', async () => {
  const stack = await startStack();
  try {
    const carol = await connectAs(stack.url, 'carol');
    try {
      const refused = await carol.callTool({ name: 'stateless__get_time' }).catch((err) => err);
      assert.ok(refused instanceof Error);
      assert.match(refused.message, /not found/);
    } finally {
      await carol.close();
    }
  } finally {
    await stack.stop();
  }
});

test('tools/list carries the private 30 second cache hint, and repeats give the same order', async () => {
  const stack = await startStack();
  try {
    const alice = await connectAs(stack.url, 'alice');
    try {
      const raw = await alice.request({ method: 'tools/list', params: {} });
      assert.equal(raw.ttlMs, 30000);
      assert.equal(raw.cacheScope, 'private');
      assert.deepEqual(await directNamesFor(alice), await directNamesFor(alice));
    } finally {
      await alice.close();
    }
  } finally {
    await stack.stop();
  }
});

test('a downstream tools/list_changed refreshes the catalogue, and the gateway tells its clients', async () => {
  const stack = await startStack();
  try {
    const bob = await connectAs(stack.url, 'bob');
    try {
      const notified = [];
      bob.setNotificationHandler('notifications/tools/list_changed', () => { notified.push(Date.now()); });
      await bob.listen({ toolsListChanged: true });
      assert.ok(!(await directNamesFor(bob)).includes('stateless__added_later'));

      stack.stateless.extraTools.push({ name: 'added_later' });
      stack.stateless.notifyToolsChanged();

      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && !(await directNamesFor(bob)).includes('stateless__added_later')) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.ok((await directNamesFor(bob)).includes('stateless__added_later'), 'the new tool is listed after the refresh');
      while (Date.now() < deadline && notified.length === 0) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.ok(notified.length >= 1, 'an open subscription receives notifications/tools/list_changed');
    } finally {
      await bob.close();
    }
  } finally {
    await stack.stop();
  }
});

test('a direct call of a provider item goes through cp_invoke, and its error codes come back as tool errors', async () => {
  const stack = await startStack();
  try {
    const alice = await connectAs(stack.url, 'alice');
    try {
      const ok = await alice.callTool({ name: 'prov__loans_check', arguments: {} });
      assert.notEqual(ok.isError, true);
      assert.deepEqual(stack.provider.invocations.at(-1), { id: 'loans.check', arguments: {} });

      const forbidden = await alice.callTool({ name: 'prov__errors_forbidden', arguments: {} });
      assert.equal(forbidden.isError, true);
      assert.equal(/** @type {any} */ (forbidden.structuredContent)?.error, 'forbidden');
    } finally {
      await alice.close();
    }
  } finally {
    await stack.stop();
  }
});
