// The AI-facing tools on the gateway's MCP server: search_capabilities, describe_capability and
// invoke_capability. All filter by the caller's user (getUser(ctx), null when unauthenticated).
import { z } from 'zod';
import { getUser } from '../auth/index.js';
import { notFound, toolError } from '../invoke.js';
import { deliveryOf, handoffAnswer, selectAnswer } from '../accounts/responses.js';
import { aiVisibleAccounts } from '../accounts/readiness.js';
import { DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT } from './search.js';
import { directTools, hasDirectServers, TOOLS_LIST_TTL_MS } from './direct.js';

export { TOOLS_LIST_TTL_MS };

/** The cacheHints of every gateway MCP server: lists are per user, so they are private. */
export const TOOLS_LIST_CACHE_HINT = Object.freeze({
  'tools/list': Object.freeze({ ttlMs: TOOLS_LIST_TTL_MS, cacheScope: 'private' }),
});

/**
 * The account services the tools need: the connected accounts, the hand-off, the requestState codec
 * (null when GATEWAY_STATE_SECRET is unset) and the 2025 URL-elicitation switch. Null without accounts.
 * @typedef {{
 *   connections: ReturnType<typeof import('../accounts/service.js').createConnectedAccounts> | null,
 *   handoff: ReturnType<typeof import('../accounts/handoff.js').createHandoff> | null,
 *   codec: { mint(payload: object, ctx?: any): Promise<string>, verify(state: string, ctx: any): Promise<unknown> } | null,
 *   legacyUrlElicitation: boolean,
 *   userLists?: ReturnType<typeof import('../userlists.js').createUserToolLists> | null,
 * }} AccountTools
 */

/** @param {AccountTools | null | undefined} accounts @param {import('../auth/index.js').GatewayUser | null} user */
async function accountRowsOf(accounts, user) {
  if (!user || !accounts?.connections) return [];
  try {
    return aiVisibleAccounts(await accounts.connections.listForUser(user.sub));
  } catch {
    // Shared tools do not need the account rows; a database error must not fail their search or describe.
    return [];
  }
}

/** The decoded requestState of a retry, when it has the shape the gateway mints. Otherwise undefined. */
function handoffStateOf(ctx) {
  const state = /** @type {any} */ (ctx.mcpReq.requestState?.());
  if (state && typeof state === 'object' && typeof state.pending === 'string' && typeof state.capability === 'string') {
    return { pending: state.pending, capability: state.capability };
  }
  return undefined;
}

/**
 * Runs one invoke through the invoke engine, with the caller's progress and cancellation. Shared
 * by invoke_capability and the direct tools, so both take the same path. An account outcome (a
 * connect link or a choice of accounts) is turned into the answer the client type gets.
 * @param {ReturnType<typeof import('../invoke.js').createInvoker>} invoker
 * @param {{ user: import('../auth/index.js').GatewayUser | null, capabilityId: string, args: Record<string, unknown> | undefined,
 *   account?: string, ctx: any, accounts?: AccountTools | null, direct?: boolean }} call
 */
export async function invokeFromContext(invoker, { user, capabilityId, args, account, ctx, accounts = null, direct = false }) {
  const meta = /** @type {any} */ (ctx.mcpReq)._meta;
  const progressToken = meta?.progressToken;
  // Downstream progress is forwarded to the caller under the caller's own progress token.
  const onprogress = progressToken === undefined
    ? undefined
    : (/** @type {{ progress: number, total?: number, message?: string }} */ progress) => {
      ctx.mcpReq.notify({
        method: 'notifications/progress',
        params: { progressToken, progress: progress.progress, total: progress.total, message: progress.message },
      }).catch(() => {});
    };
  // The client answered the connect prompt with a refusal: the call ends here, with a fixed code.
  const answer = /** @type {any} */ (ctx.mcpReq.inputResponses?.connect)?.action;
  if (answer === 'decline' || answer === 'cancel') {
    return toolError('account_required', 'the account was not connected');
  }
  // The user's per-user lists must be current before the invoke engine checks permission.
  await accounts?.userLists?.ensure(user);
  const done = await invoker.invoke({
    user,
    capabilityId,
    arguments: args,
    account,
    handoffState: accounts?.handoff ? handoffStateOf(ctx) : undefined,
    signal: ctx.mcpReq.signal,
    onprogress,
  });
  // The invoke result is a tool result or one of the two hand-off outcomes, told apart by these keys.
  const outcome = /** @type {{ handoff?: Parameters<typeof handoffAnswer>[0] & { capabilityId: string }, selectAccount?: Parameters<typeof selectAnswer>[0] }} */ (done);
  if (outcome.handoff) {
    const delivery = deliveryOf(ctx.mcpReq, { legacyUrlElicitation: accounts?.legacyUrlElicitation ?? false });
    return handoffAnswer(outcome.handoff, { delivery, capabilityId: outcome.handoff.capabilityId, codec: accounts?.codec ?? null });
  }
  if (outcome.selectAccount) return selectAnswer(outcome.selectAccount, { direct });
  return /** @type {any} */ (done);
}

/**
 * A JSON Schema as the Standard Schema that registerTool takes. The SDK advertises the schema as
 * it is. Validation is left to the invoke engine (Ajv), which runs on every call, so the
 * pass-through `validate` here only exists to satisfy the interface.
 * @param {object} jsonSchema
 */
export function passThroughSchema(jsonSchema) {
  return /** @type {any} */ ({
    '~standard': {
      version: 1,
      vendor: 'toolhub-gateway',
      validate: (value) => ({ value }),
      jsonSchema: {
        input: () => jsonSchema,
        output: () => jsonSchema,
      },
    },
  });
}

