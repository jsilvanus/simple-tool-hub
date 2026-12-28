// Connected accounts: the user's accounts at each configured provider, and the token access that phase 9
// will use. Routes call this module; SQL lives in db/stores.js and crypto in crypto.js.
// See docs/mcp-gateway-plan.md section 7.
import { auditAccount } from '../audit.js';
import { withTransaction } from '../db/transaction.js';
import { AccountError } from './errors.js';
import { createProviderClient, randomCodeVerifier, randomNonce, randomState } from './providers.js';

/** A pending connection is usable for 10 minutes. */
export const PENDING_TTL_MS = 10 * 60_000;
/** Refresh an access token this long before it expires. */
export const REFRESH_SKEW_MS = 60_000;
const REVOKE_TIMEOUT_MS = 10_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATE_RE = /^[A-Za-z0-9_-]{16,256}$/;
const LABEL_MAX = 200;

/**
 * @typedef {{ id: string, provider_id: string, account_label: string, state: string, is_default: boolean, is_agent: boolean, created_at: Date }} AccountListRow
 */

/**
 * @param {{
 *   db: import('../db/index.js').Database,
 *   providers: import('../config.js').ProviderConfig[],
 *   cipher: import('./crypto.js').TokenCipher,
 *   env: NodeJS.ProcessEnv,
 *   publicOrigin: string,
 *   basePath: string,
 *   logger: { info: Function, warn: Function, error: Function },
 *   now?: () => number,
 * }} deps
 */
