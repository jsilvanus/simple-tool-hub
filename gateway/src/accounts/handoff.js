// The hand-off (docs/mcp-gateway-plan.md section 8): when an invoke needs a connected account that does not
// exist, the gateway issues a single-use connect link for the signed-in user and provider. The link is opened
// in a browser, where the user signs in and connects; the retry of the call then finds the account.
// Pending records live in `pending_connections` (migration 003). They hold no token and no URL.
import crypto from 'node:crypto';
import { PENDING_TTL_MS } from './service.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * @typedef {{ pendingId: string, url: string, expiresAt: Date, providerId: string, reconnect: boolean }} HandoffLink
 * @typedef {{ status: 'open', expiresAt: Date } | { status: 'not_found' } | { status: 'other_user' } | { status: 'gone' } | { status: 'claimed' }} LinkState
 */

/**
 * @param {{
 *   db: import('../db/index.js').Database,
 *   connections: ReturnType<typeof import('./service.js').createConnectedAccounts>,
 *   publicBase: string,
 *   now?: () => number,
 * }} deps
 */
export function createHandoff({ db, connections, publicBase, now = () => Date.now() }) {
  const { pool } = db;
  const base = publicBase.replace(/\/+$/, '');

  /** @param {string} providerId @param {string} pendingId */
  const linkFor = (providerId, pendingId) => `${base}/account/connect/${providerId}?pending=${pendingId}`;

  return {
    linkFor,

    /**
     * Issues a connect link for the user and the provider. `reuse` is the pending id carried by a retried
     * request's requestState: when that record is still unused, unexpired and belongs to this user and
     * provider, the same link is issued again (the client is asked again, not sent a new link).
     * @param {{ sub: string, providerId: string, reconnect: boolean, reuse?: string | null }} input
     * @returns {Promise<HandoffLink>}
     */
    async start({ sub, providerId, reconnect, reuse = null }) {
      if (reuse && UUID_RE.test(reuse)) {
        const row = await db.pending.find(pool, reuse);
        if (row && row.user_sub === sub && row.provider_id === providerId && row.used_at === null && !row.expired
          && row.account_id === null) {
          return { pendingId: reuse, url: linkFor(providerId, reuse), expiresAt: row.expires_at, providerId, reconnect };
        }
      }
      const pendingId = crypto.randomUUID();
      const expiresAt = new Date(now() + PENDING_TTL_MS);
      await db.pending.insert(pool, { id: pendingId, userSub: sub, providerId, expiresAt });
      await connections.recordHandoff('handoff_started', { sub, providerId, pendingId });
      return { pendingId, url: linkFor(providerId, pendingId), expiresAt, providerId, reconnect };
    },

    /**
     * What the connect page may show for a link: open, or why not. Owner and provider must match.
     * @param {string} pendingId
     * @param {{ sub: string, providerId: string }} who
     * @returns {Promise<LinkState>}
     */
    async inspect(pendingId, { sub, providerId }) {
      if (!UUID_RE.test(pendingId)) return { status: 'not_found' };
      const row = await db.pending.find(pool, pendingId);
      if (!row || row.provider_id !== providerId) return { status: 'not_found' };
      if (row.user_sub !== sub) return { status: 'other_user' };
      if (row.used_at !== null || row.expired) return { status: 'gone' };
      return { status: 'open', expiresAt: row.expires_at };
    },

    /**
     * Single use: marks the link used when the confirm step is posted. Changes nothing unless the link is
     * open for this user and provider.
     * @param {string} pendingId
     * @param {{ sub: string, providerId: string }} who
     * @returns {Promise<LinkState>}
     */
    async claim(pendingId, { sub, providerId }) {
      if (!UUID_RE.test(pendingId)) return { status: 'not_found' };
      if (await db.pending.claim(pool, { id: pendingId, userSub: sub, providerId })) return { status: 'claimed' };
      const state = await this.inspect(pendingId, { sub, providerId });
      return state.status === 'open' ? { status: 'gone' } : state;
    },

    /**
     * The account a pending connection produced, when the record belongs to this user and provider.
     * @param {string} pendingId @param {string} sub @param {string} providerId
     * @returns {Promise<string | null>}
     */
    async producedAccount(pendingId, sub, providerId) {
      if (!UUID_RE.test(pendingId)) return null;
      const row = await db.pending.find(pool, pendingId);
      if (!row || row.user_sub !== sub || row.provider_id !== providerId) return null;
      return row.account_id ?? null;
    },
  };
}

/** @typedef {ReturnType<typeof createHandoff>} Handoff */
