import pino from 'pino';
import { isPrivateHost } from './config.js';

export const DEFAULT_DISCOVERY_REFRESH_MS = 5 * 60_000;
export const DEFAULT_DISCOVERY_TIMEOUT_MS = 10_000;

/** @param {string | undefined} raw */
export function parseDiscoveryRefreshMs(raw) {
  if (raw === undefined || raw === '') return DEFAULT_DISCOVERY_REFRESH_MS;
  if (!/^\d+$/.test(raw) || Number(raw) < 1000) {
    throw new Error('Invalid gateway config: DISCOVERY_REFRESH_MS must be an integer of at least 1000');
  }
  return Number(raw);
}

/**
 * Sanitize an arbitrary string to `[a-z0-9-]+`.
 * @param {unknown} raw
 * @param {string} [fallback]
 * @returns {string}
 */
export function sanitizeId(raw, fallback = 'service') {
  const cleaned = String(raw ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-');
  return cleaned || fallback;
}

/**
 * Extract the MCP endpoint URL from a Tunnus discovery service entry, or null if it is not an MCP service.
 * @param {any} svc
 * @returns {string | null}
 */
export function extractMcpUrl(svc) {
  if (!svc || typeof svc !== 'object') return null;
  const candidate = svc.mcp_url || svc.endpoints?.mcp || (svc.type === 'mcp' ? (svc.endpoint_url || svc.url) : null);
  return typeof candidate === 'string' && candidate.trim() !== '' ? candidate.trim() : null;
}

/**
 * Check that a discovered MCP URL is valid and allowed by the gateway's transport security rules.
 * @param {string} value
 * @param {NodeJS.ProcessEnv} env
 * @returns {string | null}
 */
function validMcpUrl(value, env) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.username || url.password) return null;
  if (url.protocol === 'https:') return url.href;
  if (url.protocol === 'http:' && env.GATEWAY_ALLOW_INSECURE_DOWNSTREAM === 'true' && isPrivateHost(url.hostname)) {
    return url.href;
  }
  return null;
}

export function normalizeUrlKey(value) {
  try {
    const u = new URL(value);
    const cleanPath = u.pathname.replace(/\/+$/, '') || '/';
    return `${u.origin}${cleanPath}`;
  } catch {
    return null;
  }
}

/**
 * Map a single Tunnus discovery service entry to a gateway ServerConfig, or null if filtered/non-MCP/invalid.
 * @param {any} svc
 * @param {import('./config.js').DiscoveryConfig} discovery
 * @param {number} index
 * @param {NodeJS.ProcessEnv} env
 * @param {{ warn: Function }} logger
 * @returns {import('./config.js').ServerConfig | null}
 */
