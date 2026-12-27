import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Gateway configuration: an ESM file named by GATEWAY_CONFIG whose default export is
 * `{ servers: [...] }`. Secrets are never stored in the file, only the names of env vars.
 *
 * @typedef {{ type: 'http', url: string }} HttpTransport
 * @typedef {{ mode: 'none' }
 *   | { mode: 'header', name: string, valueEnv: string }
 *   | { mode: 'client_credentials', tokenUrl: string | null, issuer: string | null, clientId: string,
 *       clientSecretEnv: string, resource: string | null, scope: string | null }
 *   | { mode: 'user', provider: string }} ServerAuth
 *   (`user`: each call carries the signed-in user's connected account for `provider`)
 * @typedef {{ allow: string[], deny: string[], groups: Record<string, string[]> }} ToolFilter
 * @typedef {{ readOnly: boolean, allowDestructive: boolean }} ServerPolicy
 * @typedef {{ timeoutMs: number, maxResultBytes: number }} ServerLimits
 * @typedef {{ id: string, title: string, description: string, enabled: boolean, transport: HttpTransport,
 *   groups: string[], auth: ServerAuth, tools: ToolFilter, policy: ServerPolicy, limits: ServerLimits,
 *   capabilityProvider: boolean, trustUpdates: boolean, requireApproval: boolean,
 *   exposeTools: ExposeTools | null, toolList: 'shared' | 'user' }} ServerConfig
 *   (`exposeTools` null means inherit the gateway default)
 *   (`toolList` 'user': the server's tool list is closed, so it is read per user with that user's connected
 *   account (auth mode user) and shown only to that user. 'shared' (default): one list, read anonymously)
 * @typedef {'generic' | 'direct'} ExposeTools
 * @typedef {{ id: string, title: string, issuer: string | null, authorizationEndpoint: string | null,
 *   tokenEndpoint: string | null, revocationEndpoint: string | null, userinfoEndpoint: string | null,
 *   clientId: string, clientSecretEnv: string, scopes: string[], resource: string[],
 *   accountLabelClaim: string | null, usePkce: boolean }} ProviderConfig
 *   (connected-account providers; `resource` is always a list, empty when none is set)
 * @typedef {{ name: string | null, url: string, environments: string[], groups: string[],
 *   provider: string | null, trustUpdates: boolean, requireApproval: boolean }} DiscoveryConfig
 * @typedef {{ servers: ServerConfig[], exposeTools: ExposeTools, providers: ProviderConfig[],
 *   discoveries: DiscoveryConfig[] }} GatewayConfig
 */

const ID_RE = /^[a-z0-9-]+$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEADER_NAME_RE = /^[A-Za-z0-9-]+$/;

const TOP_KEYS = ['servers', 'exposeTools', 'providers', 'discoveries'];
const DISCOVERY_KEYS = ['name', 'url', 'environments', 'groups', 'provider', 'trustUpdates', 'requireApproval'];
const EXPOSE_MODES = Object.freeze(['generic', 'direct']);
const SERVER_KEYS = [
  'id', 'title', 'description', 'enabled', 'transport', 'groups', 'auth', 'tools', 'policy', 'limits',
  'capabilityProvider', 'trustUpdates', 'requireApproval', 'exposeTools', 'toolList',
];

function fail(msg) {
  throw new Error(`Invalid gateway config: ${msg}`);
}

/** @param {any} v */
function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * @param {any} obj
 * @param {string[]} allowed
 * @param {string} where
 */
function checkKeys(obj, allowed, where) {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) fail(`${where} has unknown key "${key}"`);
  }
}

/** @param {any} v @param {string} where */
function requireObject(v, where) {
  if (!isObject(v)) fail(`${where} must be an object`);
  return v;
}

/** @param {any} v @param {string} where */
function requireString(v, where) {
  if (typeof v !== 'string' || v.trim() === '') fail(`${where} must be a non-empty string`);
  return v;
}

