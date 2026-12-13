// Database access for the gateway tables. Every function takes plain values and returns plain objects;
// SQL lives only here. Audit and session rows never carry arguments, results, tokens or cookies.
import crypto from 'node:crypto';

/**
 * @typedef {{ capabilityId: string, serverId: string, approvedHash: string | null, firstSeen: string }} PinRecord
 * @typedef {{ loadAll(): Promise<PinRecord[]>, save(pin: PinRecord): Promise<void> }} PinStore
 */

/**
 * In-memory pin store: nothing survives a restart. Used when DATABASE_URL is not set.
 * @returns {PinStore}
 */
export function createMemoryPinStore() {
  return {
    async loadAll() {
      return [];
    },
    async save() {},
  };
}

/** @param {import('pg').Pool} pool @returns {PinStore} */
export function createPgPinStore(pool) {
  return {
    async loadAll() {
      const { rows } = await pool.query(
        'SELECT capability_id, server_id, approved_hash, first_seen FROM capability_pins',
      );
      return rows.map((r) => ({
        capabilityId: r.capability_id,
        serverId: r.server_id,
        approvedHash: r.approved_hash,
        firstSeen: new Date(r.first_seen).toISOString(),
      }));
    },
    async save(pin) {
      await pool.query(
        `INSERT INTO capability_pins (capability_id, server_id, approved_hash, state, first_seen, updated_at)
         VALUES ($1, $2, $3, $4, $5, now())
         ON CONFLICT (capability_id) DO UPDATE SET
           server_id = EXCLUDED.server_id,
           approved_hash = EXCLUDED.approved_hash,
           state = EXCLUDED.state,
           updated_at = now()`,
        [
          pin.capabilityId,
          pin.serverId,
          pin.approvedHash,
          pin.approvedHash === null ? 'pending' : 'approved',
          pin.firstSeen,
        ],
      );
    },
  };
}

/**
 * @typedef {{ at?: Date, sub: string | null, capability: string | null, server: string | null,
 *   accountId?: string | null, outcome: string, durationMs: number, errorClass?: string }} AuditRecord
 */

/** @param {import('pg').Pool} pool */
export function createPgAuditStore(pool) {
  return {
    /** @param {AuditRecord} event */
    async insert(event) {
      await pool.query(
        `INSERT INTO audit_events (sub, capability, server, account_id, outcome, duration_ms, error_class)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          event.sub ?? null,
          event.capability ?? null,
          event.server ?? null,
          event.accountId ?? null,
          event.outcome,
          Math.round(event.durationMs),
          event.errorClass ?? null,
        ],
      );
    },
  };
}

/** @param {import('pg').Pool} pool */
export function createUserStore(pool) {
  return {
    /**
     * Creates or refreshes the user row at sign-in. Returns the stored state.
     * @param {string} sub @param {string | null} email
     * @returns {Promise<{ state: string }>}
     */
    async upsertSignIn(sub, email) {
      const { rows } = await pool.query(
        `INSERT INTO users (sub, email, created_at, last_seen_at, state)
         VALUES ($1, $2, now(), now(), 'active')
         ON CONFLICT (sub) DO UPDATE SET email = EXCLUDED.email, last_seen_at = now()
         RETURNING state`,
        [sub, email],
      );
      return { state: rows[0].state };
    },
  };
}

/** @param {import('pg').Pool} pool */
export function createSessionStore(pool) {
  return {
    /** @param {{ sid: string, sub: string, expiresAt: Date }} session */
    async create({ sid, sub, expiresAt }) {
      await pool.query('INSERT INTO browser_sessions (sid, sub, expires_at) VALUES ($1, $2, $3)', [sid, sub, expiresAt]);
    },
    /**
     * The live session for a sid, joined to its user. Null when unknown, expired, or the user is not active.
     * @param {string} sid
     * @returns {Promise<{ sub: string, email: string | null, state: string } | null>}
     */
    async find(sid) {
      const { rows } = await pool.query(
        `SELECT s.sub, u.email, u.state
           FROM browser_sessions s JOIN users u ON u.sub = s.sub
          WHERE s.sid = $1 AND s.expires_at > now() AND u.state = 'active'`,
        [sid],
      );
      return rows[0] ?? null;
    },
    /** @param {string} sid */
    async remove(sid) {
      await pool.query('DELETE FROM browser_sessions WHERE sid = $1', [sid]);
    },
    /** Drops every browser session of one subject. Returns the count. */
    async revokeSubject(sub) {
      const result = await pool.query('DELETE FROM browser_sessions WHERE sub = $1', [sub]);
      return result.rowCount ?? 0;
    },
  };
}

/** Logout token replay protection: a jti is recorded once until it can no longer be replayed. */
/** @param {import('pg').Pool} pool */
export function createJtiStore(pool) {
  return {
    /**
     * Records a jti. Returns true when it was new, false when it was already recorded (a replay).
     * @param {string} jti @param {number} expiresAt epoch seconds
     */
    async remember(jti, expiresAt) {
      const result = await pool.query(
        'INSERT INTO logout_jti (jti, expires_at) VALUES ($1, to_timestamp($2)) ON CONFLICT (jti) DO NOTHING',
        [jti, expiresAt],
      );
      return result.rowCount === 1;
    },
  };
}

/** A random session id: 32 bytes, base64url. */
export function newSessionId() {
  return crypto.randomBytes(32).toString('base64url');
}