export function mapDiscoveredService(svc, discovery, index, env, logger) {
  if (!svc || typeof svc !== 'object') return null;
  if (discovery.environments.length > 0) {
    const allowed = discovery.environments.map((e) => e.trim().toLowerCase());
    const svcEnv = typeof svc.environment === 'string' ? svc.environment.trim().toLowerCase() : '';
    if (svcEnv !== '' && !allowed.includes(svcEnv)) {
      return null;
    }
  }
  const rawUrl = extractMcpUrl(svc);
  if (!rawUrl) return null;
  const url = validMcpUrl(rawUrl, env);
  if (!url) {
    logger.warn({ discoveryUrl: discovery.url, service: svc.id ?? svc.name ?? null }, 'discovered MCP service has disallowed or invalid URL; skipping');
    return null;
  }
  if (env.GATEWAY_RESOURCE_URL) {
    const selfKey = normalizeUrlKey(env.GATEWAY_RESOURCE_URL);
    const svcKey = normalizeUrlKey(url);
    if (selfKey && svcKey && selfKey === svcKey) {
      return null;
    }
  }

  const discoverySlug = sanitizeId(discovery.name || new URL(discovery.url).hostname, `d${index}`);
  const serviceSlug = sanitizeId(svc.id || svc.slug || svc.client_id || svc.name || url);
  const id = `disc-${discoverySlug}-${serviceSlug}`;

  const title = typeof svc.name === 'string' && svc.name.trim()
    ? svc.name.trim()
    : (typeof svc.title === 'string' && svc.title.trim() ? svc.title.trim() : id);
  const description = typeof svc.description === 'string' ? svc.description : '';
  const metaGroups = Array.isArray(svc.metadata?.groups)
    ? svc.metadata.groups.filter((/** @type {unknown} */ g) => typeof g === 'string' && g.trim() !== '')
    : [];
  const groups = [...new Set([...metaGroups, ...discovery.groups])];
  /** @type {import('./config.js').ServerAuth} */
  const auth = discovery.provider && svc.auth?.type === 'oidc'
    ? { mode: 'user', provider: discovery.provider }
    : { mode: 'none' };

  return {
    id,
    title,
    description,
    enabled: svc.enabled === undefined ? true : Boolean(svc.enabled),
    transport: { type: 'http', url },
    groups,
    auth,
    tools: { allow: [], deny: [], groups: {} },
    policy: { readOnly: false, allowDestructive: false },
    limits: { timeoutMs: 30000, maxResultBytes: 262144 },
    capabilityProvider: Boolean(svc.capability_provider ?? svc.metadata?.capabilityProvider ?? false),
    trustUpdates: discovery.trustUpdates,
    requireApproval: discovery.requireApproval,
    exposeTools: null,
    toolList: 'shared',
  };
}

/**
 * Candidate discovery endpoint URLs for a configured base URL (`/api/v1/discovery` with `/discovery` fallback).
 * @param {string} baseUrl
 * @returns {string[]}
 */
function candidateUrls(baseUrl) {
  const trimmed = baseUrl.replace(/\/+$/, '');
  if (trimmed.endsWith('/api/v1/discovery')) {
    return [trimmed, `${trimmed.slice(0, -'/api/v1/discovery'.length)}/discovery`];
  }
  if (trimmed.endsWith('/discovery')) {
    return [trimmed];
  }
  return [`${trimmed}/api/v1/discovery`, `${trimmed}/discovery`];
}

/**
 * Poll one Tunnus discovery catalog with ETag/304 support and `/discovery` fallback.
 * Keeps `state.lastServices` on transient errors.
 * @param {{
 *   discovery: import('./config.js').DiscoveryConfig,
 *   index: number,
 *   etag: string | null,
 *   resolvedUrl: string | null,
 *   lastServices: any[],
 * }} state
 * @param {{ fetch: typeof fetch, timeoutMs: number, logger: { warn: Function } }} opts
 * @returns {Promise<any[]>}
 */
async function pollOne(state, { fetch: fetchImpl, timeoutMs, logger }) {
  const urls = state.resolvedUrl ? [state.resolvedUrl] : candidateUrls(state.discovery.url);
  for (let i = 0; i < urls.length; i += 1) {
    const target = urls[i];
    const hasFallback = i + 1 < urls.length;
    try {
      const headers = { Accept: 'application/json' };
      if (state.etag) headers['If-None-Match'] = state.etag;
      const res = await fetchImpl(target, { headers, signal: AbortSignal.timeout(timeoutMs) });
      if (res.status === 404 && hasFallback) continue;
      if (res.status === 304) {
        state.resolvedUrl = target;
        return state.lastServices;
      }
      if (!res.ok) {
        logger.warn({ url: target, status: res.status }, 'tunnus discovery poll returned non-OK status; keeping last known services');
        return state.lastServices;
      }
      const data = await res.json();
      const services = Array.isArray(data) ? data : (Array.isArray(data?.services) ? data.services : null);
      if (!services) {
        logger.warn({ url: target }, 'tunnus discovery payload missing services array; keeping last known services');
        return state.lastServices;
      }
      state.resolvedUrl = target;
      const etag = res.headers.get('etag');
      if (etag) state.etag = etag;
      state.lastServices = services;
      return services;
    } catch (err) {
      if (hasFallback && /** @type {any} */ (err)?.name !== 'TimeoutError') {
        // Only fall back on 404; network/timeout errors keep last known services.
      }
      logger.warn({ url: target, err: String(/** @type {any} */ (err)?.message ?? err) }, 'tunnus discovery poll failed; keeping last known services');
      return state.lastServices;
    }
  }
  return state.lastServices;
}

