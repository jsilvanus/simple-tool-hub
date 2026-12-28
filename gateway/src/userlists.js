// Per-user tool lists (toolList 'user'). A closed service's tool list is read with the signed-in user's own
// connected account, and the result is shown to that user only (see catalogue setUserTools). Nothing is read
// anonymously and nothing is shared between users.
//
// Lists are cached per (user, server) for `ttlMs` and tied to the account they were read with: a changed or
// vanished account, a failed read, a disconnect or a suspension drops the entry, and the next request reads again.

import { aiVisibleAccounts } from './accounts/readiness.js';

export const USER_LIST_TTL_MS = 5 * 60_000;
/** After a failed read, the same user and server are not read again for this long. */
export const FAILURE_BACKOFF_MS = 60_000;

/**
 * @typedef {{ id: string, title: string }} NeedsConnection
 */

/**
 * @param {{
 *   config: Readonly<import('./config.js').GatewayConfig>,
 *   catalogue: ReturnType<typeof import('./catalogue/index.js').createCatalogue>,
 *   manager: ReturnType<typeof import('./downstream/manager.js').createDownstreamManager>,
 *   connections: ReturnType<typeof import('./accounts/service.js').createConnectedAccounts>,
 *   logger?: { info: Function, warn: Function },
 *   now?: () => number,
 *   ttlMs?: number,
 * }} deps
 */
export function createUserToolLists({
  config,
  catalogue,
  manager,
  connections,
  logger = { info() {}, warn() {} },
  now = () => Date.now(),
  ttlMs = USER_LIST_TTL_MS,
}) {
  const perUser = config.servers.filter((server) => server.toolList === 'user' && server.enabled);
  /** @type {Map<string, Map<string, { accountId: string, fetchedAt: number }>>} */
  const cache = new Map();
  /** @type {Map<string, Map<string, Promise<void>>>} */
  const inflight = new Map();
  /** @type {Map<string, NeedsConnection[]>} */
  const needing = new Map();

  /** @param {{ providerId: string, state: string, isDefault: boolean, id: string }[]} rows @param {string} provider */
  function usableAccount(rows, provider) {
    const usable = aiVisibleAccounts(rows).filter((row) => row.providerId === provider && row.state === 'active');
    if (usable.length === 0) return null;
    return usable.find((row) => row.isDefault) ?? (usable.length === 1 ? usable[0] : null);
  }

  /** Bumped per user on drop, so a read that started before the drop cannot write its result back. @type {Map<string, number>} */
  const generation = new Map();
  /** Failed reads, so a server that keeps failing is not retried on every request. @type {Map<string, number>} */
  const failedAt = new Map();

  /** Whether the user is in the server's groups (an empty list means every user). */
  function allowedFor(user, server) {
    if (server.groups.length === 0) return true;
    return Boolean(user) && server.groups.some((group) => (user.groups ?? []).includes(group));
  }

  /** Drops one user's cached list for one server. */
  function forget(sub, serverId) {
    cache.get(sub)?.delete(serverId);
    catalogue.dropUserServer(sub, serverId);
  }

  /**
   * Reads one user's list for one server, unless the cached one is still good.
   * @param {string} sub
   * @param {import('./config.js').ServerConfig} server
   * @param {{ id: string }} account
   */
  async function readFor(sub, server, account) {
    const entry = cache.get(sub)?.get(server.id);
    if (entry && entry.accountId === account.id && now() - entry.fetchedAt < ttlMs) return;
    const failure = failedAt.get(`${sub}\0${server.id}`);
    if (failure !== undefined && now() - failure < FAILURE_BACKOFF_MS) return;
    const gen = generation.get(sub) ?? 0;
    try {
      const token = await connections.getAccessToken(account.id, sub);
      const tools = await manager.listToolsAsUser(server.id, {
        token,
        refresh: (rejected) => connections.refreshAfterRejection(account.id, sub, rejected),
      });
      // The user was dropped (disconnect, suspension) while this read was running: discard it.
      if ((generation.get(sub) ?? 0) !== gen) return;
      catalogue.setUserTools(sub, server.id, tools);
      if (!cache.has(sub)) cache.set(sub, new Map());
      cache.get(sub).set(server.id, { accountId: account.id, fetchedAt: now() });
      failedAt.delete(`${sub}\0${server.id}`);
    } catch (err) {
      // A read that finished after the user was dropped must not touch the newer state.
      if ((generation.get(sub) ?? 0) !== gen) return;
      failedAt.set(`${sub}\0${server.id}`, now());
      forget(sub, server.id);
      // Name and code only: the message can carry downstream text.
      logger.warn({ serverId: server.id, userId: sub, error: String(/** @type {any} */ (err)?.code ?? err?.name ?? 'Error') }, 'per-user tool list not read');
    }
  }

  /**
   * Makes the user's per-user lists current before a request uses them. Call it first in every MCP handler
   * that searches, describes or invokes. Without a signed-in user there is nothing to do.
   * @param {{ sub: string } | null} user
   */
  async function ensure(user) {
    if (!user || perUser.length === 0) return;
    const sub = user.sub;
    let rows;
    try {
      rows = await connections.listForUser(sub);
    } catch (err) {
      // A database error must not fail requests that use only shared tools; per-user tools simply are not shown.
      logger.warn({ userId: sub, error: String(/** @type {any} */ (err)?.name ?? 'Error') }, 'connected accounts not read for per-user lists');
      return;
    }
    const missing = [];
    for (const server of perUser) {
      if (!allowedFor(user, server)) {
        forget(sub, server.id);
        continue;
      }
      const account = usableAccount(rows, /** @type {{ provider: string }} */ (server.auth).provider);
      if (!account) {
        forget(sub, server.id);
        missing.push({ id: server.id, title: server.title });
        continue;
      }
      // Drop the cached list when the account it was read with is no longer the one in use.
      const entry = cache.get(sub)?.get(server.id);
      if (entry && entry.accountId !== account.id) forget(sub, server.id);

      let pending = inflight.get(sub)?.get(server.id);
      if (!pending) {
        pending = readFor(sub, server, account).finally(() => inflight.get(sub)?.delete(server.id));
        if (!inflight.has(sub)) inflight.set(sub, new Map());
        inflight.get(sub).set(server.id, pending);
      }
      await pending;
    }
    if (missing.length > 0) needing.set(sub, missing);
    else needing.delete(sub);
  }

  return {
    ensure,
    /**
     * Servers whose list this user cannot see yet because they have no usable connection. Names only, no tools.
     * Valid after ensure(user).
     * @param {{ sub: string } | null} user
     * @returns {NeedsConnection[]}
     */
    needsConnection(user) {
      // Only servers the user may use (by their groups). Without a user there is nothing to show.
      const allowed = perUser.filter((server) => allowedFor(user, server)).map((server) => server.id);
      return [...(needing.get(user?.sub ?? '') ?? [])].filter((entry) => allowed.includes(entry.id));
    },
    /** Drops everything held for one user: their lists, cache and pending state. Call on disconnect or suspension. */
    dropUser(sub) {
      generation.set(sub, (generation.get(sub) ?? 0) + 1);
      for (const key of [...failedAt.keys()]) if (key.startsWith(`${sub}\0`)) failedAt.delete(key);
      cache.delete(sub);
      inflight.delete(sub);
      needing.delete(sub);
      catalogue.dropUser(sub);
    },
    /** Server ids in per-user mode (static servers only). */
    serverIds: () => perUser.map((server) => server.id),
  };
}
