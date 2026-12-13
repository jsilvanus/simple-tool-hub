// The AI-facing tools on the gateway's MCP server: search_capabilities, describe_capability and
// invoke_capability. All filter by the caller's user (getUser(ctx), null when unauthenticated).
import { z } from 'zod';
import { getUser } from '../auth/index.js';
import { notFound } from '../invoke.js';
import { DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT } from './search.js';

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
    }, async ({ id, arguments: args }, ctx) => {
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
        user: getUser(ctx),
        capabilityId: id,
        arguments: args,
        signal: ctx.mcpReq.signal,
        onprogress,
      });
    });
  }
}