export function createConnectedAccounts({ db, providers, cipher, env, publicOrigin, basePath, logger, now = () => Date.now() }) {
  const { pool } = db;
  const byId = new Map(providers.map((p) => [p.id, p]));
  const oidc = createProviderClient({ providers, env });

  /** @param {string} providerId */
  function definition(providerId) {
    const def = byId.get(providerId);
    if (!def) throw new AccountError('invalid_provider');
    return def;
  }

  /** @param {string} providerId */
  const redirectUriFor = (providerId) => `${publicOrigin}${basePath}/account/callback/${providerId}`;
  /** AAD for a token blob: bound to the owner, the provider and the account row. */
  const aadAccount = (userSub, providerId, accountId) => `${userSub}|${providerId}|${accountId}`;
  /** AAD for a pending connection's code verifier. */
  const aadState = (userSub, providerId, state) => `${userSub}|${providerId}|oauth-state:${state}`;

  /**
   * One audit line and one audit row. Never a label, a subject claim or a token. A failed insert is
   * logged by class and never fails the caller.
   * @param {import('../audit.js').AccountEvent} event
   * @param {{ sub: string, accountId: string, providerId: string, errorClass?: string }} details
   */
  async function record(event, { sub, accountId, providerId, errorClass }) {
    auditAccount(logger, { event, sub, accountId, providerId, errorClass });
    await db.audit.insert({
      sub, capability: null, server: null, accountId, outcome: event, durationMs: null, errorClass,
    }).catch(() => logger.error({ errorClass: 'audit_write' }, 'audit row not stored'));
  }

  /**
   * A hand-off lifecycle event: one audit line and one audit row. Carries the pending connection id, which
   * is the only identifier beyond the account and provider ids. Never a URL.
   * @param {'handoff_started' | 'handoff_completed'} event
   * @param {{ sub: string, providerId: string, accountId?: string | null, pendingId: string }} details
   */
  async function recordHandoff(event, { sub, providerId, accountId = null, pendingId }) {
    auditAccount(logger, { event, sub, accountId, providerId, pendingId });
    await db.audit.insert({
      sub, capability: null, server: null, accountId, outcome: event, durationMs: null,
    }).catch(() => logger.error({ errorClass: 'audit_write' }, 'audit row not stored'));
  }

  /** @param {string} id */
  function requireUuid(id) {
    if (typeof id !== 'string' || !UUID_RE.test(id)) throw new AccountError('not_found');
  }

  /** Token payload written to the blob. */
  function tokenPayload(tokens) {
    return {
      access_token: tokens.accessToken,
      ...(tokens.refreshToken ? { refresh_token: tokens.refreshToken } : {}),
      expires_at: tokens.expiresIn ? now() + tokens.expiresIn * 1000 : null,
      token_type: tokens.tokenType,
      ...(tokens.scope ? { scope: tokens.scope } : {}),
    };
  }

  /** @param {any} row */
  function decryptPayload(row) {
    try {
      return JSON.parse(cipher.decrypt(row.token_ciphertext, aadAccount(row.user_sub, row.provider_id, row.id)));
    } catch {
      throw new AccountError('token_unreadable');
    }
  }

  /** @param {any} row */
  function needsRefresh(row) {
    return row.token_expires_at !== null && row.token_expires_at.getTime() - now() < REFRESH_SKEW_MS;
  }

  /** The label claim (configured, or email), trimmed and capped. Empty when the claim is absent. */
  function labelFrom(claims, def) {
    const name = def.accountLabelClaim ?? 'email';
    const value = claims[name];
    return typeof value === 'string' && value.trim() !== '' ? value.trim().slice(0, LABEL_MAX) : '';
  }

  /**
   * The provider's subject for the account, and its label. The ID token wins; userinfo fills in what it
   * lacks (and supplies the subject for a provider that issues no ID token).
   * @returns {Promise<{ subject: string, label: string, isAgent: boolean }>}
   */
  async function resolveIdentity(def, tokens) {
    const idClaims = tokens.claims ?? {};
    let subject = typeof idClaims.sub === 'string' && idClaims.sub !== '' ? idClaims.sub : null;
    let claims = idClaims;
    if (!subject || labelFrom(idClaims, def) === '') {
      const info = await oidc.userinfo(def, tokens.accessToken, subject);
      if (info) {
        claims = { ...info, ...idClaims };
        subject = subject ?? (typeof info.sub === 'string' && info.sub !== '' ? info.sub : null);
      }
    }
    if (!subject) throw new AccountError('missing_subject');
    // An agent without an email shows its name, not its subject id.
    const isAgent = idClaims.account_type === 'agent' || claims.account_type === 'agent';
    const agentName = isAgent && typeof claims.name === 'string' && claims.name.trim() !== '' ? claims.name.trim().slice(0, LABEL_MAX) : '';
    return { subject, label: labelFrom(claims, def) || agentName || subject, isAgent };
  }

  // Refreshes for one account are serialised inside this process; across processes the row lock
  // (SELECT ... FOR UPDATE) does the same job.
  /** @type {Map<string, Promise<unknown>>} */
  const locks = new Map();
  /**
   * @template T
   * @param {string} key @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  function withAccountLock(key, fn) {
    const previous = locks.get(key) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(fn);
    const tail = next.catch(() => {});
    locks.set(key, tail);
    tail.then(() => {
      if (locks.get(key) === tail) locks.delete(key);
    });
    return next;
  }

  /** @template T @param {Promise<T>} promise @param {number} ms */
  function withTimeout(promise, ms) {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('timeout')), ms);
      timer.unref?.();
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  }

  /** Revokes the refresh token, then the access token. Best effort: failures are logged by class. */
  async function revokeBestEffort(def, providerId, tokens) {
    for (const [hint, token] of [['refresh_token', tokens.refresh_token], ['access_token', tokens.access_token]]) {
      if (!token) continue;
      try {
        await withTimeout(oidc.revoke(def, token, /** @type {'refresh_token' | 'access_token'} */ (hint)), REVOKE_TIMEOUT_MS);
      } catch (err) {
        logger.warn({ providerId, errorClass: errorClassOf(err) }, 'token revocation failed');
      }
    }
  }

  return {
    /** Configured providers as { id, title }, in config order. */
    providerList() {
      return providers.map((p) => ({ id: p.id, title: p.title }));
    },
    /** @param {string} providerId */
    hasProvider(providerId) {
      return byId.has(providerId);
    },
    /** Audit a hand-off event (see recordHandoff). Used by the hand-off module for handoff_started. */
    recordHandoff,
    /** The callback URL registered at the provider. */
    redirectUriFor,
    /**
     * Origins that the account page's connect forms may be redirected to (CSP form-action): the issuer's
     * or explicit authorization endpoint's origin, and the discovered authorization endpoint's origin.
     * A provider that cannot be discovered now contributes only the first. Never throws.
     * @returns {Promise<string[]>}
     */
    async formOrigins() {
      const origins = new Set();
      for (const p of providers) {
        origins.add(new URL(p.issuer ?? /** @type {string} */ (p.authorizationEndpoint)).origin);
        try {
          origins.add(new URL(await oidc.authorizationEndpointOf(p)).origin);
        } catch {
          // Unreachable provider: its connect form cannot work now either, and the page still renders.
        }
      }
      return [...origins];
    },

    /**
     * Starts a connection: stores a single-use OAuth state bound to the user, the browser session and the
     * provider, and returns the provider's authorization URL. `pendingId` links the round trip to a
     * hand-off connect link (phase 9); the callback then completes that link.
     * @param {{ sub: string, sessionId: string, providerId: string, pendingId?: string | null }} input
     * @returns {Promise<{ url: string }>}
     */
    async beginConnect({ sub, sessionId, providerId, pendingId = null }) {
      const def = definition(providerId);
      const state = randomState();
      const nonce = def.scopes.includes('openid') ? randomNonce() : null;
      const codeVerifier = def.usePkce ? randomCodeVerifier() : null;
      let url;
      try {
        url = await oidc.authorizationUrl(def, { redirectUri: redirectUriFor(providerId), state, nonce, codeVerifier });
      } catch (err) {
        logger.warn({ providerId, errorClass: errorClassOf(err) }, 'provider unavailable for connection');
        throw new AccountError('provider_unavailable');
      }
      await db.oauthStates.insert(pool, {
        state,
        userSub: sub,
        sessionId,
        providerId,
        codeVerifier: codeVerifier ? cipher.encrypt(codeVerifier, aadState(sub, providerId, state)) : null,
        nonce,
        expiresAt: new Date(now() + PENDING_TTL_MS),
        pendingId,
      });
      return { url };
    },

    /**
     * Finishes a connection from the callback URL. The pending record must exist, be unused, be
     * unexpired and belong to this user, this browser session and this provider; otherwise nothing
     * changes and the call throws state_rejected.
     * @param {{ sub: string, sessionId: string, providerId: string, currentUrl: URL }} input
     * @returns {Promise<{ accountId: string, reconnected: boolean, pendingId: string | null }>}
     */
    async completeConnect({ sub, sessionId, providerId, currentUrl }) {
      const def = definition(providerId);
      const state = currentUrl.searchParams.get('state') ?? '';
      if (!STATE_RE.test(state)) throw new AccountError('state_rejected');
      const pending = await db.oauthStates.consume(pool, { state, userSub: sub, sessionId, providerId });
      if (!pending) throw new AccountError('state_rejected');
      let codeVerifier = null;
      if (pending.code_verifier) {
        try {
          codeVerifier = cipher.decrypt(pending.code_verifier, aadState(sub, providerId, state));
        } catch {
          throw new AccountError('token_unreadable');
        }
      }

      let tokens;
      let identity;
      try {
        tokens = await oidc.exchangeCode(def, { currentUrl, state, nonce: pending.nonce, codeVerifier });
        identity = await resolveIdentity(def, tokens);
      } catch (err) {
        if (err instanceof AccountError) throw err;
        logger.warn({ providerId, errorClass: errorClassOf(err) }, 'connection not completed');
        throw new AccountError('exchange_failed');
      }

      const scopes = tokens.scope ? tokens.scope.split(' ').filter(Boolean) : def.scopes;
      const saved = await withTransaction(pool, async (client) => {
        const row = await db.accounts.upsert(client, { userSub: sub, providerId, subject: identity.subject, label: identity.label, scopes, isAgent: identity.isAgent });
        const payload = tokenPayload(tokens);
        await db.accounts.setTokens(client, row.id, {
          ciphertext: cipher.encrypt(JSON.stringify(payload), aadAccount(sub, providerId, row.id)),
          kid: cipher.activeKid,
          expiresAt: payload.expires_at ? new Date(payload.expires_at) : null,
          scopes,
        });
        if (pending.pending_id) await db.pending.attachAccount(client, pending.pending_id, row.id);
        return row;
      });
      await record('connect', { sub, accountId: saved.id, providerId });
      const pendingId = pending.pending_id ?? null;
      if (pendingId) {
        await recordHandoff('handoff_completed', { sub, providerId, accountId: saved.id, pendingId });
      }
      return { accountId: saved.id, reconnected: !saved.inserted, pendingId };
    },

    /**
     * The user's accounts, ordered by provider then creation.
     * @param {string} sub
     * @returns {Promise<Array<{ id: string, providerId: string, label: string, state: string, isDefault: boolean, isAgent: boolean, createdAt: Date }>>}
     */
    async listForUser(sub) {
      const rows = /** @type {AccountListRow[]} */ (await db.accounts.listForUser(pool, sub));
      return rows.map((r) => ({
        id: r.id,
        providerId: r.provider_id,
        label: r.account_label,
        state: r.state,
        isDefault: r.is_default,
        isAgent: r.is_agent,
        createdAt: r.created_at,
      }));
    },

    /**
     * Makes one of the user's accounts the default for its provider.
     * @param {{ sub: string, accountId: string }} input
     */
    async setDefault({ sub, accountId }) {
      requireUuid(accountId);
      await withTransaction(pool, async (client) => {
        const row = await db.accounts.findOwned(client, accountId, sub, { lock: true });
        if (!row) throw new AccountError('not_found');
        await db.accounts.clearDefault(client, sub, row.provider_id);
        await db.accounts.setDefault(client, accountId);
      });
    },

    /**
     * Deletes the account and its tokens, then revokes the tokens at the provider when it has a
     * revocation endpoint (best effort). A default account hands the default to the oldest remaining one.
     * @param {{ sub: string, accountId: string }} input
     */
    async disconnect({ sub, accountId }) {
      requireUuid(accountId);
      const removed = await withTransaction(pool, async (client) => {
        const row = await db.accounts.findOwned(client, accountId, sub, { lock: true });
        if (!row) return null;
        // Unreadable tokens are still deleted; there is nothing to revoke then.
        const tokens = (() => {
          try {
            return JSON.parse(cipher.decrypt(row.token_ciphertext, aadAccount(sub, row.provider_id, row.id)));
          } catch {
            return null;
          }
        })();
        await db.accounts.remove(client, row.id);
        if (row.is_default) await db.accounts.promoteOldest(client, sub, row.provider_id);
        return { providerId: row.provider_id, tokens };
      });
      if (!removed) throw new AccountError('not_found');
      await record('disconnect', { sub, accountId, providerId: removed.providerId });
      const def = byId.get(removed.providerId);
      if (def && removed.tokens) await revokeBestEffort(def, removed.providerId, removed.tokens);
    },

    /**
     * An access token for one of the user's accounts, refreshed on demand when it expires within 60 s.
     * A rejected refresh token (invalid_grant) marks the account reauthorization_required and throws
     * reauthorization_required. Suspended accounts never return a token.
     * @param {string} accountId
     * @param {string} userSub
     * @returns {Promise<string>}
     */
    async getAccessToken(accountId, userSub) {
      requireUuid(accountId);
      const row = await db.accounts.findOwned(pool, accountId, userSub);
      if (!row) throw new AccountError('not_found');
      if (row.state === 'suspended') throw new AccountError('suspended');
      if (row.state === 'reauthorization_required') throw new AccountError('reauthorization_required');
      if (!needsRefresh(row)) return decryptPayload(row).access_token;
      return withAccountLock(accountId, () => refreshLocked(accountId, userSub, undefined));
    },

    /**
     * Refreshes after a downstream server rejected the access token (HTTP 401), even though it has not
     * expired. Unless the stored token has already changed since `staleToken` was read (another caller
     * refreshed it), the refresh always runs. Same errors as getAccessToken.
     * @param {string} accountId
     * @param {string} userSub
     * @param {string} staleToken
     * @returns {Promise<string>}
     */
    async refreshAfterRejection(accountId, userSub, staleToken) {
      requireUuid(accountId);
      return withAccountLock(accountId, () => refreshLocked(accountId, userSub, staleToken));
    },

    /**
     * Suspends the subject's active accounts (back-channel logout). Returns how many.
     * @param {string} sub
     */
    async suspendSubject(sub) {
      const rows = await db.accounts.suspendSubject(pool, sub);
      for (const row of rows) await record('suspend', { sub, accountId: row.id, providerId: row.provider_id });
      return rows.length;
    },

    /**
     * Reactivates the subject's suspended accounts (a successful browser sign-in). Returns how many.
     * @param {string} sub
     */
    async reactivateSubject(sub) {
      const rows = await db.accounts.reactivateSubject(pool, sub);
      for (const row of rows) await record('reactivate', { sub, accountId: row.id, providerId: row.provider_id });
      return rows.length;
    },
  };

  /**
   * The refresh itself, under the row lock. The outcome is decided inside the transaction and the
   * state change is committed before any error is thrown from here.
   */
  async function refreshLocked(accountId, userSub, staleToken) {
    const outcome = await withTransaction(pool, async (client) => {
      const row = await db.accounts.findOwned(client, accountId, userSub, { lock: true });
      if (!row) return { kind: 'not_found' };
      if (row.state === 'suspended') return { kind: 'suspended' };
      if (row.state === 'reauthorization_required') return { kind: 'reauthorization_required' };
      // Another caller may have refreshed while this one waited for the lock. After a rejection the token
      // that was rejected is the reference: a different stored token means the refresh already happened.
      const current = staleToken === undefined ? !needsRefresh(row) : decryptPayload(row).access_token !== staleToken;
      if (current) return { kind: 'token', token: decryptPayload(row).access_token };

      const def = byId.get(row.provider_id);
      if (!def) return { kind: 'invalid_provider', providerId: row.provider_id };
      const payload = decryptPayload(row);
      if (!payload.refresh_token) {
        await db.accounts.setState(client, row.id, 'reauthorization_required');
        return { kind: 'rejected', providerId: row.provider_id, errorClass: 'no_refresh_token' };
      }
      let refreshed;
      try {
        refreshed = await oidc.refresh(def, payload.refresh_token);
      } catch (err) {
        if (/** @type {any} */ (err)?.error === 'invalid_grant') {
          await db.accounts.setState(client, row.id, 'reauthorization_required');
          return { kind: 'rejected', providerId: row.provider_id, errorClass: 'invalid_grant' };
        }
        return { kind: 'failed', providerId: row.provider_id, errorClass: errorClassOf(err) };
      }
      const next = { ...payload, ...tokenPayload({ ...refreshed, refreshToken: refreshed.refreshToken ?? payload.refresh_token }) };
      await db.accounts.setTokens(client, row.id, {
        ciphertext: cipher.encrypt(JSON.stringify(next), aadAccount(userSub, row.provider_id, row.id)),
        kid: cipher.activeKid,
        expiresAt: next.expires_at ? new Date(next.expires_at) : null,
      });
      return { kind: 'token', token: next.access_token };
    });

    switch (outcome.kind) {
      case 'token':
        return outcome.token;
      case 'not_found':
        throw new AccountError('not_found');
      case 'suspended':
        throw new AccountError('suspended');
      case 'reauthorization_required':
        throw new AccountError('reauthorization_required');
      case 'invalid_provider':
        throw new AccountError('invalid_provider');
      case 'rejected':
        await record('refresh_failed', { sub: userSub, accountId, providerId: outcome.providerId, errorClass: outcome.errorClass });
        throw new AccountError('reauthorization_required');
      default:
        await record('refresh_failed', { sub: userSub, accountId, providerId: outcome.providerId, errorClass: outcome.errorClass });
        throw new AccountError('refresh_failed');
    }
  }
}

/**
 * A short, fixed error code for logs: OAuth error codes such as invalid_grant, or an error code from
 * openid-client. Anything else is 'error', so provider text never reaches a log line.
 * @param {unknown} err
 */
export function errorClassOf(err) {
  const candidate = /** @type {any} */ (err)?.error ?? /** @type {any} */ (err)?.code;
  return typeof candidate === 'string' && /^[A-Za-z_]{1,40}$/.test(candidate) ? candidate : 'error';
}
