// Capability catalogue: sanitised tool records, pins and per-user visibility.
// See docs/mcp-gateway-plan.md section 3. Pins are kept in memory and written through to a pin store
// (memory, or the database when DATABASE_URL is set). Call load() before serving so pins survive restarts.
import pino from 'pino';
import { isVisibleTo } from './filter.js';
import { rankCapabilities } from './search.js';
import { sanitizeTool, summaryOf } from './sanitize.js';
import { createMemoryPinStore } from '../db/stores.js';

export { isVisibleTo, globMatches } from './filter.js';
export { rankCapabilities } from './search.js';
export { sanitizeTool, summaryOf } from './sanitize.js';

/** @typedef {import('../auth/index.js').GatewayUser} GatewayUser */
/** @typedef {'ready' | 'unavailable'} Readiness */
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

  /**
   * A record in the public shape. A `requiresAccount` item is `unavailable` until connected accounts
   * exist (phase 9), whatever the server's state.
   * @param {any} record @returns {PublicCapability}
   */
  function toPublic(record) {
    return {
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
      readiness: record.requiresAccount !== undefined ? 'unavailable' : readinessOf(record.serverId),
      ...(record.requiresAccount !== undefined ? { requiresAccount: record.requiresAccount } : {}),
    };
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
   * Capabilities visible to a user, ordered by id.
   * @param {GatewayUser | null} user
   * @returns {PublicCapability[]}
   */
  function visibleCapabilities(user) {
    return [...records.values()]
      .filter((record) => isVisible(record, user))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map(toPublic);
  }

  /**
   * Whether a user may use a capability (it is visible to them). Phase 5 checks this on every invoke.
   * @param {GatewayUser | null} user
   * @param {string} capabilityId
   */
  function canUse(user, capabilityId) {
    const record = records.get(capabilityId);
    return Boolean(record && isVisible(record, user));
  }

  /**
   * One visible capability in full, or null. Hidden and unknown ids both give null, so callers
   * cannot tell them apart.
   * @param {GatewayUser | null} user
   * @param {string} capabilityId
   * @returns {PublicCapability | null}
   */
  function describe(user, capabilityId) {
    const record = records.get(capabilityId);
    return record && isVisible(record, user) ? toPublic(record) : null;
  }

  /**
   * Keyword search over the user's visible capabilities.
   * @param {GatewayUser | null} user
   * @param {{ query: string, server?: string, limit?: number }} options
   * @returns {{ id: string, title: string, summary: string, server: string, readiness: Readiness }[]}
   */
  function search(user, { query, server, limit }) {
    return rankCapabilities(visibleCapabilities(user), { query, server, limit }).map((c) => ({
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
    canUse,
    describe,
    search,
    pendingApprovals,
    approve,
  };
}

/** @typedef {ReturnType<typeof createCatalogue>} Catalogue */