/** @param {any} v @param {string} where */
function optionalString(v, where) {
  if (v === undefined) return null;
  return requireString(v, where);
}

/** @param {any} v @param {boolean} fallback @param {string} where */
function optionalBool(v, fallback, where) {
  if (v === undefined) return fallback;
  if (typeof v !== 'boolean') fail(`${where} must be true or false`);
  return v;
}

/** @param {any} v @param {number} fallback @param {string} where */
function optionalPositiveInt(v, fallback, where) {
  if (v === undefined) return fallback;
  if (!Number.isInteger(v) || v <= 0) fail(`${where} must be a positive integer`);
  return v;
}

/**
 * @param {any} v
 * @param {string} where
 * @returns {ExposeTools | undefined}
 */
function exposeMode(v, where) {
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || !EXPOSE_MODES.includes(v)) fail(`${where} must be one of ${EXPOSE_MODES.join(', ')}`);
  return /** @type {ExposeTools} */ (v);
}

/** @param {any} v @param {string} where @returns {string[]} */
function stringList(v, where) {
  if (v === undefined) return [];
  if (!Array.isArray(v)) fail(`${where} must be an array`);
  return v.map((item, i) => requireString(item, `${where}[${i}]`));
}

const PROVIDER_KEYS = [
  'id', 'title', 'issuer', 'authorizationEndpoint', 'tokenEndpoint', 'revocationEndpoint', 'userinfoEndpoint',
  'clientId', 'clientSecretEnv', 'scopes', 'resource', 'accountLabelClaim', 'usePkce',
];
const CLAIM_NAME_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

