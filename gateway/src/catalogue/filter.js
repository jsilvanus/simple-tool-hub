// Per-user visibility of capabilities. Rules are in docs/mcp-gateway-plan.md section 1 and 4.
// Deny always wins. An explicit `tools.allow` entry (exact name) overrides only the destructive
// hiding rule, never `tools.deny`.

/** @typedef {import('../auth/index.js').GatewayUser} GatewayUser */

const globCache = new Map();

/**
 * Compiles a glob where `*` matches any run of characters and `?` one character. Nothing else is special.
 * @param {string} glob
 * @returns {RegExp}
 */
export function globToRegExp(glob) {
  let cached = globCache.get(glob);
  if (!cached) {
    let source = '';
    for (const ch of glob) {
      if (ch === '*') source += '.*';
      else if (ch === '?') source += '.';
      else source += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
    cached = new RegExp(`^${source}$`, 'su');
    globCache.set(glob, cached);
  }
  return cached;
}

/** @param {string} glob @param {string} name */
export function globMatches(glob, name) {
  return globToRegExp(glob).test(name);
}

/** @param {readonly string[]} userGroups @param {readonly string[]} required */
function sharesGroup(userGroups, required) {
  return required.some((group) => userGroups.includes(group));
}

/**
 * Whether one approved capability is visible to a user. Pin state and downstream readiness are
 * checked elsewhere. `user` is null when the gateway does not authenticate (AUTH_MODE=none), which
 * counts as a user with no groups.
 * @param {{ toolName: string, annotations: { readOnlyHint?: boolean, destructiveHint?: boolean } }} capability
 * @param {import('../config.js').ServerConfig | undefined} server
 * @param {GatewayUser | null} user
 */
export function isVisibleTo(capability, server, user) {
  if (!server || !server.enabled) return false;
  const userGroups = user ? user.groups : [];
  if (server.groups.length > 0 && !sharesGroup(userGroups, server.groups)) return false;

  const { toolName } = capability;
  const { allow, deny, groups } = server.tools;
  if (deny.some((glob) => globMatches(glob, toolName))) return false;
  const explicitlyAllowed = allow.includes(toolName);
  if (allow.length > 0 && !explicitlyAllowed && !allow.some((glob) => globMatches(glob, toolName))) return false;

  if (Object.hasOwn(groups, toolName)) {
    const required = groups[toolName];
    if (required.length > 0 && !sharesGroup(userGroups, required)) return false;
  }

  const hints = capability.annotations ?? {};
  if (server.policy.readOnly && hints.readOnlyHint !== true) return false;
  if (!server.policy.allowDestructive && hints.destructiveHint === true && !explicitlyAllowed) return false;
  return true;
}
