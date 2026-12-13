// Plain SQL migrations: migrations/NNN_name.sql, applied in order, each in its own transaction and
// recorded in schema_migrations. A session-level advisory lock serialises concurrent runners (two
// gateway replicas starting together, or gateway-admin migrate during a deploy).
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'migrations');

/** Arbitrary but fixed key for pg_advisory_lock. Changing it would let two runners overlap. */
export const MIGRATION_LOCK_KEY = '7204113375';

const FILE_RE = /^(\d{3})_([a-z0-9_]+)\.sql$/;

/**
 * Lists migration files in version order. Files not matching NNN_name.sql are ignored. Two files with
 * the same version are an error.
 * @param {string} [dir]
 * @returns {Promise<{ version: string, name: string, file: string }[]>}
 */
export async function listMigrations(dir = MIGRATIONS_DIR) {
  const files = (await readdir(dir)).filter((f) => FILE_RE.test(f)).sort();
  const seen = new Set();
  return files.map((file) => {
    const [, version, name] = FILE_RE.exec(file) ?? [];
    if (seen.has(version)) throw new Error(`duplicate migration version ${version}`);
    seen.add(version);
    return { version, name, file };
  });
}

/**
 * Applies every migration not yet recorded. Safe to run repeatedly and from several processes.
 * @param {import('pg').Pool} pool
 * @param {{ dir?: string }} [options]
 * @returns {Promise<string[]>} the file names applied by this call (empty when up to date)
 */
export async function runMigrations(pool, { dir = MIGRATIONS_DIR } = {}) {
  const migrations = await listMigrations(dir);
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version    text PRIMARY KEY,
        name       text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);
    const { rows } = await client.query('SELECT version FROM schema_migrations');
    const done = new Set(rows.map((r) => r.version));
    const applied = [];
    for (const migration of migrations) {
      if (done.has(migration.version)) continue;
      const sql = await readFile(path.join(dir, migration.file), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (version, name) VALUES ($1, $2)', [migration.version, migration.name]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`migration ${migration.file} failed: ${/** @type {Error} */ (err).message}`, { cause: err });
      }
      applied.push(migration.file);
    }
    return applied;
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]).catch(() => {});
    client.release();
  }
}
