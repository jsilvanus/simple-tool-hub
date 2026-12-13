// The AI-facing discovery tools on the gateway's MCP server: search_capabilities and
// describe_capability. Both filter by the caller's user (getUser(ctx), null when unauthenticated).
import { z } from 'zod';
import { getUser } from '../auth/index.js';
import { DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT } from './search.js';

/**
 * The same answer for unknown and hidden ids.
 * @returns {import('@modelcontextprotocol/server').CallToolResult}
 */
function notFound() {
  return { isError: true, content: [{ type: 'text', text: 'Capability not found.' }] };
}

/**
 * @param {import('@modelcontextprotocol/server').McpServer} server
 * @param {{ catalogue: import('./index.js').Catalogue }} deps
 */
export function registerCapabilityTools(server, { catalogue }) {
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
}