/** True for loopback, RFC 1918, link-local and unique-local addresses, and localhost names. */
export function isPrivateHost(hostname) {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  const ipVersion = net.isIP(host);
  if (ipVersion === 4) {
    const [a, b] = host.split('.').map(Number);
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  if (ipVersion === 6) return host === '::1' || /^f[cd]/.test(host) || /^fe[89ab]/.test(host);
  return false;
}

/**
 * @param {any} value
 * @param {string} where
 * @param {NodeJS.ProcessEnv} env
 */
function checkUrl(value, where, env) {
  requireString(value, where);
  let url;
  try {
    url = new URL(value);
  } catch {
    fail(`${where} is not a valid URL`);
  }
  if (url.username || url.password) fail(`${where} must not contain credentials`);
  if (url.protocol === 'https:') return url.href;
  if (url.protocol === 'http:' && env.GATEWAY_ALLOW_INSECURE_DOWNSTREAM === 'true' && isPrivateHost(url.hostname)) {
    return url.href;
  }
  fail(`${where} must use https (http is allowed only for private or loopback hosts when GATEWAY_ALLOW_INSECURE_DOWNSTREAM=true)`);
}

/**
 * Checks that an env var name is well formed and that the variable is set.
 * @param {any} name
 * @param {string} where
 * @param {NodeJS.ProcessEnv} env
 */
function requireEnvRef(name, where, env) {
  if (typeof name !== 'string' || !ENV_NAME_RE.test(name)) fail(`${where} must be an environment variable name`);
  if (!env[name]) fail(`${where} refers to environment variable ${name}, which is not set`);
  return name;
}

/**
 * @param {any} raw
 * @param {string} where
 * @param {NodeJS.ProcessEnv} env
 * @returns {ServerAuth}
 */
function normalizeAuth(raw, where, env) {
  if (raw === undefined) return { mode: 'none' };
  requireObject(raw, where);
  switch (raw.mode) {
    case 'none':
      checkKeys(raw, ['mode'], where);
      return { mode: 'none' };
    case 'header': {
      checkKeys(raw, ['mode', 'name', 'valueEnv'], where);
      const name = requireString(raw.name, `${where}.name`);
      if (!HEADER_NAME_RE.test(name)) fail(`${where}.name is not a valid header name`);
      return { mode: 'header', name, valueEnv: requireEnvRef(raw.valueEnv, `${where}.valueEnv`, env) };
    }
    case 'client_credentials': {
      checkKeys(raw, ['mode', 'tokenUrl', 'issuer', 'clientId', 'clientSecretEnv', 'resource', 'scope'], where);
      if ((raw.tokenUrl === undefined) === (raw.issuer === undefined)) {
        fail(`${where} needs exactly one of tokenUrl or issuer`);
      }
      return {
        mode: 'client_credentials',
        tokenUrl: raw.tokenUrl === undefined ? null : checkUrl(raw.tokenUrl, `${where}.tokenUrl`, env),
        issuer: raw.issuer === undefined ? null : checkUrl(raw.issuer, `${where}.issuer`, env),
        clientId: requireString(raw.clientId, `${where}.clientId`),
        clientSecretEnv: requireEnvRef(raw.clientSecretEnv, `${where}.clientSecretEnv`, env),
        resource: optionalString(raw.resource, `${where}.resource`),
        scope: optionalString(raw.scope, `${where}.scope`),
      };
    }
    case 'user': {
      checkKeys(raw, ['mode', 'provider'], where);
      const provider = requireString(raw.provider, `${where}.provider`);
      if (!ID_RE.test(provider)) fail(`${where}.provider must match ^[a-z0-9-]+$`);
      return { mode: 'user', provider };
    }
    default:
      fail(`${where}.mode must be one of none, header, client_credentials, user`);
  }
}

/**
 * @param {any} raw
 * @param {string} where
 * @returns {ToolFilter}
 */
function normalizeTools(raw, where) {
  if (raw === undefined) return { allow: [], deny: [], groups: {} };
  requireObject(raw, where);
  checkKeys(raw, ['allow', 'deny', 'groups'], where);
  const groups = {};
  if (raw.groups !== undefined) {
    requireObject(raw.groups, `${where}.groups`);
    for (const [tool, list] of Object.entries(raw.groups)) {
      groups[requireString(tool, `${where}.groups key`)] = stringList(list, `${where}.groups.${tool}`);
    }
  }
  return {
    allow: stringList(raw.allow, `${where}.allow`),
    deny: stringList(raw.deny, `${where}.deny`),
    groups,
  };
}

/**
 * @param {any} raw
 * @param {string} where
 * @returns {ServerPolicy}
 */
function normalizePolicy(raw, where) {
  if (raw === undefined) return { readOnly: false, allowDestructive: false };
  requireObject(raw, where);
  checkKeys(raw, ['readOnly', 'allowDestructive'], where);
  return {
    readOnly: optionalBool(raw.readOnly, false, `${where}.readOnly`),
    allowDestructive: optionalBool(raw.allowDestructive, false, `${where}.allowDestructive`),
  };
}

/**
 * @param {any} raw
 * @param {string} where
 * @returns {ServerLimits}
 */
function normalizeLimits(raw, where) {
  if (raw === undefined) return { timeoutMs: 30000, maxResultBytes: 262144 };
  requireObject(raw, where);
  checkKeys(raw, ['timeoutMs', 'maxResultBytes'], where);
  return {
    timeoutMs: optionalPositiveInt(raw.timeoutMs, 30000, `${where}.timeoutMs`),
    maxResultBytes: optionalPositiveInt(raw.maxResultBytes, 262144, `${where}.maxResultBytes`),
  };
}

/**
 * A connected-account provider (docs/mcp-gateway-plan.md section 7). Two shapes:
 * - discovery: `issuer` only; the endpoints come from its metadata (RFC 8414 or OIDC discovery);
 * - explicit: `authorizationEndpoint` and `tokenEndpoint`, with optional `revocationEndpoint`,
 *   `userinfoEndpoint` and an `issuer` identifier. The identifier is what an ID token's `iss` and an
 *   RFC 9207 `iss` parameter are checked against, so `openid` in `scopes` needs it.
 * @param {any} raw
 * @param {number} index
 * @param {NodeJS.ProcessEnv} env
 * @returns {ProviderConfig}
 */
function normalizeProvider(raw, index, env) {
  const where = `providers[${index}]`;
  requireObject(raw, where);
  checkKeys(raw, PROVIDER_KEYS, where);
  const id = requireString(raw.id, `${where}.id`);
  if (!ID_RE.test(id)) fail(`${where}.id must match ^[a-z0-9-]+$`);
  const at = `providers[${id}]`;

  const explicit = raw.authorizationEndpoint !== undefined || raw.tokenEndpoint !== undefined;
  if (explicit) {
    if (raw.authorizationEndpoint === undefined || raw.tokenEndpoint === undefined) {
      fail(`${at} needs both authorizationEndpoint and tokenEndpoint`);
    }
  } else {
    if (raw.issuer === undefined) fail(`${at} needs issuer, or authorizationEndpoint and tokenEndpoint`);
    if (raw.revocationEndpoint !== undefined || raw.userinfoEndpoint !== undefined) {
      fail(`${at}: revocationEndpoint and userinfoEndpoint are only for explicit endpoints; the issuer's metadata provides them`);
    }
  }

  const issuer = raw.issuer === undefined ? null : issuerIdentifier(raw.issuer, `${at}.issuer`, env);
  const scopes = stringList(raw.scopes, `${at}.scopes`);
  for (const scope of scopes) if (/\s/.test(scope)) fail(`${at}.scopes must not contain spaces`);
  if (scopes.includes('openid') && issuer === null) fail(`${at} requests the openid scope, which needs issuer`);

  return {
    id,
    title: requireString(raw.title, `${at}.title`),
    issuer,
    authorizationEndpoint: raw.authorizationEndpoint === undefined ? null : checkUrl(raw.authorizationEndpoint, `${at}.authorizationEndpoint`, env),
    tokenEndpoint: raw.tokenEndpoint === undefined ? null : checkUrl(raw.tokenEndpoint, `${at}.tokenEndpoint`, env),
    revocationEndpoint: raw.revocationEndpoint === undefined ? null : checkUrl(raw.revocationEndpoint, `${at}.revocationEndpoint`, env),
    userinfoEndpoint: raw.userinfoEndpoint === undefined ? null : checkUrl(raw.userinfoEndpoint, `${at}.userinfoEndpoint`, env),
    clientId: requireString(raw.clientId, `${at}.clientId`),
    clientSecretEnv: requireEnvRef(raw.clientSecretEnv, `${at}.clientSecretEnv`, env),
    scopes,
    resource: resourceList(raw.resource, `${at}.resource`, env),
    accountLabelClaim: raw.accountLabelClaim === undefined ? null : claimName(raw.accountLabelClaim, `${at}.accountLabelClaim`),
    usePkce: optionalBool(raw.usePkce, true, `${at}.usePkce`),
  };
}

/** An issuer URL or identifier: https, no query or fragment, no trailing slash. */
function issuerIdentifier(value, where, env) {
  const href = checkUrl(value, where, env);
  const url = new URL(href);
  if (url.search || url.hash) fail(`${where} must not have a query or fragment`);
  return href.replace(/\/+$/, '');
}

/** RFC 8707 resource indicators: one URL or a list of URLs. Always returned as a list. No fragment. */
function resourceList(v, where, env) {
  if (v === undefined) return [];
  if (typeof v === 'string') return [resourceUrl(v, where, env)];
  if (!Array.isArray(v) || v.length === 0) fail(`${where} must be a URL or a non-empty array of URLs`);
  return v.map((item, i) => resourceUrl(item, `${where}[${i}]`, env));
}

/** @param {any} value @param {string} where @param {NodeJS.ProcessEnv} env */
function resourceUrl(value, where, env) {
  const href = checkUrl(value, where, env);
  if (new URL(href).hash) fail(`${where} must not have a fragment (RFC 8707)`);
  return href;
}

/** @param {any} v @param {string} where */
function claimName(v, where) {
  if (typeof v !== 'string' || !CLAIM_NAME_RE.test(v)) fail(`${where} must be a claim name`);
  return v;
}

/**
 * @param {any} raw
 * @param {number} index
 * @param {NodeJS.ProcessEnv} env
 * @returns {ServerConfig}
 */
function normalizeServer(raw, index, env) {
  const where = `servers[${index}]`;
  requireObject(raw, where);
  checkKeys(raw, SERVER_KEYS, where);
  const id = requireString(raw.id, `${where}.id`);
  if (!ID_RE.test(id)) fail(`${where}.id must match ^[a-z0-9-]+$`);
  const at = `servers[${id}]`;

  const transport = requireObject(raw.transport, `${at}.transport`);
  if (transport.type === 'stdio') fail(`${at}.transport "stdio" is not supported yet`);
  if (transport.type !== 'http') fail(`${at}.transport.type must be "http"`);
  checkKeys(transport, ['type', 'url'], `${at}.transport`);

  return {
    id,
    title: requireString(raw.title, `${at}.title`),
    description: raw.description === undefined ? '' : requireString(raw.description, `${at}.description`),
    enabled: optionalBool(raw.enabled, true, `${at}.enabled`),
    transport: { type: 'http', url: checkUrl(transport.url, `${at}.transport.url`, env) },
    groups: stringList(raw.groups, `${at}.groups`),
    auth: normalizeAuth(raw.auth, `${at}.auth`, env),
    tools: normalizeTools(raw.tools, `${at}.tools`),
    policy: normalizePolicy(raw.policy, `${at}.policy`),
    limits: normalizeLimits(raw.limits, `${at}.limits`),
    capabilityProvider: optionalBool(raw.capabilityProvider, false, `${at}.capabilityProvider`),
    trustUpdates: optionalBool(raw.trustUpdates, false, `${at}.trustUpdates`),
    requireApproval: optionalBool(raw.requireApproval, true, `${at}.requireApproval`),
    exposeTools: exposeMode(raw.exposeTools, `${at}.exposeTools`) ?? null,
    toolList: toolListMode(raw.toolList, `${at}.toolList`, raw.auth),
  };
}

/**
 * @param {any} v
 * @param {string} where
 * @param {any} auth  The raw auth setting: a per-user list needs the user's connected account.
 * @returns {'shared' | 'user'}
 */
function toolListMode(v, where, auth) {
  if (v === undefined || v === 'shared') return 'shared';
  if (v !== 'user') fail(`${where} must be "shared" or "user"`);
  if (!auth || auth.mode !== 'user') fail(`${where} "user" needs auth mode "user", so that each user's list is read with that user's account`);
  return 'user';
}

/** Recursively freeze plain objects and arrays. */
function deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

/**
 * Connected accounts and the hand-off need settings beyond the file: the database, the OAuth identity of the
 * MCP caller, the public URL of the gateway (the connect links) and the requestState secret. Checked here,
 * so a missing setting stops the process before anything listens. Names only in messages, never values.
 * @param {ServerConfig[]} servers
 * @param {Set<string>} providerIds
 * @param {boolean} hasProviders
 * @param {NodeJS.ProcessEnv} env
 */
function checkAccountSettings(servers, providerIds, hasProviders, env) {
  const userServers = servers.filter((server) => server.auth.mode === 'user');
  for (const server of servers) {
    if (server.auth.mode !== 'user') continue;
    if (!providerIds.has(server.auth.provider)) {
      fail(`servers[${server.id}].auth.provider names "${server.auth.provider}", which is not a configured provider`);
    }
  }
  if (userServers.length === 0 && !hasProviders) return;
  const what = userServers.length > 0 ? 'servers with auth mode "user"' : 'providers';
  if (!env.DATABASE_URL) fail(`${what} need DATABASE_URL: connected accounts are stored in the database`);
  if (userServers.length > 0 && env.AUTH_MODE !== 'oauth') {
    fail('servers with auth mode "user" need AUTH_MODE=oauth, so that each call has a signed-in gateway user');
  }
  if (!env.GATEWAY_PUBLIC_URL) fail('connected accounts need GATEWAY_PUBLIC_URL (the public URL of the gateway, with BASE_PATH)');
  checkPublicUrl(env.GATEWAY_PUBLIC_URL, env);
  if (!env.GATEWAY_STATE_SECRET || env.GATEWAY_STATE_SECRET.length < 32) {
    fail('connected accounts need GATEWAY_STATE_SECRET, at least 32 characters');
  }
}

/**
 * GATEWAY_PUBLIC_URL: the gateway's public base URL. Its path must be BASE_PATH (the same rule as the
 * other public URLs), with no query or fragment.
 * @param {string} value
 * @param {NodeJS.ProcessEnv} env
 */
function checkPublicUrl(value, env) {
  let url;
  try {
    url = new URL(value);
  } catch {
    fail('GATEWAY_PUBLIC_URL is not a valid URL');
  }
  if (url.username || url.password) fail('GATEWAY_PUBLIC_URL must not contain credentials');
  if (url.search || url.hash) fail('GATEWAY_PUBLIC_URL must not have a query or fragment');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && env.GATEWAY_ALLOW_INSECURE_DOWNSTREAM === 'true' && isPrivateHost(url.hostname))) {
    fail('GATEWAY_PUBLIC_URL must use https');
  }
  const basePath = String(env.BASE_PATH ?? '').trim().replace(/^\/+|\/+$/g, '');
  const expected = basePath ? `/${basePath}` : '';
  if (url.pathname.replace(/\/+$/, '') !== expected) {
    fail(`GATEWAY_PUBLIC_URL path must be ${expected || '/'} (BASE_PATH)`);
  }
}

