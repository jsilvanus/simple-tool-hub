// Database handle for the gateway: a pg pool, migrations applied on open, and the stores.
// The database is optional. Callers only open one when DATABASE_URL is set.
import pg from 'pg';
import { runMigrations } from './migrate.js';
import { createAccountStore, createJtiStore, createOAuthStateStore, createPendingStore, createPgAuditStore, createPgPinStore, createSessionStore, createUserStore } from './stores.js';

const SCHEMA_RE = /^[a-z_][a-z0-9_]{0,62}$/;

/**
 * @typedef {object} Database
 * @property {import('pg').Pool} pool
 * @property {ReturnType<typeof createPgPinStore>} pins
 * @property {ReturnType<typeof createPgAuditStore>} audit
 * @property {ReturnType<typeof createUserStore>} users
 * @property {ReturnType<typeof createSessionStore>} sessions
 * @property {ReturnType<typeof createJtiStore>} jtis
 * @property {ReturnType<typeof createAccountStore>} accounts  Connected accounts (phase 8)
 * @property {ReturnType<typeof createOAuthStateStore>} oauthStates  OAuth round trips of a connection (phase 8)
 * @property {ReturnType<typeof createPendingStore>} pending  Single-use connect links of the hand-off (phase 9)
 * @property {string[]} applied  Migration files applied by this open
 * @property {() => Promise<void>} close
 */

/**
 * Opens a pool, applies pending migrations and returns the stores.
 * `searchPath` isolates a schema; it exists for tests, which run each suite in its own schema.
 * @param {{ url: string, searchPath?: string, migrationsDir?: string }} options
 * @returns {Promise<Database>}
 */
export async function openDatabase({ url, searchPath, migrationsDir }) {
  if (searchPath !== undefined && !SCHEMA_RE.test(searchPath)) throw new Error('searchPath is not a valid schema name');
  const pool = new pg.Pool({
    connectionString: url,
    max: 5,
    ...(searchPath ? { options: `-c search_path=${searchPath}` } : {}),
  });
  pool.on('error', () => {
    // An idle client lost its connection. pg replaces it on the next query; nothing to do here.
  });
  let applied;
  try {
    applied = await runMigrations(pool, migrationsDir ? { dir: migrationsDir } : {});
  } catch (err) {
    await pool.end();
    throw err;
  }
  return {
    pool,
    pins: createPgPinStore(pool),
    audit: createPgAuditStore(pool),
    users: createUserStore(pool),
    sessions: createSessionStore(pool),
    jtis: createJtiStore(pool),
    accounts: createAccountStore(),
    oauthStates: createOAuthStateStore(),
    pending: createPendingStore(),
    applied,
    close: () => pool.end(),
  };
}