/**
 * Registers the direct tools of one user on a per-request server: one MCP tool per visible
 * capability of a direct-mode server. A call goes through the invoke engine like invoke_capability.
 * A hidden direct tool is not registered, so calling it gives the same error as an unknown name.
 * @param {import('@modelcontextprotocol/server').McpServer} server
 * @param {{
 *   catalogue: import('./index.js').Catalogue,
 *   invoker: ReturnType<typeof import('../invoke.js').createInvoker>,
 *   config: Readonly<import('../config.js').GatewayConfig>,
 *   user: import('../auth/index.js').GatewayUser | null,
 *   accounts?: AccountTools | null,
 *   accountRows?: readonly import('../accounts/readiness.js').AccountRow[],
 *   onSkip?: (skip: { capability: string, name: string, reason: string }) => void,
 * }} deps
 */
export function registerDirectTools(server, { catalogue, invoker, config, user, accounts = null, accountRows = [], onSkip }) {
  if (!hasDirectServers(config)) return 0;
  const entries = directTools(catalogue.visibleCapabilities(user, { accounts: accountRows }), {
    config,
    getServer: (id) => catalogue.getServer?.(id) ?? null,
    onSkip,
  });
  for (const { name, capability } of entries) {
    server.registerTool(name, {
      title: capability.title,
      description: capability.description,
      inputSchema: passThroughSchema(capability.inputSchema),
      ...(capability.outputSchema !== undefined ? { outputSchema: passThroughSchema(capability.outputSchema) } : {}),
      annotations: capability.annotations,
    }, async (args, ctx) => invokeFromContext(invoker, {
      user: getUser(ctx),
      capabilityId: capability.id,
      args,
      ctx,
      accounts,
      direct: true,
    }));
  }
  return entries.length;
}

/**
 * @param {import('@modelcontextprotocol/server').McpServer} server
 * @param {{ catalogue: import('./index.js').Catalogue, invoker?: ReturnType<typeof import('../invoke.js').createInvoker>, accounts?: AccountTools | null }} deps
 */
export function registerCapabilityTools(server, { catalogue, invoker, accounts = null }) {
  server.registerTool('search_capabilities', {
    title: 'Search capabilities',
    description: 'Find capabilities you may use by keyword. Returns ids, titles, one-line summaries and readiness (ready, connect_account, select_account or unavailable). Use describe_capability for the full input schema.',
    inputSchema: z.object({
      query: z.string().max(200).describe('Words to look for in the id, title and description. Empty lists everything.'),
      server: z.string().max(64).optional().describe('Only capabilities from this server id.'),
      limit: z.number().int().min(1).max(MAX_SEARCH_LIMIT).optional()
        .describe(`Maximum results, default ${DEFAULT_SEARCH_LIMIT}, maximum ${MAX_SEARCH_LIMIT}.`),
    }),
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  }, async (args, ctx) => {
    const user = getUser(ctx);
    await accounts?.userLists?.ensure(user);
    const items = catalogue.search(user, args, { accounts: await accountRowsOf(accounts, user) });
    // Servers whose tool list the user cannot see yet: their names and that a connection is needed. No tool names.
    const connectRequired = accounts?.userLists ? accounts.userLists.needsConnection(user) : [];
    const lines = items.map((item) => `${item.id} (${item.readiness}): ${item.title}. ${item.summary}`);
    for (const server of connectRequired) lines.push(`${server.id}: ${server.title} needs a connected account to list its tools.`);
    const text = lines.length === 0 ? 'No matching capabilities.' : lines.join('\n');
    return {
      content: [{ type: 'text', text }],
      structuredContent: connectRequired.length > 0 ? { items, connectRequired } : { items },
    };
  });

  server.registerTool('describe_capability', {
    title: 'Describe capability',
    description: 'Full description, input schema, output schema, annotations and readiness of one capability you may use. For a capability that needs a connected account, also the usable accounts (id and label).',
    inputSchema: z.object({
      id: z.string().min(1).max(128),
    }),
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  }, async ({ id }, ctx) => {
    // Hidden and unknown ids get the same answer, so the caller cannot probe for hidden tools.
    const user = getUser(ctx);
    await accounts?.userLists?.ensure(user);
    const capability = catalogue.describe(user, id, { accounts: await accountRowsOf(accounts, user) });
    if (!capability) return notFound();
    return {
      content: [{ type: 'text', text: JSON.stringify(capability, null, 2) }],
      structuredContent: capability,
    };
  });

  if (invoker) {
    server.registerTool('invoke_capability', {
      title: 'Invoke capability',
      description: 'Call a capability you may use with arguments matching its input schema (see describe_capability). Returns the downstream result: content, structuredContent and isError. For a capability that needs a connected account, pass account (an account id from describe_capability) when the user has several; if no account is connected, the result has status connect_account and a link for the user to open. Failures come back as tool errors with a code: timeout, unavailable, downstream_error, invalid_arguments, rate_limited, not_found, account_required or forbidden.',
      inputSchema: z.object({
        id: z.string().min(1).max(128),
        arguments: z.record(z.string().max(128), z.unknown()).optional()
          .describe('Arguments for the capability, matching its input schema. Omit for a capability with no required input.'),
        account: z.string().min(1).max(64).optional()
          .describe('The id of the connected account to use, for a capability that needs an account. Omit to use the default.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    }, async ({ id, arguments: args, account }, ctx) => invokeFromContext(invoker, {
      user: getUser(ctx),
      capabilityId: id,
      args,
      account,
      ctx,
      accounts,
    }));
  }
}
