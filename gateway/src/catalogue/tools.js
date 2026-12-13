// The AI-facing tools on the gateway's MCP server: search_capabilities, describe_capability and
// invoke_capability. All filter by the caller's user (getUser(ctx), null when unauthenticated).
import { z } from 'zod';
import { getUser } from '../auth/index.js';
import { notFound } from '../invoke.js';
import { DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT } from './search.js';
import { directTools, hasDirectServers, TOOLS_LIST_TTL_MS } from './direct.js';

export { TOOLS_LIST_TTL_MS };

/** The cacheHints of every gateway MCP server: lists are per user, so they are private. */
export const TOOLS_LIST_CACHE_HINT = Object.freeze({
  'tools/list': Object.freeze({ ttlMs: TOOLS_LIST_TTL_MS, cacheScope: 'private' }),
});

/**
 * Runs one invoke through the invoke engine, with the caller's progress and cancellation. Shared
 * by invoke_capability and the direct tools, so both take the same path.
 * @param {ReturnType<typeof import('../invoke.js').createInvoker>} invoker
 * @param {{ user: import('../auth/index.js').GatewayUser | null, capabilityId: string, args: Record<string, unknown> | undefined, ctx: any }} call
 */
export function invokeFromContext(invoker, { user, capabilityId, args, ctx }) {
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
  return invoker.invoke({
    user,
    capabilityId,
    arguments: args,
    signal: ctx.mcpReq.signal,
    onprogress,
  });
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
 *   onSkip?: (skip: { capability: string, name: string, reason: string }) => void,
 * }} deps
 */
export function registerDirectTools(server, { catalogue, invoker, config, user, onSkip }) {
  if (!hasDirectServers(config)) return 0;
  const entries = directTools(catalogue.visibleCapabilities(user), { config, onSkip });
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
    }));
  }
  return entries.length;
}

/**
 * @param {import('@modelcontextprotocol/server').McpServer} server
 * @param {{ catalogue: import('./index.js').Catalogue, invoker?: ReturnType<typeof import('../invoke.js').createInvoker> }} deps
 */
export function registerCapabilityTools(server, { catalogue, invoker }) {
  server.registerTool('search_capabilities', {
    title: 'Search capabilities',
    description: 'Find capabilities you may use by keyword. Returns ids, titles and one-line summaries. Use describe_capability for the full input schema.',
    inputSchema: z.object({
      query: z.string().max(200).describe('Words to look for in the id, title and description. Empty lists everything.'),
      server: z.string().max(64).optional().describe('Only capabilities from this server id.'),
      limit: z.number().int().min(1).max(MAX_SEARCH_LIMIT).optional()
        .describe(`Maximum results, default ${DEFAULT_SEARCH_LIMIT}, maximum ${MAX_SEARCH_LIMIT}.`),
    }),
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  }, async (args, ctx) => {
    const items = catalogue.search(getUser(ctx), args);
    const text = items.length === 0
      ? 'No matching capabilities.'
      : items.map((item) => `${item.id} (${item.readiness}): ${item.title}. ${item.summary}`).join('\n');
    return { content: [{ type: 'text', text }], structuredContent: { items } };
  });

  server.registerTool('describe_capability', {
    title: 'Describe capability',
    description: 'Full description, input schema, output schema and annotations of one capability you may use.',
    inputSchema: z.object({
      id: z.string().min(1).max(128),
    }),
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  }, async ({ id }, ctx) => {
    // Hidden and unknown ids get the same answer, so the caller cannot probe for hidden tools.
    const capability = catalogue.describe(getUser(ctx), id);
    if (!capability) return notFound();
    return {
      content: [{ type: 'text', text: JSON.stringify(capability, null, 2) }],
      structuredContent: capability,
    };
  });

  if (invoker) {
    server.registerTool('invoke_capability', {
      title: 'Invoke capability',
      description: 'Call a capability you may use with arguments matching its input schema (see describe_capability). Returns the downstream result: content, structuredContent and isError. Failures come back as tool errors with a code: timeout, unavailable, downstream_error, invalid_arguments, rate_limited, not_found, account_required or forbidden.',
      inputSchema: z.object({
        id: z.string().min(1).max(128),
        arguments: z.record(z.string().max(128), z.unknown()).optional()
          .describe('Arguments for the capability, matching its input schema. Omit for a capability with no required input.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    }, async ({ id, arguments: args }, ctx) => invokeFromContext(invoker, {
      user: getUser(ctx),
      capabilityId: id,
      args,
      ctx,
    }));
  }
}
