import { parseGroups, slugify } from './state.js';

/**
 * Resolve the Tunnus discovery catalog endpoint(s) from a configured URL.
 * Accepts either a Tunnus base URL (e.g. `https://tunnus.example.org`) or a full
 * discovery endpoint (`.../api/v1/discovery` or `.../discovery`).
 * @param {string} rawUrl
 * @returns {string[]}
 */
export function resolveDiscoveryEndpoints(rawUrl) {
  const u = new URL(rawUrl);
  const cleanPath = u.pathname.replace(/\/+$/, '');
  if (/\/(?:api\/v1\/)?discovery$/i.test(cleanPath)) {
    return [u.toString()];
  }
  const primary = new URL(u.toString());
  primary.pathname = `${cleanPath}/api/v1/discovery`;
  const fallback = new URL(u.toString());
  fallback.pathname = `${cleanPath}/discovery`;
  return [primary.toString(), fallback.toString()];
}

/**
 * Determine whether a discovered Tunnus service is an MCP server or a standard application.
 * @param {any} svc
 * @returns {'mcp' | 'app'}
 */
export function classifyServiceKind(svc) {
  const type = String(svc?.type ?? '').toLowerCase();
  const metaKind = String(svc?.metadata?.kind ?? '').toLowerCase();
  if (type === 'mcp' || metaKind === 'mcp') return 'mcp';
  return 'app';
}

function validHttpUrl(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : null;
}

function resolveHttpUrl(value, baseUrl) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (validHttpUrl(trimmed)) return trimmed;
  if (!trimmed.startsWith('/') || !baseUrl) return null;
  try {
    return new URL(trimmed, baseUrl).toString();
  } catch {
    return null;
  }
}

/**
 * Build a single toolhub Tool item from a Tunnus service and resolved URL/kind.
 * @param {import('./state.js').DiscoverySource} source
 * @param {any} svc
 * @param {{ kind: 'app' | 'mcp', url: string, slugSuffix?: string, titleSuffix?: string, sectionOverride?: string }} opts
 */
function buildDiscoveredTool(source, svc, { kind, url, slugSuffix = '', titleSuffix = '', sectionOverride }) {
  const serviceId = String(svc?.id || slugify(svc?.name, kind));
  const meta = svc?.metadata && typeof svc.metadata === 'object' ? svc.metadata : {};
  const capabilities = Array.isArray(svc?.capabilities) ? svc.capabilities.map(String).filter(Boolean) : [];
  const serviceGroups = parseGroups(meta.groups);
  const groupSets = [];
  if (source.groups?.length) groupSets.push(source.groups);
  if (serviceGroups?.length) groupSets.push(serviceGroups);

  const metaParts = [];
  if (svc?.venue) metaParts.push(String(svc.venue));
  if (svc?.environment) metaParts.push(String(svc.environment));
  const fallbackDesc =
    kind === 'mcp'
      ? `MCP server${capabilities.length ? ` (${capabilities.slice(0, 4).join(', ')})` : ''}`
      : metaParts.length
        ? metaParts.join(' · ')
        : undefined;

  const defaultSection = kind === 'mcp' ? source.mcpSection || 'mcps' : source.section || 'apps';
  const section =
    sectionOverride ||
    (typeof meta.section === 'string' && meta.section.trim() ? meta.section.trim() : defaultSection);

  return {
    slug: `disc-${source.id}-${slugify(serviceId, 'svc')}${slugSuffix}`,
    title: `${String(svc?.name || serviceId)}${titleSuffix}`,
    description: typeof meta.description === 'string' && meta.description.trim() ? meta.description.trim() : fallbackDesc,
    icon: typeof meta.icon === 'string' && meta.icon.trim() ? meta.icon.trim() : kind === 'mcp' ? '🔌' : '🧩',
    url,
    section,
    groups: serviceGroups ?? source.groups,
    groupSets: groupSets.length ? groupSets : undefined,
    newTab: true,
    kind,
    sourceType: 'discovery',
    discoveryId: source.id,
    discoveryName: source.name,
    serviceId,
    serviceType: String(svc?.type || kind),
    venue: svc?.venue ? String(svc.venue) : undefined,
    environment: svc?.environment ? String(svc.environment).trim().toLowerCase() : undefined,
    capabilities,
    authType: svc?.auth?.type ? String(svc.auth.type) : undefined,
  };
}

/**
 * Map a Tunnus discovery service object into one or more toolhub Tool items.
 * Handles `endpoint_url`/`url`, as well as `ui_url`, `mcp_url`, and `endpoints.{ui,mcp,url}`.
 * @param {import('./state.js').DiscoverySource} source
 * @param {any} svc
 */
