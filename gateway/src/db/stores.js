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
          event.durationMs === null || event.durationMs === undefined ? null : Math.round(event.durationMs),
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

/**
 * Connected accounts. Every function takes the executor first: the pool, or a client inside
 * withTransaction. Token blobs are opaque here; encryption lives in src/accounts/.
 * @typedef {{ id: string, user_sub: string, provider_id: string, account_label: string, provider_subject: string,
 *   is_default: boolean, state: string, token_ciphertext: Buffer, token_kid: string, token_expires_at: Date | null,
 *   scopes: string[], created_at: Date }} AccountRow
 */
export function createAccountStore() {
  const COLUMNS = 'id, user_sub, provider_id, account_label, provider_subject, is_default, state, token_ciphertext, token_kid, token_expires_at, scopes, created_at';
  return {
    /** @param {any} q @param {string} id @param {string} sub @param {{ lock?: boolean }} [options] @returns {Promise<AccountRow | null>} */
    async findOwned(q, id, sub, { lock = false } = {}) {
      const { rows } = await q.query(
        `SELECT ${COLUMNS} FROM connected_accounts WHERE id = $1 AND user_sub = $2${lock ? ' FOR UPDATE' : ''}`,
        [id, sub],
      );
      return rows[0] ?? null;
    },
    /** @param {any} q @param {string} sub */
    async listForUser(q, sub) {
      const { rows } = await q.query(
        `SELECT id, provider_id, account_label, state, is_default, is_agent, created_at
           FROM connected_accounts WHERE user_sub = $1 ORDER BY provider_id, created_at, id`,
        [sub],
      );
      return rows;
    },
    /**
     * Creates the account for (sub, provider, subject), or refreshes its label and scopes and makes it
     * active again. The first account of a provider becomes the default. Tokens are written separately,
     * once the id is known (the encryption AAD contains it).
     * @param {any} q
     * @param {{ userSub: string, providerId: string, subject: string, label: string, scopes: string[], isAgent?: boolean }} account
     * @returns {Promise<{ id: string, isDefault: boolean, inserted: boolean }>}
     */
    async upsert(q, { userSub, providerId, subject, label, scopes, isAgent = false }) {
      const { rows } = await q.query(
        `INSERT INTO connected_accounts
           (user_sub, provider_id, provider_subject, account_label, scopes, is_default, token_ciphertext, token_kid, state, updated_at, is_agent)
         VALUES ($1, $2, $3, $4, $5,
                 NOT EXISTS (SELECT 1 FROM connected_accounts WHERE user_sub = $1 AND provider_id = $2),
                 $6, '', 'active', now(), $7)
         ON CONFLICT (user_sub, provider_id, provider_subject) DO UPDATE SET
           account_label = EXCLUDED.account_label, scopes = EXCLUDED.scopes, state = 'active', updated_at = now(),
           is_agent = EXCLUDED.is_agent
         RETURNING id, is_default, (xmax = 0) AS inserted`,
        [userSub, providerId, subject, label, scopes, Buffer.alloc(0), isAgent],
      );
      return { id: rows[0].id, isDefault: rows[0].is_default, inserted: rows[0].inserted };
    },
    /** @param {any} q @param {string} id @param {{ ciphertext: Buffer, kid: string, expiresAt: Date | null, scopes?: string[] }} tokens */
    async setTokens(q, id, { ciphertext, kid, expiresAt, scopes }) {
      await q.query(
        `UPDATE connected_accounts SET token_ciphertext = $2, token_kid = $3, token_expires_at = $4,
                scopes = COALESCE($5, scopes), updated_at = now()
          WHERE id = $1`,
        [id, ciphertext, kid, expiresAt, scopes ?? null],
      );
    },
    /** @param {any} q @param {string} id @param {string} state */
    async setState(q, id, state) {
      await q.query('UPDATE connected_accounts SET state = $2, updated_at = now() WHERE id = $1', [id, state]);
    },
    /** @param {any} q @param {string} sub @param {string} providerId */
    async clearDefault(q, sub, providerId) {
      await q.query('UPDATE connected_accounts SET is_default = false, updated_at = now() WHERE user_sub = $1 AND provider_id = $2 AND is_default', [sub, providerId]);
    },
    /** @param {any} q @param {string} id */
    async setDefault(q, id) {
      await q.query('UPDATE connected_accounts SET is_default = true, updated_at = now() WHERE id = $1', [id]);
    },
    /** Promotes the oldest remaining account of a provider when none is the default. */
    async promoteOldest(q, sub, providerId) {
      await q.query(
        `UPDATE connected_accounts SET is_default = true, updated_at = now()
          WHERE id = (SELECT id FROM connected_accounts WHERE user_sub = $1 AND provider_id = $2
                       ORDER BY created_at, id LIMIT 1)
            AND NOT EXISTS (SELECT 1 FROM connected_accounts WHERE user_sub = $1 AND provider_id = $2 AND is_default)`,
        [sub, providerId],
      );
    },
    /** @param {any} q @param {string} id */
    async remove(q, id) {
      await q.query('DELETE FROM connected_accounts WHERE id = $1', [id]);
    },
    /** Active accounts of a subject become suspended. Returns the affected rows. */
    async suspendSubject(q, sub) {
      const { rows } = await q.query(
        `UPDATE connected_accounts SET state = 'suspended', updated_at = now()
          WHERE user_sub = $1 AND state = 'active' RETURNING id, provider_id`,
        [sub],
      );
      return rows;
    },
    /** Suspended accounts of a subject become active again. Returns the affected rows. */
    async reactivateSubject(q, sub) {
      const { rows } = await q.query(
        `UPDATE connected_accounts SET state = 'active', updated_at = now()
          WHERE user_sub = $1 AND state = 'suspended' RETURNING id, provider_id`,
        [sub],
      );
      return rows;
    },
    /** Rows whose tokens are not under the active key, for rekeying. Lock them inside a transaction. */
    async staleBatch(q, activeKid, limit) {
      const { rows } = await q.query(
        `SELECT id, user_sub, provider_id, token_ciphertext FROM connected_accounts
          WHERE token_kid <> $1 ORDER BY id LIMIT $2 FOR UPDATE`,
        [activeKid, limit],
      );
      return rows;
    },
    /** @param {any} q @param {string} id @param {Buffer} ciphertext @param {string} kid */
    async replaceCiphertext(q, id, ciphertext, kid) {
      await q.query('UPDATE connected_accounts SET token_ciphertext = $2, token_kid = $3, updated_at = now() WHERE id = $1', [id, ciphertext, kid]);
    },
  };
}

