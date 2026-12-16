// Direct mode: the caller's visible capabilities of servers whose effective `exposeTools` is
// 'direct', listed as one MCP tool each. Names are `<serverId>__<toolName>`; provider items use
// `<serverId>__<itemId>` with `.` replaced by `_`. Names come from the same visible set for every
// call, so a name always means the same capability for a given user. See docs/mcp-gateway-plan.md
// section 4 and Phase 12.
import { effectiveExposeTools } from '../config.js';

export const DIRECT_TOOL_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;
/** The fixed AI-facing tools. A direct name can never equal one of them, but the check is explicit. */
export const GENERIC_TOOL_NAMES = Object.freeze(['search_capabilities', 'describe_capability', 'invoke_capability']);
/** Cache lifetime of tools/list results (2026-07-28 ttlMs). The list is per user, hence `private`. */
export const TOOLS_LIST_TTL_MS = 30_000;

/**
 * The MCP tool name of a visible capability in direct mode, before validation.
 * @param {{ serverId: string, toolName: string, source: 'tool' | 'provider' }} capability
 */
export function directToolName(capability) {
  const itemId = capability.source === 'provider' ? capability.toolName.replaceAll('.', '_') : capability.toolName;
  return `${capability.serverId}__${itemId}`;
}

/**
 * Whether any server of the configuration is in direct mode. A gateway without one skips the work.
 * @param {Readonly<import('../config.js').GatewayConfig>} config
 */
export function hasDirectServers(config) {
  return (config.exposeTools === 'direct' && (config.discoveries?.length ?? 0) > 0)
    || config.servers.some((server) => effectiveExposeTools(config, server) === 'direct');
}

/**
 * The direct tools for one user's visible capabilities, sorted by name. A name that is invalid or
 * already taken is skipped and reported through `onSkip`; the first capability in `capabilities`
 * order keeps a contested name, so callers pass them sorted by id.
 * @template {{ id: string, serverId: string, toolName: string, source: 'tool' | 'provider' }} T
 * @param {readonly T[]} capabilities
 * @param {{
 *   config: Readonly<import('../config.js').GatewayConfig>,
 *   getServer?: (serverId: string) => import('../config.js').ServerConfig | null,
 *   onSkip?: (skip: { capability: string, name: string, reason: string }) => void,
 * }} options
 * @returns {{ name: string, capability: T }[]}
 */
export function directTools(capabilities, { config, getServer, onSkip = () => {} }) {
  const servers = new Map(config.servers.map((server) => [server.id, server]));
  /** @type {Map<string, T>} */
  const taken = new Map();
  for (const capability of capabilities) {
    const server = getServer?.(capability.serverId) ?? servers.get(capability.serverId);
    if (!server || effectiveExposeTools(config, server) !== 'direct') continue;
    const name = directToolName(capability);
    let reason = null;
    if (!DIRECT_TOOL_NAME_RE.test(name)) reason = 'name is not ^[a-zA-Z0-9_-]{1,64}$';
    else if (GENERIC_TOOL_NAMES.includes(name) || taken.has(name)) reason = 'name collides with another tool';
    if (reason !== null) {
      onSkip({ capability: capability.id, name: name.slice(0, 128), reason });
      continue;
    }
    taken.set(name, capability);
  }
  return [...taken]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, capability]) => ({ name, capability }));
}
