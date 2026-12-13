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
/** Consecutive failures before a server is reported `down` (before that it is `degraded`). */
export const DOWN_AFTER_FAILURES = 3;
/** Upper bound on tools/list pages for one server, a guard against cursors that never end. */
export const MAX_TOOL_PAGES = 100;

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
}) {
  const refreshIntervalMs = parseRefreshInterval(env.GATEWAY_REFRESH_INTERVAL_MS);
  const states = new Map();
  let started = false;
  let stopped = false;

  for (const server of config.servers) {
    states.set(server.id, {
      server,
      auth: createAuthProvider(server.auth, { env, fetch: fetchImpl, now, timeoutMs: server.limits.timeoutMs }),
      client: null,
      /** Persisted era verdict, reused as `connect({ prior })` so reconnects skip the probe. */
      verdict: null,
      protocolVersion: null,
      discover: null,
      tools: [],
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
    });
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

  function onSuccess(state, tools) {
    const sorted = [...tools].sort(byName);
    const fingerprint = createHash('sha256').update(JSON.stringify(sorted)).digest('hex');
    const changed = fingerprint !== state.fingerprint;
    state.tools = deepFreeze(structuredClone(sorted));
    state.fingerprint = fingerprint;
    state.failures = 0;
    state.lastError = null;
    state.lastSuccessAt = now();
    state.available = true;
    state.nextAttemptAt = now() + refreshIntervalMs;
    setHealth(state, 'ok');
    if (changed) {
      try {
        onToolsChanged(state.server.id, state.tools);
      } catch (err) {
        logger.error({ serverId: state.server.id, err: describeError(err) }, 'onToolsChanged callback failed');
      }
    }
  }

  async function onFailure(state, err) {
    state.failures += 1;
    state.lastError = describeError(err);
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
      const tools = await listAllTools(state);
      onSuccess(state, tools);
    } catch (err) {
      if (!stopped) await onFailure(state, err);
      else await closeClient(state);
    }
    scheduleNext(state);
  }

  /** Concurrent calls for one server share a single discovery run. */
  function discoverState(state) {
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
        if (state.server.enabled) pending.push(discoverState(state));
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
      return { serverId, health: state.health, available: state.available, tools: state.tools };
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
      const state = mustState(serverId);
      if (stopped) throw new Error('downstream manager is stopped');
      if (!state.client && state.health !== 'down') {
        await discoverState(state);
      }
      if (!state.available || !state.client) throw new DownstreamUnavailableError(serverId);
      if (typeof name !== 'string' || !state.tools.some((tool) => tool.name === name)) {
        throw new Error(`unknown tool "${String(name).slice(0, 100)}" on server "${serverId}"`);
      }
      return state.client.callTool(
        { name, arguments: args ?? {} },
        { signal, onprogress, timeout: state.server.limits.timeoutMs },
      );
    },
  };
}