/**
 * The connected-account provider that a capability needs, or null. A `requiresAccount` item names its
 * provider; otherwise a server in `user` mode uses its own provider.
 * @param {Pick<ServerConfig, 'auth'>} server
 * @param {string | undefined} requiresAccount
 * @returns {string | null}
 */
export function accountProviderOf(server, requiresAccount) {
  if (requiresAccount !== undefined) return requiresAccount;
  return server.auth.mode === 'user' ? server.auth.provider : null;
}

/**
 * @param {any} raw
 * @param {number} index
 * @param {NodeJS.ProcessEnv} env
 * @returns {DiscoveryConfig}
 */
function normalizeDiscovery(raw, index, env) {
  const where = `discoveries[${index}]`;
  requireObject(raw, where);
  checkKeys(raw, DISCOVERY_KEYS, where);
  const provider = optionalString(raw.provider, `${where}.provider`);
  if (provider !== null && !ID_RE.test(provider)) fail(`${where}.provider must match ^[a-z0-9-]+$`);
  return {
    name: optionalString(raw.name, `${where}.name`),
    url: checkUrl(raw.url, `${where}.url`, env),
    environments: stringList(raw.environments, `${where}.environments`),
    groups: stringList(raw.groups, `${where}.groups`),
    provider,
    trustUpdates: optionalBool(raw.trustUpdates, false, `${where}.trustUpdates`),
    requireApproval: optionalBool(raw.requireApproval, true, `${where}.requireApproval`),
  };
}