export function mapDiscoveredServices(source, svc) {
  const uiUrl = validHttpUrl(svc?.ui_url) || validHttpUrl(svc?.endpoints?.ui) || validHttpUrl(svc?.endpoints?.ui_url);
  const meta = svc?.metadata && typeof svc.metadata === 'object' ? svc.metadata : {};
  const metaMcp = meta?.mcp && typeof meta.mcp === 'object' ? meta.mcp : {};
  const mcpDeclaration =
    validHttpUrl(svc?.mcp_url) ||
    validHttpUrl(svc?.endpoints?.mcp) ||
    validHttpUrl(svc?.endpoints?.mcp_url) ||
    resolveHttpUrl(metaMcp?.endpoint || metaMcp?.url || metaMcp?.mcp_url, validHttpUrl(svc?.endpoint_url) || validHttpUrl(svc?.url));
  const mcpUrl = mcpDeclaration;
  const fallbackUrl =
    validHttpUrl(svc?.endpoint_url) ||
    validHttpUrl(svc?.url) ||
    validHttpUrl(svc?.endpoints?.url) ||
    validHttpUrl(svc?.endpoints?.default);

  if (uiUrl && mcpUrl) {
    const meta = svc?.metadata && typeof svc.metadata === 'object' ? svc.metadata : {};
    const mcpSection =
      typeof meta.mcpSection === 'string' && meta.mcpSection.trim()
        ? meta.mcpSection.trim()
        : source.mcpSection || 'mcps';
    return [
      buildDiscoveredTool(source, svc, { kind: 'app', url: uiUrl }),
      buildDiscoveredTool(source, svc, {
        kind: 'mcp',
        url: mcpUrl,
        slugSuffix: '-mcp',
        titleSuffix: ' (MCP)',
        sectionOverride: mcpSection,
      }),
    ];
  }

  if (uiUrl) {
    return [buildDiscoveredTool(source, svc, { kind: classifyServiceKind(svc), url: uiUrl })];
  }
  if (mcpUrl) {
    if (fallbackUrl) {
      return [
        buildDiscoveredTool(source, svc, { kind: classifyServiceKind(svc), url: fallbackUrl }),
        buildDiscoveredTool(source, svc, {
          kind: 'mcp',
          url: mcpUrl,
          slugSuffix: '-mcp',
          titleSuffix: ' (MCP)',
          sectionOverride: source.mcpSection || 'mcps',
        }),
      ];
    }
    return [buildDiscoveredTool(source, svc, { kind: 'mcp', url: mcpUrl })];
  }
  if (fallbackUrl) {
    return [buildDiscoveredTool(source, svc, { kind: classifyServiceKind(svc), url: fallbackUrl })];
  }
  return [];
}

/**
 * Map a Tunnus discovery service object into a single toolhub Tool item (or null).
 * @param {import('./state.js').DiscoverySource} source
 * @param {any} svc
 */
export function mapDiscoveredService(source, svc) {
  return mapDiscoveredServices(source, svc)[0] ?? null;
}

/** Extract sorted distinct lowercase environment names from a Tunnus discovery catalog. */
export function extractAvailableEnvironments(services, data) {
  const envs = new Set();
  if (Array.isArray(data?.environments)) {
    for (const e of data.environments) {
      const clean = String(e ?? '').trim().toLowerCase();
      if (clean) envs.add(clean);
    }
  }
  for (const svc of services) {
    const clean = String(svc?.environment ?? '').trim().toLowerCase();
    if (clean) envs.add(clean);
  }
  return [...envs].sort();
}

/** Filter services by source.environments (empty/undefined = all environments). */
export function filterServicesByEnvironments(source, services) {
  if (!source.environments?.length) return services;
  const allowed = new Set(source.environments.map((e) => e.toLowerCase()));
  return services.filter((svc) => {
    const env = String(svc?.environment ?? '').trim().toLowerCase();
    return !env || allowed.has(env);
  });
}

function mapCatalogServices(source, services) {
  return filterServicesByEnvironments(source, services).flatMap((s) => mapDiscoveredServices(source, s));
}

/**
 * Manages fetching and caching applications & MCPs from multiple Tunnus discovery sources.
 * @param {import('./state.js').StateStore} store
 * @param {{ fetchImpl?: typeof fetch, logger?: any, timeoutMs?: number }} [opts]
 */
