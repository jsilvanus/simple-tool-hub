import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pino from 'pino';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createAuthProvider } from './auth.js';

const PKG = JSON.parse(readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'package.json'), 'utf8'));

export const DEFAULT_REFRESH_INTERVAL_MS = 10 * 60_000;
export const BACKOFF_CAP_MS = 10 * 60_000;
export const DEFAULT_BACKOFF_BASE_MS = 30_000;
/** Trailing debounce for a downstream tools/list_changed before the gateway re-discovers the server. */
export const DEFAULT_LIST_CHANGED_DEBOUNCE_MS = 2_000;
/** Consecutive failures before a server is reported `down` (before that it is `degraded`). */
export const DOWN_AFTER_FAILURES = 3;
/** Upper bound on tools/list pages for one server, a guard against cursors that never end. */
export const MAX_TOOL_PAGES = 100;
/** Capability-provider contract v1 (docs/capability-provider-v1.md). */
export const CAPABILITY_PROVIDER_EXTENSION = 'io.github.jsilvanus/capability-provider';
export const CAPABILITY_PROVIDER_VERSION = 1;
/** Tools a provider server uses for the contract. They are never catalogued or callable as plain tools. */
export const PROVIDER_RESERVED_TOOLS = Object.freeze(['cp_list', 'cp_describe', 'cp_invoke']);
/** Caps on cp_list paging (spec section 2.1). Beyond them the gateway keeps what it has. */
export const MAX_PROVIDER_PAGES = 50;
export const MAX_PROVIDER_ITEMS = 1000;
const PROVIDER_ID_RE = /^[a-z0-9_.-]{1,64}$/;
const PROVIDER_TITLE_MAX_CHARS = 200;
const PROVIDER_ACCOUNT_MAX_CHARS = 64;

export class DownstreamUnavailableError extends Error {
  constructor(serverId) {
    super(`downstream server "${serverId}" is unavailable`);
    this.name = 'DownstreamUnavailableError';
    this.serverId = serverId;
  }
}

/** @param {string | undefined} raw */
export function parseRefreshInterval(raw) {
  if (raw === undefined || raw === '') return DEFAULT_REFRESH_INTERVAL_MS;
  if (!/^\d+$/.test(raw) || Number(raw) < 1000) {
    throw new Error('Invalid gateway config: GATEWAY_REFRESH_INTERVAL_MS must be an integer of at least 1000');
  }
  return Number(raw);
}

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

/** A short, single-line description of an error: its name and message, no request or response data. */
function describeError(err) {
  const message = typeof err?.message === 'string' ? err.message : 'unknown error';
  // eslint-disable-next-line no-control-regex
  return `${err?.name || 'Error'}: ${message.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 200)}`;
}

function byName(a, b) {
  if (a.name < b.name) return -1;
  return a.name > b.name ? 1 : 0;
}

/** @param {unknown} v @returns {v is Record<string, any>} */
function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * The contract declaration of a connected server, or undefined when it does not declare it.
 * A discover result (2026-07-28) carries it under `capabilities`; an initialize result (2025-11-25)
 * under the server capabilities. The version is whatever was declared, so the caller can reject it.
 * @param {{ getDiscoverResult: () => any, getServerCapabilities: () => any }} client
 * @returns {{ version: unknown } | undefined}
 */
export function declaredContract(client) {
  const fromDiscover = client.getDiscoverResult()?.capabilities?.extensions;
  const extensions = fromDiscover ?? client.getServerCapabilities()?.extensions;
  if (!isPlainObject(extensions) || !Object.hasOwn(extensions, CAPABILITY_PROVIDER_EXTENSION)) return undefined;
  return { version: isPlainObject(extensions[CAPABILITY_PROVIDER_EXTENSION]) ? extensions[CAPABILITY_PROVIDER_EXTENSION].version : undefined };
}

/**
 * Checks one cp_list item (spec section 2.1). Returns the tool-shaped entry the catalogue ingests,
 * or the reason the item is dropped. The item's id becomes the entry's name.
 * @param {unknown} raw
 * @returns {{ entry: any, reason: null } | { entry: null, reason: string }}
 */
