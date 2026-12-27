// Capability catalogue: sanitised tool records, pins and per-user visibility.
// See docs/mcp-gateway-plan.md section 3. Pins are kept in memory and written through to a pin store
// (memory, or the database when DATABASE_URL is set). Call load() before serving so pins survive restarts.
import pino from 'pino';
import { isVisibleTo } from './filter.js';
import { rankCapabilities } from './search.js';
import { sanitizeTool, summaryOf } from './sanitize.js';
import { createMemoryPinStore } from '../db/stores.js';
import { accountProviderOf } from '../config.js';
import { accountReadiness } from '../accounts/readiness.js';

export { isVisibleTo, globMatches } from './filter.js';
export { rankCapabilities } from './search.js';
export { sanitizeTool, summaryOf } from './sanitize.js';

/** @typedef {import('../auth/index.js').GatewayUser} GatewayUser */
/** @typedef {'ready' | 'unavailable' | 'connect_account' | 'select_account'} Readiness */
/** @typedef {'approved' | 'changed' | 'pending'} PinStatus */

/**
 * @typedef {object} PublicCapability
 * @property {string} id
 * @property {string} serverId
 * @property {string} toolName
 * @property {string} title
 * @property {string} description
 * @property {object} inputSchema
 * @property {object | undefined} outputSchema
 * @property {object} annotations
 * @property {string} schemaHash
 * @property {string} discoveredAt
 * @property {'tool' | 'provider'} source
 * @property {Readiness} readiness
 * @property {string} [requiresAccount]  A connected-account provider id (provider items only).
 * @property {{ provider: string, accounts: { id: string, label: string }[], reconnect: boolean }} [account]
 *   For a capability that needs an account (a `requiresAccount` item, or a user-mode server): the provider,
 *   the user's usable accounts for it (id and label only), and whether an account needs reconnecting.
 */

/**
 * The user's account rows, as the readiness rules read them (see src/accounts/readiness.js).
 * @typedef {{ id: string, providerId: string, label: string, state: string, isDefault: boolean }} AccountRow
 */

/**
 * Builds the catalogue for a configuration.
 *
 * Pin rules, per capability id:
 * - First sighting pins the current hash. Tools found by a server's first successful discovery are
 *   pinned. Later tools are `pending` when the server has `requireApproval` (the default) and are
 *   pinned otherwise.
 * - A pinned tool whose hash changes is `changed` and hidden. `trustUpdates: true` re-pins it instead.
 * - `approve(id)` re-pins a pending or changed capability to its current hash.
 * - A tool that disappears leaves the records but keeps its pin, so it comes back as approved only
 *   with the same hash.
 *
 * @param {{
 *   config: Readonly<import('../config.js').GatewayConfig>,
 *   logger?: { info: Function, warn: Function, debug?: Function, error?: Function },
 *   isAvailable?: (serverId: string) => boolean,
 *   now?: () => number,
 *   pinStore?: import('../db/stores.js').PinStore,
 * }} deps
 */