/**
 * Creates a Tunnus discovery poller that syncs discovered MCP servers into the gateway.
 * @param {{
 *   discoveries: readonly import('./config.js').DiscoveryConfig[],
 *   staticServerIds?: ReadonlySet<string>,
 *   staticTransportUrls?: Iterable<string>,
 *   env?: NodeJS.ProcessEnv,
 *   logger?: { info: Function, warn: Function, error: Function },
 *   fetch?: typeof fetch,
 *   timeoutMs?: number,
 *   refreshIntervalMs?: number,
 *   onSync: (servers: import('./config.js').ServerConfig[]) => Promise<void> | void,
 * }} deps
 */
export function createDiscoverySync({
  discoveries,
  staticServerIds = new Set(),
  staticTransportUrls = [],
  env = process.env,
  logger = pino({ level: 'silent' }),
  fetch: fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_DISCOVERY_TIMEOUT_MS,
  refreshIntervalMs = parseDiscoveryRefreshMs(env.DISCOVERY_REFRESH_MS),
  onSync,
}) {
  const states = discoveries.map((discovery, index) => ({
    discovery,
    index,
    etag: null,
    resolvedUrl: null,
    lastServices: [],
  }));
  // A discovered service at the same MCP URL as a static server is that server again: skip it, so a static
  // override does not produce a duplicate (compared with the same normalisation as the self-exclusion).
  const staticUrlKeys = new Set([...staticTransportUrls].map(normalizeUrlKey).filter((key) => key !== null));
  let stopped = false;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null;
  /** @type {Promise<import('./config.js').ServerConfig[]> | null} */
  let inflight = null;

  async function runSync() {
    const results = await Promise.all(states.map((s) => pollOne(s, { fetch: fetchImpl, timeoutMs, logger })));
    /** @type {Map<string, import('./config.js').ServerConfig>} */
    const byId = new Map();
    for (let i = 0; i < states.length; i += 1) {
      const discovery = states[i].discovery;
      for (const svc of results[i]) {
        const mapped = mapDiscoveredService(svc, discovery, i, env, logger);
        if (!mapped) continue;
        const transportKey = normalizeUrlKey(mapped.transport.url);
        if (transportKey !== null && staticUrlKeys.has(transportKey)) {
          logger.info({ serverId: mapped.id }, 'discovered server has the URL of a static server; static config takes precedence');
          continue;
        }
        if (staticServerIds.has(mapped.id)) {
          logger.warn({ serverId: mapped.id }, 'discovered server id conflicts with static config; static config takes precedence');
          continue;
        }
        if (byId.has(mapped.id)) continue;
        byId.set(mapped.id, mapped);
      }
    }
    const servers = [...byId.values()];
    if (!stopped) await onSync(servers);
    return servers;
  }

  function schedule() {
    if (stopped || states.length === 0) return;
    clearTimeout(timer ?? undefined);
    timer = setTimeout(() => {
      timer = null;
      syncOnce()
        .catch((err) => logger.error({ err: String(/** @type {any} */ (err)?.message ?? err) }, 'discovery sync failed'))
        .finally(() => schedule());
    }, refreshIntervalMs);
    timer.unref?.();
  }

  function syncOnce() {
    if (!inflight) {
      inflight = runSync().finally(() => {
        inflight = null;
      });
    }
    return inflight;
  }

  return {
    syncOnce,
    async start() {
      stopped = false;
      const servers = await syncOnce();
      schedule();
      return servers;
    },
    async stop() {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (inflight) await inflight.catch(() => {});
    },
  };
}