export function providerEntry(raw) {
  if (!isPlainObject(raw)) return { entry: null, reason: 'item is not an object' };
  const item = raw;
  if (typeof item.id !== 'string' || !PROVIDER_ID_RE.test(item.id)) return { entry: null, reason: 'item id is missing or invalid' };
  if (typeof item.title !== 'string' || Array.from(item.title).length > PROVIDER_TITLE_MAX_CHARS) {
    return { entry: null, reason: 'item title is missing or longer than 200 characters' };
  }
  if (typeof item.description !== 'string') return { entry: null, reason: 'item description is missing' };
  if (!isPlainObject(item.inputSchema) || item.inputSchema.type !== 'object') {
    return { entry: null, reason: 'item inputSchema is not a JSON Schema object' };
  }
  if (item.outputSchema !== undefined && !isPlainObject(item.outputSchema)) return { entry: null, reason: 'item outputSchema is not an object' };
  if (item.annotations !== undefined && !isPlainObject(item.annotations)) return { entry: null, reason: 'item annotations is not an object' };
  if (item.requiresAccount !== undefined && (
    typeof item.requiresAccount !== 'string' || item.requiresAccount === '' || item.requiresAccount.length > PROVIDER_ACCOUNT_MAX_CHARS
  )) {
    return { entry: null, reason: 'item requiresAccount is not a provider id' };
  }
  return {
    reason: null,
    entry: {
      name: item.id,
      title: item.title,
      description: item.description,
      inputSchema: item.inputSchema,
      outputSchema: item.outputSchema,
      annotations: item.annotations,
      source: 'provider',
      requiresAccount: item.requiresAccount,
    },
  };
}

/**
 * Reads one cp_list page. A malformed page (a tool error, no page object, wrong version, no items
 * array, a non-string cursor) throws, which makes the whole discovery fail.
 * @param {any} result
 * @returns {{ items: unknown[], nextCursor: string | undefined }}
 */
export function parseProviderPage(result) {
  const page = result?.structuredContent;
  if (result?.isError === true || !isPlainObject(page)) throw new Error('cp_list did not return a page');
  if (page.version !== CAPABILITY_PROVIDER_VERSION || !Array.isArray(page.items)) throw new Error('cp_list page is malformed');
  if (page.nextCursor !== undefined && page.nextCursor !== null && typeof page.nextCursor !== 'string') {
    throw new Error('cp_list nextCursor is not a string');
  }
  return { items: page.items, nextCursor: typeof page.nextCursor === 'string' && page.nextCursor !== '' ? page.nextCursor : undefined };
}

/**
 * Downstream client manager: one shared MCP client per enabled server, tool discovery with
 * pagination and timeouts, a persisted protocol verdict per server, periodic refresh, and
 * per-server health with exponential back-off.
 *
 * Failures are recorded in state and never thrown out of the refresh loop. `discover()` resolves
 * with a status snapshot even when the server is down. It rejects only for an unknown server id.
 *
 * @param {{
 *   config: Readonly<import('../config.js').GatewayConfig>,
 *   env?: NodeJS.ProcessEnv,
 *   logger?: { debug: Function, info: Function, warn: Function, error: Function },
 *   fetch?: typeof fetch,
 *   now?: () => number,
 *   onToolsChanged?: (serverId: string, tools: readonly object[]) => void,
 *   backoffBaseMs?: number,
 *   backoffCapMs?: number,
 *   listChangedDebounceMs?: number,
 * }} deps
 */