export function createCatalogue({
  config,
  logger = pino({ level: 'silent' }),
  isAvailable = () => true,
  now = () => Date.now(),
  pinStore = createMemoryPinStore(),
}) {
  /** @type {Map<string, import('../config.js').ServerConfig>} */
  const servers = new Map(config.servers.map((server) => [server.id, server]));
  /** @type {Map<string, { serverId: string, approvedHash: string | null, firstSeen: string }>} */
  const pins = new Map();
  /** Pending pin writes, applied in order. Errors are logged and the in-memory state stays authoritative. */
  let writes = Promise.resolve();
  /** @type {Map<string, any>} */
  const records = new Map();
  /**
   * Per-user lists (toolList 'user'): sub -> serverId -> Map(capability id -> record). Never merged into
   * `records`, so one user's list is seen by that user only.
   * @type {Map<string, Map<string, Map<string, any>>>}
   */
  const userRecords = new Map();
  /** Servers that have completed at least one successful discovery. */
  const primed = new Set();
  /** Bumped on every change to the records or their approval state. */
  let version = 0;
  /** @type {Set<(version: number) => void>} */
  const listeners = new Set();

  /** Records a change and tells the listeners (the gateway's list_changed fan-out). */
  function changed() {
    version += 1;
    for (const listener of listeners) {
      try {
        listener(version);
      } catch (err) {
        logger.error({ err: String(/** @type {any} */ (err)?.message ?? err) }, 'catalogue listener failed');
      }
    }
  }

  /** Queues a write of one pin to the pin store. */
  function persist(capabilityId) {
    const pin = pins.get(capabilityId);
    if (!pin) return;
    const snapshot = { capabilityId, serverId: pin.serverId, approvedHash: pin.approvedHash, firstSeen: pin.firstSeen };
    writes = writes
      .then(() => pinStore.save(snapshot))
      .catch((err) => logger.error({ capability: capabilityId, err: String(/** @type {any} */ (err)?.message ?? err) }, 'pin write failed'));
  }

  /**
   * Register or update a server configuration (used for dynamically discovered servers).
   * @param {import('../config.js').ServerConfig} server
   */
  function upsertServer(server) {
    servers.set(server.id, server);
    for (const pin of pins.values()) {
      if (pin.serverId === server.id) {
        primed.add(server.id);
        break;
      }
    }
  }

  /**
   * Remove a dynamically discovered server and all its capability records.
   * @param {string} serverId
   */
  function removeServer(serverId) {
    servers.delete(serverId);
    primed.delete(serverId);
    let removed = false;
    for (const [id, record] of records) {
      if (record.serverId === serverId) {
        records.delete(id);
        removed = true;
      }
    }
    if (removed) changed();
  }

  /**
   * Loads pins from the pin store. Servers that already have pins count as primed, so a tool that
   * appears after a restart is pending rather than auto-approved by a "first discovery".
   */
  async function load() {
    const rows = await pinStore.loadAll();
    for (const row of rows) {
      pins.set(row.capabilityId, { serverId: row.serverId, approvedHash: row.approvedHash, firstSeen: row.firstSeen });
      if (servers.has(row.serverId)) primed.add(row.serverId);
    }
    logger.info({ pins: rows.length }, 'capability pins loaded');
  }

  /** @param {string} serverId @returns {Readiness} */
  function readinessOf(serverId) {
    return isAvailable(serverId) ? 'ready' : 'unavailable';
  }

  const providerIds = new Set((config.providers ?? []).map((provider) => provider.id));

  /**
   * A record in the public shape, with its readiness for one user. A capability that needs a connected
   * account (a `requiresAccount` item, or a server in user mode) takes its readiness and account list from
   * the user's accounts; without a signed-in user it is `unavailable`. Other capabilities follow their server.
   * @param {any} record
   * @param {{ user?: GatewayUser | null, accounts?: readonly AccountRow[] }} [who]
   * @returns {PublicCapability}
   */
  function toPublic(record, { user = null, accounts = [] } = {}) {
    const base = {
      id: record.id,
      serverId: record.serverId,
      toolName: record.toolName,
      title: record.title,
      description: record.description,
      inputSchema: record.inputSchema,
      outputSchema: record.outputSchema,
      annotations: record.annotations,
      schemaHash: record.schemaHash,
      discoveredAt: record.discoveredAt,
      source: record.source,
    };
    const provider = accountProviderOf(servers.get(record.serverId), record.requiresAccount);
    if (provider === null) return { ...base, readiness: readinessOf(record.serverId) };
    const readiness = accountReadiness({
      providerId: provider,
      accounts,
      serverUp: isAvailable(record.serverId),
      providerKnown: providerIds.has(provider),
      signedIn: user !== null,
    });
    return {
      ...base,
      readiness: readiness.readiness,
      ...(record.requiresAccount !== undefined ? { requiresAccount: record.requiresAccount } : {}),
      account: { provider, accounts: readiness.accounts, reconnect: readiness.reconnect },
    };
  }

  /** The records one user may see in the shared list and in their own per-user lists. */
  function allRecordsFor(user) {
    return [...records.values(), ...userRecordsFor(user)];
  }

  /** @param {GatewayUser | null} user */
  function userRecordsFor(user) {
    if (!user) return [];
    const byServer = userRecords.get(user.sub);
    if (!byServer) return [];
    const out = [];
    for (const map of byServer.values()) out.push(...map.values());
    return out;
  }

  /** @param {GatewayUser | null} user @param {string} capabilityId */
  function recordFor(user, capabilityId) {
    return records.get(capabilityId) ?? userRecordsFor(user).find((r) => r.id === capabilityId);
  }

  /**
   * Replaces one user's list for one per-user server. The tools are sanitised like any other, but they are not
   * pinned: the list belongs to the user's own connection and is read on demand (see src/userlists.js). Only the
   * sub given here can see them. Logs carry counts and reasons, never tool names.
   * @param {string} sub
   * @param {string} serverId
   * @param {readonly any[]} rawTools
   */
  function setUserTools(sub, serverId, rawTools) {
    const server = servers.get(serverId);
    if (!server || server.toolList !== 'user') {
      logger.warn({ serverId }, 'catalogue ignored a per-user list for a server not in per-user mode');
      return 0;
    }
    const discoveredAt = new Date(now()).toISOString();
    const map = new Map();
    for (const raw of rawTools) {
      const result = sanitizeTool(serverId, raw);
      if (!result.capability) {
        logger.warn({ serverId, reason: result.reason }, 'per-user tool dropped');
        continue;
      }
      if (map.has(result.capability.id)) {
        logger.warn({ serverId, reason: 'duplicate name' }, 'per-user tool dropped');
        continue;
      }
      map.set(result.capability.id, { ...result.capability, discoveredAt, status: 'approved' });
    }
    let byServer = userRecords.get(sub);
    if (!byServer) {
      byServer = new Map();
      userRecords.set(sub, byServer);
    }
    byServer.set(serverId, map);
    return map.size;
  }

  /** Forgets one user's list for one server (the connection went away or needs reconnecting). */
  function dropUserServer(sub, serverId) {
    const byServer = userRecords.get(sub);
    if (!byServer) return;
    byServer.delete(serverId);
    if (byServer.size === 0) userRecords.delete(sub);
  }

  /** Forgets every per-user list of one user (disconnect, suspension, forgotten subject). */
  function dropUser(sub) {
    userRecords.delete(sub);
  }

  /** @param {any} record */
  function isVisible(record, user) {
    return record.status === 'approved' && isVisibleTo(record, servers.get(record.serverId), user);
  }

  /**
   * Replaces one server's capabilities with a fresh discovery result. Meant to be the manager's
   * `onToolsChanged` callback. Invalid tools are dropped with a warning.
   * @param {string} serverId
   * @param {readonly any[]} rawTools
   */
  function ingest(serverId, rawTools) {
    const server = servers.get(serverId);
    if (!server) {
      logger.warn({ serverId }, 'catalogue ignored tools from an unknown server');
      return;
    }
    if (server.toolList === 'user') {
      // A closed list is never shared; it is only held per user (setUserTools).
      logger.warn({ serverId }, 'catalogue ignored a shared list for a per-user server');
      return;
    }
    const firstDiscovery = !primed.has(serverId);
    const discoveredAt = new Date(now()).toISOString();
    const seen = new Set();

    for (const raw of rawTools) {
      const result = sanitizeTool(serverId, raw);
      if (!result.capability) {
        logger.warn({ serverId, reason: result.reason, toolName: typeof raw?.name === 'string' ? raw.name.slice(0, 128) : null }, 'downstream tool dropped');
        continue;
      }
      const capability = result.capability;
      if (seen.has(capability.id)) {
        logger.warn({ serverId, capability: capability.id }, 'downstream tool dropped: duplicate name');
        continue;
      }
      seen.add(capability.id);

      let pin = pins.get(capability.id);
      if (!pin) {
        const pending = !firstDiscovery && server.requireApproval;
        pin = { serverId, approvedHash: pending ? null : capability.schemaHash, firstSeen: discoveredAt };
        pins.set(capability.id, pin);
        persist(capability.id);
      } else if (pin.approvedHash !== null && pin.approvedHash !== capability.schemaHash && server.trustUpdates) {
        pin.approvedHash = capability.schemaHash;
        persist(capability.id);
        logger.info({ capability: capability.id }, 'capability re-pinned (trustUpdates)');
      }

      const status = pin.approvedHash === null
        ? 'pending'
        : pin.approvedHash === capability.schemaHash ? 'approved' : 'changed';
      records.set(capability.id, { ...capability, discoveredAt, status });
    }

    for (const [id, record] of records) {
      if (record.serverId === serverId && !seen.has(id)) records.delete(id);
    }
    primed.add(serverId);

    const held = [...records.values()].filter((r) => r.serverId === serverId && r.status !== 'approved');
    logger.info({ serverId, tools: seen.size, held: held.length }, 'catalogue updated');
    for (const record of held) {
      logger.warn({ capability: record.id, status: record.status }, 'capability hidden until approved');
    }
    changed();
  }

  /**
   * Capabilities visible to a user, ordered by id, with their readiness for that user.
   * @param {GatewayUser | null} user
   * @param {{ accounts?: readonly AccountRow[] }} [context]  The user's account rows (see toPublic).
   * @returns {PublicCapability[]}
   */
  function visibleCapabilities(user, context = {}) {
    return allRecordsFor(user)
      .filter((record) => isVisible(record, user))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((record) => toPublic(record, { user, accounts: context.accounts }));
  }

  /**
   * Whether a user may use a capability (it is visible to them). Phase 5 checks this on every invoke.
   * @param {GatewayUser | null} user
   * @param {string} capabilityId
   */
  function canUse(user, capabilityId) {
    const record = recordFor(user, capabilityId);
    return Boolean(record && isVisible(record, user));
  }

  /**
   * One visible capability in full, or null. Hidden and unknown ids both give null, so callers
   * cannot tell them apart.
   * @param {GatewayUser | null} user
   * @param {string} capabilityId
   * @param {{ accounts?: readonly AccountRow[] }} [context]
   * @returns {PublicCapability | null}
   */
  function describe(user, capabilityId, context = {}) {
    const record = recordFor(user, capabilityId);
    return record && isVisible(record, user) ? toPublic(record, { user, accounts: context.accounts }) : null;
  }

  /**
   * Keyword search over the user's visible capabilities.
   * @param {GatewayUser | null} user
   * @param {{ query: string, server?: string, limit?: number }} options
   * @param {{ accounts?: readonly AccountRow[] }} [context]
   * @returns {{ id: string, title: string, summary: string, server: string, readiness: Readiness }[]}
   */
  function search(user, { query, server, limit }, context = {}) {
    return rankCapabilities(visibleCapabilities(user, context), { query, server, limit }).map((c) => ({
      id: c.id,
      title: c.title,
      summary: summaryOf(c.description),
      server: c.serverId,
      readiness: c.readiness,
    }));
  }

  /**
   * Capabilities waiting for an administrator: `pending` (new) or `changed` (metadata moved).
   * Admin-only; not filtered by user.
   * @param {{ serverId?: string }} [options]
   */
  function pendingApprovals({ serverId } = {}) {
    return [...records.values()]
      .filter((r) => r.status !== 'approved' && (serverId === undefined || r.serverId === serverId))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((r) => ({
        id: r.id,
        serverId: r.serverId,
        toolName: r.toolName,
        status: r.status,
        title: r.title,
        description: r.description,
        schemaHash: r.schemaHash,
        pinnedHash: pins.get(r.id)?.approvedHash ?? null,
      }));
  }

  /**
   * Re-pins a capability to its current hash. Returns null for an unknown id (or one no longer
   * reported by its server), and the new status otherwise.
   * @param {string} capabilityId
   * @returns {{ id: string, status: 'approved' } | null}
   */
  function approve(capabilityId) {
    const record = records.get(capabilityId);
    if (!record) return null;
    const pin = pins.get(capabilityId);
    if (pin) {
      pin.approvedHash = record.schemaHash;
      persist(capabilityId);
    }
    const wasApproved = record.status === 'approved';
    record.status = 'approved';
    logger.info({ capability: capabilityId }, 'capability approved');
    if (!wasApproved) changed();
    return { id: capabilityId, status: 'approved' };
  }

  return {
    ingest,
    load,
    /** Resolves once every pin write queued so far has finished. */
    flush: () => writes,
    /** Counter of catalogue changes since start; a change is any ingest that moved the records. */
    get version() {
      return version;
    },
    /**
     * Calls `listener(version)` after every change. Returns an unsubscribe function.
     * @param {(version: number) => void} listener
     */
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    visibleCapabilities,
    setUserTools,
    dropUserServer,
    dropUser,
    canUse,
    describe,
    search,
    /** Whether the server is reachable now (the same test the readiness of plain capabilities uses). */
    isServerAvailable: (serverId) => isAvailable(serverId),
    pendingApprovals,
    approve,
    upsertServer,
    removeServer,
    /** @param {string} serverId */
    getServer: (serverId) => servers.get(serverId) ?? null,
  };
}

/** @typedef {ReturnType<typeof createCatalogue>} Catalogue */
