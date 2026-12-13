// Retention: audit rows older than AUDIT_RETENTION_DAYS and logout jtis past their expiry are deleted
// by a daily job, and once by `gateway-admin purge`. See docs/mcp-gateway-plan.md section 11.

export const DEFAULT_AUDIT_RETENTION_DAYS = 90;
const DAY_MS = 86_400_000;

/**
 * Reads AUDIT_RETENTION_DAYS (default 90). Must be a positive integer.
 * @param {NodeJS.ProcessEnv} env
 * @returns {number}
 */
export function parseRetentionDays(env) {
  if (env.AUDIT_RETENTION_DAYS === undefined || env.AUDIT_RETENTION_DAYS === '') return DEFAULT_AUDIT_RETENTION_DAYS;
  const days = Number(env.AUDIT_RETENTION_DAYS);
  if (!Number.isInteger(days) || days <= 0) throw new Error('AUDIT_RETENTION_DAYS must be a positive integer');
  return days;
}

/**
 * Deletes expired rows once: audit rows past retention, logout token ids, browser sessions, OAuth round
 * trips and pending connection links past their expiry.
 * @param {import('pg').Pool} pool
 * @param {{ retentionDays: number, now?: Date }} options
 * @returns {Promise<{ auditEvents: number, logoutJtis: number, pendingConnections: number }>}
 */
export async function purgeExpired(pool, { retentionDays, now = new Date() }) {
  const cutoff = new Date(now.getTime() - retentionDays * DAY_MS);
  const audit = await pool.query('DELETE FROM audit_events WHERE at < $1', [cutoff]);
  const jtis = await pool.query('DELETE FROM logout_jti WHERE expires_at < $1', [now]);
  await pool.query('DELETE FROM browser_sessions WHERE expires_at < $1', [now]);
  await pool.query('DELETE FROM oauth_states WHERE expires_at < $1', [now]);
  const pending = await pool.query('DELETE FROM pending_connections WHERE expires_at < $1', [now]);
  return { auditEvents: audit.rowCount ?? 0, logoutJtis: jtis.rowCount ?? 0, pendingConnections: pending.rowCount ?? 0 };
}

/**
 * Runs purgeExpired now and then every day. Errors are logged, not thrown, so a failed purge cannot
 * stop the gateway. The timer is unref'd and does not keep the process alive.
 * @param {{ pool: import('pg').Pool, retentionDays: number, logger: { info: Function, error: Function },
 *   intervalMs?: number }} options
 * @returns {{ stop: () => void }}
 */
export function startPurgeJob({ pool, retentionDays, logger, intervalMs = DAY_MS }) {
  const run = () => purgeExpired(pool, { retentionDays })
    .then((counts) => logger.info(counts, 'retention purge done'))
    .catch((err) => logger.error({ err: String(/** @type {any} */ (err)?.message ?? err) }, 'retention purge failed'));
  run();
  const timer = setInterval(run, intervalMs);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}