/** Pending connections (oauth_states). */
export function createOAuthStateStore() {
  return {
    /**
     * @param {any} q
     * @param {{ state: string, userSub: string, sessionId: string, providerId: string, codeVerifier: Buffer | null, nonce: string | null, expiresAt: Date, pendingId?: string | null }} row
     */
    async insert(q, { state, userSub, sessionId, providerId, codeVerifier, nonce, expiresAt, pendingId = null }) {
      await q.query(
        `INSERT INTO oauth_states (state, user_sub, browser_session_id, provider_id, code_verifier, nonce, expires_at, pending_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [state, userSub, sessionId, providerId, codeVerifier, nonce, expiresAt, pendingId],
      );
    },
    /**
     * Marks a pending connection used, but only for the user, browser session and provider it was made
     * for, and only once and before it expires. Returns the row, or null when any check fails. A failed
     * check changes nothing.
     * @param {any} q
     * @param {{ state: string, userSub: string, sessionId: string, providerId: string }} key
     * @returns {Promise<{ nonce: string | null, code_verifier: Buffer | null, pending_id: string | null } | null>}
     */
    async consume(q, { state, userSub, sessionId, providerId }) {
      // The verifier is cleared as the row is used: a spent state keeps nothing secret.
      const { rows } = await q.query(
        `WITH target AS (
           SELECT state, nonce, code_verifier, pending_id FROM oauth_states
            WHERE state = $1 AND user_sub = $2 AND browser_session_id = $3 AND provider_id = $4
              AND used_at IS NULL AND expires_at > now()
            FOR UPDATE)
         UPDATE oauth_states o SET used_at = now(), code_verifier = NULL
           FROM target t WHERE o.state = t.state
         RETURNING t.nonce, t.code_verifier, t.pending_id`,
        [state, userSub, sessionId, providerId],
      );
      return rows[0] ?? null;
    },
    /** Pending connections that still hold a code verifier, for rekeying. */
    async pendingVerifiers(q) {
      const { rows } = await q.query(
        `SELECT state, user_sub, provider_id, code_verifier FROM oauth_states
          WHERE code_verifier IS NOT NULL AND used_at IS NULL AND expires_at > now() FOR UPDATE`,
      );
      return rows;
    },
    /** @param {any} q @param {string} state @param {Buffer} codeVerifier */
    async replaceVerifier(q, state, codeVerifier) {
      await q.query('UPDATE oauth_states SET code_verifier = $2 WHERE state = $1', [state, codeVerifier]);
    },
  };
}

/**
 * Pending connections: the single-use connect links that the hand-off issues to AI clients (migration 003).
 * Rows hold the user, the provider, the time, and the account the link produced. Nothing secret.
 * @typedef {{ id: string, user_sub: string, provider_id: string, account_id: string | null,
 *   used_at: Date | null, expires_at: Date, expired: boolean }} PendingRow
 */
export function createPendingStore() {
  return {
    /**
     * @param {any} q
     * @param {{ id: string, userSub: string, providerId: string, expiresAt: Date }} row
     */
    async insert(q, { id, userSub, providerId, expiresAt }) {
      await q.query(
        'INSERT INTO pending_connections (id, user_sub, provider_id, expires_at) VALUES ($1, $2, $3, $4)',
        [id, userSub, providerId, expiresAt],
      );
    },
    /**
     * The row, with `expired` computed by the database clock. Null when unknown.
     * @param {any} q @param {string} id @returns {Promise<PendingRow | null>}
     */
    async find(q, id) {
      const { rows } = await q.query(
        `SELECT id, user_sub, provider_id, account_id, used_at, expires_at, expires_at <= now() AS expired
           FROM pending_connections WHERE id = $1`,
        [id],
      );
      return rows[0] ?? null;
    },
    /**
     * Marks the link used, but only for the user and provider it was issued to, and only once and before
     * it expires. Returns true when the claim was made; false changes nothing.
     * @param {any} q @param {{ id: string, userSub: string, providerId: string }} key
     */
    async claim(q, { id, userSub, providerId }) {
      const { rowCount } = await q.query(
        `UPDATE pending_connections SET used_at = now()
          WHERE id = $1 AND user_sub = $2 AND provider_id = $3 AND used_at IS NULL AND expires_at > now()`,
        [id, userSub, providerId],
      );
      return rowCount === 1;
    },
    /** @param {any} q @param {string} id @param {string} accountId */
    async attachAccount(q, id, accountId) {
      await q.query('UPDATE pending_connections SET account_id = $2 WHERE id = $1', [id, accountId]);
    },
  };
}