export function createDownstreamManager({
  config,
  env = process.env,
  logger = pino({ level: 'silent' }),
  fetch: fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  onToolsChanged = () => {},
  backoffBaseMs = DEFAULT_BACKOFF_BASE_MS,
  backoffCapMs = BACKOFF_CAP_MS,
  listChangedDebounceMs = DEFAULT_LIST_CHANGED_DEBOUNCE_MS,
}) {
  const refreshIntervalMs = parseRefreshInterval(env.GATEWAY_REFRESH_INTERVAL_MS);
  const staticServerIds = new Set(config.servers.map((server) => server.id));
  const states = new Map();
  let started = false;
  let stopped = false;

  /** @param {import('../config.js').ServerConfig} server */
  function createServerState(server) {
    return {
      server,
      auth: createAuthProvider(server.auth, { env, fetch: fetchImpl, now, timeoutMs: server.limits.timeoutMs }),
      client: null,
      /** Persisted era verdict, reused as `connect({ prior })` so reconnects skip the probe. */
      verdict: null,
      protocolVersion: null,
      discover: null,
      tools: [],
      /** Validated capability-provider items (provider servers only), in cp_list order. */
      providerItems: [],
      /** Why the server is `degraded` without a failed discovery, e.g. `provider_contract_missing`. */
      healthReasons: [],
      fingerprint: '',
      health: 'down',
      available: false,
      failures: 0,
      lastError: server.enabled ? null : 'server is disabled',
      lastAttemptAt: null,
      lastSuccessAt: null,
      nextAttemptAt: null,
      inflight: null,
      timer: null,
    };
  }

  for (const server of config.servers) {
    states.set(server.id, createServerState(server));
  }

  function mustState(serverId) {
    const state = states.get(serverId);
    if (!state) throw new Error(`unknown downstream server "${serverId}"`);
    return state;
  }

  function setHealth(state, health) {
    if (state.health === health) return;
    const previous = state.health;
    state.health = health;
    logger.warn({ serverId: state.server.id, from: previous, to: health, failures: state.failures }, 'downstream health changed');
  }

  /** Fetches headers from the server's credential provider on every request, so token rotation works. */
  function authedFetch(state) {
    return async (input, init = {}) => {
      const headers = new Headers(init.headers);
      for (const [name, value] of Object.entries(await state.auth.headers())) headers.set(name, value);
      const res = await fetchImpl(input, { ...init, headers });
      if (res.status === 401) state.auth.invalidate();
      return res;
    };
  }

  async function closeClient(state) {
    const client = state.client;
    state.client = null;
    if (!client) return;
    try {
      await client.close();
    } catch {
      // The connection is already gone; nothing else to clean up.
    }
  }

  async function connectState(state) {
    const { server } = state;
    const client = new Client({ name: 'toolhub-gateway', version: PKG.version }, {
      versionNegotiation: { mode: 'auto', probe: { timeoutMs: server.limits.timeoutMs } },
      // Every server's tools/list_changed triggers a re-discovery, debounced. The SDK delivers it over
      // subscriptions/listen (2026) or the standalone stream (2025), and only when the server
      // advertises tools.listChanged. For a provider the re-discovery also refreshes its cp_list items.
      listChanged: {
        tools: {
          autoRefresh: false,
          debounceMs: listChangedDebounceMs,
          onChanged: (error) => {
            if (error || stopped || !state.server.enabled) return;
            logger.info({ serverId: server.id }, 'downstream tools changed; refreshing');
            discoverState(state).catch(() => {});
          },
        },
      },
    });
    client.onclose = () => {
      if (state.client === client) state.client = null;
    };
    const transport = new StreamableHTTPClientTransport(new URL(server.transport.url), { fetch: authedFetch(state) });
    try {
      await client.connect(transport, {
        timeout: server.limits.timeoutMs,
        ...(state.verdict ? { prior: state.verdict } : {}),
      });
    } catch (err) {
      // A failed handshake drops the stored verdict, so the next attempt probes again.
      await client.close().catch(() => {});
      state.verdict = null;
      throw err;
    }
    if (stopped) {
      await client.close().catch(() => {});
      throw new Error('downstream manager is stopped');
    }
    const discover = client.getDiscoverResult();
    state.verdict = discover ? { kind: 'modern', discover } : { kind: 'legacy' };
    state.discover = discover ? structuredClone(discover) : null;
    state.protocolVersion = client.getNegotiatedProtocolVersion() ?? null;
    state.client = client;
  }

  /** Walks every tools/list page with one timeout per request. */
  async function listAllTools(state) {
    const tools = [];
    const seenCursors = new Set();
    let cursor;
    for (let page = 1; ; page += 1) {
      if (page > MAX_TOOL_PAGES) throw new Error(`tools/list exceeded ${MAX_TOOL_PAGES} pages`);
      const params = cursor === undefined ? {} : { cursor };
      const result = await state.client.request({ method: 'tools/list', params }, { timeout: state.server.limits.timeoutMs });
      tools.push(...result.tools);
      if (!result.nextCursor) return tools;
      if (seenCursors.has(result.nextCursor)) throw new Error('tools/list returned a repeated cursor');
      seenCursors.add(result.nextCursor);
      cursor = result.nextCursor;
    }
  }

  /**
   * Lists a provider's capabilities through cp_list (spec section 2.1). Invalid items are dropped
   * with a warning, an item whose id is a plain tool's name loses to the plain tool, and the paging
   * caps stop the walk while keeping what was collected. A malformed page throws.
   * @param {any} state
   * @param {Set<string>} plainNames
   */
  async function listProviderItems(state, plainNames) {
    const { server } = state;
    const items = [];
    const seenIds = new Set();
    const seenCursors = new Set();
    let cursor;
    let received = 0;
    for (let page = 1; ; page += 1) {
      const result = await state.client.callTool(
        { name: 'cp_list', arguments: cursor === undefined ? {} : { cursor } },
        { timeout: server.limits.timeoutMs },
      );
      const parsed = parseProviderPage(result);
      let capped = false;
      for (/** @type {any} */ const raw of parsed.items) {
        if (received >= MAX_PROVIDER_ITEMS) {
          capped = true;
          break;
        }
        received += 1;
        const { entry, reason } = providerEntry(raw);
        const rawId = /** @type {any} */ (raw)?.id;
        const itemId = typeof rawId === 'string' ? rawId.slice(0, 64) : null;
        if (!entry) {
          logger.warn({ serverId: server.id, itemId, reason }, 'provider item dropped');
          continue;
        }
        if (seenIds.has(entry.name)) {
          logger.warn({ serverId: server.id, itemId, reason: 'duplicate item id' }, 'provider item dropped');
          continue;
        }
        seenIds.add(entry.name);
        if (plainNames.has(entry.name)) {
          logger.warn({ serverId: server.id, itemId, reason: 'id collides with a plain tool' }, 'provider item dropped');
          continue;
        }
        items.push(entry);
      }
      if (capped) {
        logger.warn({ serverId: server.id, items: items.length, maxItems: MAX_PROVIDER_ITEMS }, 'cp_list item cap reached; keeping the items so far');
        return items;
      }
      if (parsed.nextCursor === undefined) return items;
      if (received >= MAX_PROVIDER_ITEMS || page >= MAX_PROVIDER_PAGES) {
        logger.warn({ serverId: server.id, pages: page, items: items.length }, 'cp_list paging cap reached; keeping the items so far');
        return items;
      }
      if (seenCursors.has(parsed.nextCursor)) throw new Error('cp_list returned a repeated cursor');
      seenCursors.add(parsed.nextCursor);
      cursor = parsed.nextCursor;
    }
  }

  /**
   * One complete discovery of a server: its tools, and for a provider its items. Applies the
   * contract checks of spec section 1. The result's `reasons` are the degraded reasons.
   * @param {any} state
   * @returns {Promise<{ tools: any[], providerItems: any[], reasons: string[] }>}
   */
  async function discoverServer(state) {
    const { server } = state;
    const allTools = await listAllTools(state);
    const declared = declaredContract(state.client);
    if (!server.capabilityProvider) {
      if (declared) {
        logger.warn({ serverId: server.id }, 'server declares the capability-provider contract but capabilityProvider is off; treating it as an ordinary server');
      }
      return { tools: allTools, providerItems: [], reasons: [] };
    }
    // Reserved names are never plain tools on a provider; the contract tools are the gateway's interface.
    const tools = allTools.filter((tool) => !PROVIDER_RESERVED_TOOLS.includes(tool.name));
    const reasons = [];
    if (declared && declared.version !== CAPABILITY_PROVIDER_VERSION) reasons.push('provider_version_unsupported');
    const names = new Set(allTools.map((tool) => tool.name));
    if (!PROVIDER_RESERVED_TOOLS.every((name) => names.has(name))) reasons.push('provider_contract_missing');
    if (reasons.length > 0) return { tools, providerItems: [], reasons };
    const providerItems = await listProviderItems(state, new Set(tools.map((tool) => tool.name)));
    return { tools, providerItems, reasons: [] };
  }

  function onSuccess(state, { tools, providerItems, reasons }) {
    const sorted = [...tools].sort(byName);
    const sortedItems = [...providerItems].sort(byName);
    const fingerprint = createHash('sha256').update(JSON.stringify([...sorted, ...sortedItems].sort(byName))).digest('hex');
    const changed = fingerprint !== state.fingerprint;
    state.tools = deepFreeze(structuredClone(sorted));
    state.providerItems = deepFreeze(structuredClone(sortedItems));
    state.healthReasons = [...reasons];
    state.fingerprint = fingerprint;
    state.failures = 0;
    state.lastError = null;
    state.lastSuccessAt = now();
    state.available = true;
    state.nextAttemptAt = now() + refreshIntervalMs;
    setHealth(state, reasons.length > 0 ? 'degraded' : 'ok');
    if (changed) {
      try {
        // Plain tools and provider entries go to the catalogue together; it tells them apart by `source`.
        onToolsChanged(state.server.id, [...state.tools, ...state.providerItems]);
      } catch (err) {
        logger.error({ serverId: state.server.id, err: describeError(err) }, 'onToolsChanged callback failed');
      }
    }
  }

  async function onFailure(state, err) {
    state.failures += 1;
    state.lastError = describeError(err);
    // The failure is the reason now; the contract verdict of the last good discovery no longer applies.
    state.healthReasons = [];
    // A failed session is closed so the next attempt reconnects from scratch.
    await closeClient(state);
    const delay = Math.min(backoffBaseMs * 2 ** (state.failures - 1), backoffCapMs);
    state.nextAttemptAt = now() + delay;
    state.available = state.lastSuccessAt !== null && state.failures < DOWN_AFTER_FAILURES;
    setHealth(state, state.failures >= DOWN_AFTER_FAILURES ? 'down' : 'degraded');
    logger.warn({ serverId: state.server.id, failures: state.failures, retryInMs: delay, error: state.lastError }, 'downstream discovery failed');
  }

  function scheduleNext(state) {
    if (stopped || !state.server.enabled) return;
    clearTimeout(state.timer);
    const delay = Math.max(0, state.nextAttemptAt - now());
    state.timer = setTimeout(() => {
      state.timer = null;
      discoverState(state).catch(() => {});
    }, delay);
    state.timer.unref?.();
  }

  async function runDiscovery(state) {
    state.lastAttemptAt = now();
    try {
      if (!state.client) await connectState(state);
      onSuccess(state, await discoverServer(state));
    } catch (err) {
      if (!stopped) await onFailure(state, err);
      else await closeClient(state);
    }
    scheduleNext(state);
  }

  /**
   * Gives a call the session it needs. A `degraded` server whose session was dropped gets one lazy
   * reconnect (shared with concurrent callers); a `down` server fails fast.
   */
  async function ensureCallable(serverId) {
    const state = mustState(serverId);
    if (stopped) throw new Error('downstream manager is stopped');
    if (!state.client && state.health !== 'down') {
      await discoverState(state);
    }
    if (!state.available || !state.client) throw new DownstreamUnavailableError(serverId);
    return state;
  }

  /** Concurrent calls for one server share a single discovery run. */
  function discoverState(state) {
    // A per-user list is never read anonymously, not by the refresh loop nor by an admin refresh.
    if (isPerUserList(state.server)) return Promise.resolve();
    if (!state.inflight) {
      state.inflight = runDiscovery(state).finally(() => {
        state.inflight = null;
      });
    }
    return state.inflight;
  }

  function snapshot(state) {
    return {
      id: state.server.id,
      title: state.server.title,
      enabled: state.server.enabled,
      health: state.health,
      available: state.available,
      toolCount: state.tools.length,
      healthReasons: [...state.healthReasons],
      protocolVersion: state.protocolVersion,
      discover: state.discover ? structuredClone(state.discover) : null,
      consecutiveFailures: state.failures,
      lastError: state.lastError,
      lastAttemptAt: state.lastAttemptAt,
      lastSuccessAt: state.lastSuccessAt,
      nextAttemptAt: state.nextAttemptAt,
    };
  }

  return {
    /** Starts the refresh loop. Resolves once the first attempt for each enabled server has finished. */
    async start() {
      if (started) return;
      started = true;
      stopped = false;
      const pending = [];
      for (const state of states.values()) {
        // A per-user list is read with each user's account (listToolsAsUser), never anonymously.
        if (state.server.enabled && !isPerUserList(state.server)) pending.push(discoverState(state));
      }
      await Promise.all(pending);
    },

    /** Stops the refresh loop, waits for in-flight discovery and closes every client. */
    async stop() {
      stopped = true;
      const inflight = [];
      for (const state of states.values()) {
        clearTimeout(state.timer);
        state.timer = null;
        if (state.inflight) inflight.push(state.inflight);
      }
      await Promise.allSettled(inflight);
      await Promise.all([...states.values()].map(closeClient));
      started = false;
    },

    /**
     * Runs a discovery now (on demand, ignoring back-off) and resolves with the server's status.
     * Rejects only for an unknown server id.
     */
    async discover(serverId) {
      const state = mustState(serverId);
      if (state.server.enabled && !stopped) await discoverState(state);
      return snapshot(state);
    },

    /** Status of one server. Rejects for an unknown server id. */
    getStatus(serverId) {
      return snapshot(mustState(serverId));
    },

    /** Status of every configured server, in config order. */
    listStatus() {
      return [...states.values()].map(snapshot);
    },

    /**
     * Last known tools for one server. A down server still returns its last tools, with `available` false.
     * Returns null for an unknown server id.
     */
    getTools(serverId) {
      const state = states.get(serverId);
      if (!state) return null;
      return {
        serverId, health: state.health, available: state.available, tools: state.tools, providerItems: state.providerItems,
      };
    },

    /**
     * Calls a tool on a downstream server. Throws DownstreamUnavailableError when the server is not
     * available, and the SDK's error when the call fails. Errors are not translated here.
     *
     * A `degraded` server whose session was dropped gets one lazy reconnect (the same discovery the
     * refresh loop runs, shared with concurrent callers) before the call is refused. A `down` server
     * fails fast. `onprogress` receives the downstream's progress notifications for this call.
     *
     * @param {string} serverId
     * @param {string} name
     * @param {Record<string, unknown> | undefined} args
     * @param {{ signal?: AbortSignal, onprogress?: (progress: { progress: number, total?: number, message?: string }) => void }} [options]
     */
    async callTool(serverId, name, args, { signal, onprogress } = {}) {
      const state = await ensureCallable(serverId);
      if (typeof name !== 'string' || !state.tools.some((tool) => tool.name === name)) {
        throw new Error(`unknown tool "${String(name).slice(0, 100)}" on server "${serverId}"`);
      }
      return state.client.callTool(
        { name, arguments: args ?? {} },
        { signal, onprogress, timeout: state.server.limits.timeoutMs },
      );
    },

    /**
     * Calls one capability-provider item through the server's `cp_invoke` tool, as
     * `{ id: itemId, arguments }`. Same availability rules as callTool. Throws for an item the last
     * discovery did not list. The contract tools themselves are never callable by name.
     *
     * @param {string} serverId
     * @param {string} itemId
     * @param {Record<string, unknown> | undefined} args
     * @param {{ signal?: AbortSignal, onprogress?: (progress: { progress: number, total?: number, message?: string }) => void }} [options]
     */
    async invokeProvider(serverId, itemId, args, { signal, onprogress } = {}) {
      const state = await ensureCallable(serverId);
      if (typeof itemId !== 'string' || !state.providerItems.some((item) => item.name === itemId)) {
        throw new Error(`unknown provider item "${String(itemId).slice(0, 100)}" on server "${serverId}"`);
      }
      return state.client.callTool(
        { name: 'cp_invoke', arguments: { id: itemId, arguments: args ?? {} } },
        { signal, onprogress, timeout: state.server.limits.timeoutMs },
      );
    },

    /**
     * Calls a tool, or a provider item through `cp_invoke`, with one user's access token (user mode, and
     * `requiresAccount` items). A fresh client is made for the call and closed after it: the credential
     * differs per user, so no shared client carries it. The server's own auth header is not sent.
     *
     * A 401 from the downstream server makes one forced refresh (`refresh`, given the rejected token, returns
     * the new one) and one retry. Errors from `refresh` (for example reauthorization_required) propagate
     * unchanged, so the caller can hand off.
     *
     * @param {string} serverId
     * @param {{
     *   kind: 'tool' | 'provider',
     *   name: string,
     *   args: Record<string, unknown> | undefined,
     *   token: string,
     *   refresh: (rejectedToken: string) => Promise<string>,
     *   signal?: AbortSignal,
     *   onprogress?: (progress: { progress: number, total?: number, message?: string }) => void,
     * }} call
     */
    async callAsUser(serverId, { kind, name, args, token, refresh, signal, onprogress }) {
      const state = mustState(serverId);
      if (stopped || !state.server.enabled) throw new DownstreamUnavailableError(serverId);
      if (kind === 'provider' && (typeof name !== 'string' || !state.providerItems.some((item) => item.name === name))) {
        throw new Error(`unknown provider item "${String(name).slice(0, 100)}" on server "${serverId}"`);
      }
      // A per-user list is not held by the server state; the catalogue has already checked the name for this user.
      if (kind === 'tool' && !isPerUserList(state.server) && (typeof name !== 'string' || !state.tools.some((tool) => tool.name === name))) {
        throw new Error(`unknown tool "${String(name).slice(0, 100)}" on server "${serverId}"`);
      }
      const request = kind === 'provider'
        ? { name: 'cp_invoke', arguments: { id: name, arguments: args ?? {} } }
        : { name, arguments: args ?? {} };
      return withUserClient(state, fetchImpl, token, refresh, (client) => client.callTool(request, { signal, onprogress, timeout: state.server.limits.timeoutMs }));
    },

    /**
     * Reads a per-user server's tool list (every tools/list page) with one user's access token. The
     * list is returned to the caller only; it is never stored on the shared state. Errors propagate
     * (a 401 gets one refresh and one retry, as in callAsUser).
     *
     * @param {string} serverId
     * @param {{ token: string, refresh: (rejectedToken: string) => Promise<string> }} auth
     * @returns {Promise<object[]>}
     */
    async listToolsAsUser(serverId, { token, refresh }) {
      const state = mustState(serverId);
      if (stopped || !state.server.enabled || !isPerUserList(state.server)) throw new DownstreamUnavailableError(serverId);
      return withUserClient(state, fetchImpl, token, refresh, async (client) => {
        const tools = [];
        const seenCursors = new Set();
        let cursor;
        for (let page = 1; ; page += 1) {
          if (page > MAX_TOOL_PAGES) throw new Error(`tools/list exceeded ${MAX_TOOL_PAGES} pages`);
          const params = cursor === undefined ? {} : { cursor };
          const result = await client.request({ method: 'tools/list', params }, { timeout: state.server.limits.timeoutMs });
          tools.push(...result.tools);
          if (!result.nextCursor) return tools;
          if (seenCursors.has(result.nextCursor)) throw new Error('tools/list returned a repeated cursor');
          seenCursors.add(result.nextCursor);
          cursor = result.nextCursor;
        }
      });
    },

    /**
     * Synchronizes dynamically discovered servers without disturbing static `config.servers`.
     * Static servers always take precedence on ID conflict.
     * @param {readonly import('../config.js').ServerConfig[]} discoveredServers
     */
    async syncDiscoveredServers(discoveredServers) {
      const nextById = new Map();
      for (const server of discoveredServers) {
        if (staticServerIds.has(server.id)) continue;
        if (!nextById.has(server.id)) nextById.set(server.id, server);
      }
      for (const [id, state] of [...states.entries()]) {
        if (!staticServerIds.has(id) && !nextById.has(id)) {
          clearTimeout(state.timer);
          state.timer = null;
          states.delete(id);
          await closeClient(state);
        }
      }
      const pending = [];
      for (const [id, server] of nextById) {
        const existing = states.get(id);
        if (!existing) {
          const state = createServerState(server);
          states.set(id, state);
          if (started && !stopped && server.enabled) pending.push(discoverState(state));
        } else if (JSON.stringify(existing.server) !== JSON.stringify(server)) {
          const urlOrAuthChanged = existing.server.transport.url !== server.transport.url
            || JSON.stringify(existing.server.auth) !== JSON.stringify(server.auth);
          existing.server = server;
          existing.auth = createAuthProvider(server.auth, { env, fetch: fetchImpl, now, timeoutMs: server.limits.timeoutMs });
          if (!server.enabled) {
            clearTimeout(existing.timer);
            existing.timer = null;
            existing.available = false;
            existing.lastError = 'server is disabled';
            await closeClient(existing);
          } else if (urlOrAuthChanged) {
            existing.verdict = null;
            await closeClient(existing);
            if (started && !stopped) pending.push(discoverState(existing));
          }
        }
      }
      await Promise.all(pending);
    },
  };
}