/**
 * Validate a raw config object, fill defaults and return a frozen normalized config.
 * Throws on the first problem found.
 * @param {any} raw
 * @param {{ env?: NodeJS.ProcessEnv }} [options]
 * @returns {Readonly<GatewayConfig>}
 */
export function validateConfig(raw, { env = process.env } = {}) {
  requireObject(raw, 'config');
  checkKeys(raw, TOP_KEYS, 'config');
  const rawServers = raw.servers === undefined && raw.discoveries !== undefined ? [] : raw.servers;
  if (!Array.isArray(rawServers)) fail('servers must be an array');
  const ids = new Set();
  const servers = rawServers.map((server, i) => {
    const normalized = normalizeServer(server, i, env);
    if (ids.has(normalized.id)) fail(`duplicate server id "${normalized.id}"`);
    ids.add(normalized.id);
    return normalized;
  });
  if (raw.providers !== undefined && !Array.isArray(raw.providers)) fail('providers must be an array');
  const providerIds = new Set();
  const providers = (raw.providers ?? []).map((provider, i) => {
    const normalized = normalizeProvider(provider, i, env);
    if (providerIds.has(normalized.id)) fail(`duplicate provider id "${normalized.id}"`);
    providerIds.add(normalized.id);
    return normalized;
  });
  if (raw.discoveries !== undefined && !Array.isArray(raw.discoveries)) fail('discoveries must be an array');
  const discoveries = (raw.discoveries ?? []).map((discovery, i) => {
    const normalized = normalizeDiscovery(discovery, i, env);
    if (normalized.provider !== null && !providerIds.has(normalized.provider)) {
      fail(`discoveries[${i}].provider names "${normalized.provider}", which is not a configured provider`);
    }
    return normalized;
  });
  checkAccountSettings(servers, providerIds, providers.length > 0, env);
  return deepFreeze({
    servers,
    exposeTools: exposeMode(raw.exposeTools, 'exposeTools') ?? 'generic',
    providers,
    discoveries,
  });
}

