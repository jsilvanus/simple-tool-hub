// Database test helpers. DB tests run only when TEST_DATABASE_URL is set; otherwise each one is
// reported as skipped with the reason below. Every suite gets its own schema, so suites can run in
// parallel against one server and a crashed run leaves nothing behind but a named schema.
import crypto from 'node:crypto';
import pg from 'pg';
import { openDatabase } from '../src/db/index.js';

export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL || '';
/** Pass as the `skip` option of a test. False when the database is configured. */
export const dbSkip = TEST_DATABASE_URL ? false : 'TEST_DATABASE_URL is not set, so this database test was skipped';

/**
 * Creates a fresh schema, opens a database handle with it as search_path (migrations applied), runs
 * fn, then closes the handle and drops the schema.
 * @template T
 * @param {(db: Awaited<ReturnType<typeof openDatabase>>, schema: string) => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withTestDatabase(fn) {
  const schema = `gw_test_${crypto.randomBytes(6).toString('hex')}`;
  const admin = new pg.Pool({ connectionString: TEST_DATABASE_URL, max: 1 });
  await admin.query(`CREATE SCHEMA ${schema}`);
  let db;
  try {
    db = await openDatabase({ url: TEST_DATABASE_URL, searchPath: schema });
    return await fn(db, schema);
  } finally {
    if (db) await db.close();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
}

/** A raw pool bound to a schema, for tests that need to drive SQL or locks themselves. */
export function schemaPool(schema) {
  return new pg.Pool({ connectionString: TEST_DATABASE_URL, max: 3, options: `-c search_path=${schema}` });
}