/**
 * A fetch that sets the bearer token on every request and notes a 401 answer, so the caller can refresh.
 * @param {() => string} getToken
 * @param {{ unauthorized: boolean }} seen
 * @param {typeof fetch} fetchImpl
 */
/** @param {{ toolList?: string }} server */
export function isPerUserList(server) {
  return server.toolList === 'user';
}

/**
 * Runs one operation on a fresh client that carries one user's bearer token. A 401 makes one forced refresh
 * (`refresh`, given the rejected token) and one retry. The client is closed after the operation. The server's
 * own auth header is never sent.
 * @template T
 * @param {any} state
 * @param {typeof fetch} fetchImpl
 * @param {string} token
 * @param {(rejectedToken: string) => Promise<string>} refresh
 * @param {(client: any) => Promise<T>} operation
 * @returns {Promise<T>}
 */
async function withUserClient(state, fetchImpl, token, refresh, operation) {
  const timeoutMs = state.server.limits.timeoutMs;
  let bearer = token;
  for (let attempt = 1; ; attempt += 1) {
    const seen = { unauthorized: false };
    const client = new Client({ name: 'toolhub-gateway', version: PKG.version }, {
      versionNegotiation: { mode: 'auto', probe: { timeoutMs } },
    });
    const transport = new StreamableHTTPClientTransport(new URL(state.server.transport.url), {
      fetch: bearerFetch(() => bearer, seen, fetchImpl),
    });
    try {
      await client.connect(transport, {
        timeout: timeoutMs,
        ...(state.verdict ? { prior: state.verdict } : {}),
      });
      return await operation(client);
    } catch (err) {
      if (seen.unauthorized && attempt === 1) {
        bearer = await refresh(bearer);
        continue;
      }
      throw err;
    } finally {
      await client.close().catch(() => {});
    }
  }
}

function bearerFetch(getToken, seen, fetchImpl) {
  return async (input, init = {}) => {
    const headers = new Headers(init.headers);
    headers.set('authorization', `Bearer ${getToken()}`);
    const res = await fetchImpl(input, { ...init, headers });
    if (res.status === 401) seen.unauthorized = true;
    return res;
  };
}