/**
 * How a server's capabilities are exposed to AI clients: its own `exposeTools` when set, otherwise
 * the gateway default. See docs/mcp-gateway-plan.md section 4.
 * @param {Readonly<GatewayConfig>} config
 * @param {Readonly<ServerConfig>} server
 * @returns {ExposeTools}
 */
export function effectiveExposeTools(config, server) {
  return server.exposeTools ?? config.exposeTools;
}

/**
 * Parse TUNNUS_DISCOVERY_URLS and TUNNUS_DISCOVERY_ENVIRONMENTS from env into raw discovery entries.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ url: string, environments?: string[] }[]}
 */
export function discoveriesFromEnv(env = process.env) {
  const rawUrls = String(env.TUNNUS_DISCOVERY_URLS ?? '')
    .split(',')
    .map((u) => u.trim())
    .filter(Boolean);
  if (rawUrls.length === 0) return [];
  const environments = String(env.TUNNUS_DISCOVERY_ENVIRONMENTS ?? '')
    .split(',')
    .map((e) => e.trim())
    .filter(Boolean);
  return rawUrls.map((url) => (environments.length > 0 ? { url, environments } : { url }));
}

/**
 * Load the config file named by GATEWAY_CONFIG (or build from TUNNUS_DISCOVERY_URLS if GATEWAY_CONFIG
 * is unset) and validate it, merging any TUNNUS_DISCOVERY_URLS entries.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<Readonly<GatewayConfig>>}
 */
export async function loadConfig(env = process.env) {
  const envDiscoveries = discoveriesFromEnv(env);
  if (!env.GATEWAY_CONFIG) {
    if (envDiscoveries.length === 0) fail('GATEWAY_CONFIG must name a config file');
    return validateConfig({ servers: [], discoveries: envDiscoveries }, { env });
  }
  const file = path.resolve(env.GATEWAY_CONFIG);
  const mod = await import(pathToFileURL(file).href);
  const raw = mod.default;
  if (envDiscoveries.length === 0) return validateConfig(raw, { env });
  requireObject(raw, 'config');
  const existing = Array.isArray(raw.discoveries) ? raw.discoveries : [];
  const existingUrls = new Set(existing.map((d) => (isObject(d) ? d.url : null)));
  const merged = [...existing, ...envDiscoveries.filter((d) => !existingUrls.has(d.url))];
  return validateConfig({ ...raw, discoveries: merged }, { env });
}