export function createDiscoveryManager(store, opts = {}) {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const logger = opts.logger;
  const timeoutMs = opts.timeoutMs ?? 8000;

  /**
   * @type {Map<string, {
   *   status: 'pending' | 'ok' | 'error' | 'disabled',
   *   lastSyncedAt?: string,
   *   lastError?: string,
   *   etag?: string,
   *   endpoint?: string,
   *   catalogUpdatedAt?: string,
   *   availableEnvironments?: string[],
   *   services?: any[],
   *   tools: any[],
   * }>}
   */
  const cache = new Map();

  /** @param {import('./state.js').DiscoverySource} source */
  async function syncSource(source) {
    if (!source.enabled) {
      cache.set(source.id, { status: 'disabled', availableEnvironments: [], services: [], tools: [] });
      return cache.get(source.id);
    }

    const prev = cache.get(source.id);
    const endpoints = prev?.endpoint ? [prev.endpoint] : resolveDiscoveryEndpoints(source.url);
    let lastErr;

    for (const endpoint of endpoints) {
      try {
        /** @type {Record<string, string>} */
        const headers = { accept: 'application/json' };
        if (prev?.etag && prev?.endpoint === endpoint) {
          headers['if-none-match'] = prev.etag;
        }
        const res = await fetchImpl(endpoint, {
          headers,
          signal: AbortSignal.timeout(timeoutMs),
        });

        if (res.status === 304 && prev) {
          const services = prev.services ?? [];
          const updated = {
            ...prev,
            status: /** @type {const} */ ('ok'),
            lastSyncedAt: new Date().toISOString(),
            lastError: undefined,
            tools: prev.services ? mapCatalogServices(source, services) : prev.tools,
          };
          cache.set(source.id, updated);
          return updated;
        }

        if (res.status === 404 && endpoints.length > 1 && endpoint !== endpoints[endpoints.length - 1]) {
          continue;
        }

        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }

        const data = await res.json();
        const services = Array.isArray(data?.services) ? data.services : [];
        const availableEnvironments = extractAvailableEnvironments(services, data);
        const tools = mapCatalogServices(source, services);
        const entry = {
          status: /** @type {const} */ ('ok'),
          lastSyncedAt: new Date().toISOString(),
          lastError: undefined,
          etag: res.headers.get('etag') || undefined,
          endpoint,
          catalogUpdatedAt: typeof data?.updated_at === 'string' ? data.updated_at : undefined,
          availableEnvironments,
          services,
          tools,
        };
        cache.set(source.id, entry);
        return entry;
      } catch (err) {
        lastErr = err;
      }
    }

    const message = lastErr instanceof Error ? lastErr.message : String(lastErr || 'Discovery fetch failed');
    logger?.warn({ discoveryId: source.id, url: source.url, err: message }, 'tunnus discovery sync failed');
    const failed = {
      status: /** @type {const} */ ('error'),
      lastSyncedAt: new Date().toISOString(),
      lastError: message,
      etag: prev?.etag,
      endpoint: prev?.endpoint,
      catalogUpdatedAt: prev?.catalogUpdatedAt,
      availableEnvironments: prev?.availableEnvironments ?? [],
      services: prev?.services ?? [],
      tools: prev?.tools ?? [],
    };
    cache.set(source.id, failed);
    return failed;
  }

  return {
    /** Sync all configured discovery sources and prune removed ones from cache. */
    async syncAll() {
      const sources = store.listDiscoveries();
      const activeIds = new Set(sources.map((s) => s.id));
      for (const key of cache.keys()) {
        if (!activeIds.has(key)) cache.delete(key);
      }
      await Promise.all(sources.map((s) => syncSource(s)));
    },

    /** @param {string} id */
    async syncOne(id) {
      const source = store.getDiscovery(id);
      if (!source) {
        cache.delete(id);
        return null;
      }
      return syncSource(source);
    },

    /** @param {string} id */
    evict(id) {
      cache.delete(id);
    },

    /** Return all currently cached tools from enabled discovery sources. */
    getDiscoveredTools() {
      const sources = store.listDiscoveries();
      const tools = [];
      for (const source of sources) {
        if (!source.enabled) continue;
        const entry = cache.get(source.id);
        if (entry?.tools?.length) {
          // Re-map if source metadata (name/groups/sections) was edited
          tools.push(...entry.tools);
        }
      }
      return tools;
    },

    /** Return discovery sources enriched with live sync status. */
    getDiscoveryStatuses() {
      return store.listDiscoveries().map((source) => {
        const entry = cache.get(source.id);
        const status = !source.enabled ? 'disabled' : entry?.status ?? 'pending';
        const tools = source.enabled ? (entry?.tools ?? []) : [];
        return {
          ...source,
          status,
          lastSyncedAt: entry?.lastSyncedAt,
          lastError: entry?.lastError,
          catalogUpdatedAt: entry?.catalogUpdatedAt,
          availableEnvironments: entry?.availableEnvironments ?? [],
          totalCount: tools.length,
          appCount: tools.filter((t) => t.kind === 'app').length,
          mcpCount: tools.filter((t) => t.kind === 'mcp').length,
        };
      });
    },
  };
}

/** @typedef {ReturnType<typeof createDiscoveryManager>} DiscoveryManager */
