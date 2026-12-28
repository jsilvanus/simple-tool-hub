// Database tests. Skipped with a visible reason unless TEST_DATABASE_URL is set (see helpers-db.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { createCatalogue } from '../src/catalogue/index.js';
import { validateConfig } from '../src/config.js';
import { openDatabase } from '../src/db/index.js';
import { listMigrations, MIGRATION_LOCK_KEY, runMigrations } from '../src/db/migrate.js';
import { purgeExpired } from '../src/db/retention.js';
import { run as runCli } from '../src/cli.js';
import { dbSkip, schemaPool, TEST_DATABASE_URL, withTestDatabase } from './helpers-db.js';

const tool = (name, description = `${name} description`) => ({
  name, description, inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true },
});
const configFor = (ids) => validateConfig({
  servers: ids.map((id) => ({ id, title: id, transport: { type: 'http', url: `https://${id}.example.test/mcp` } })),
}, { env: {} });
const noopLogger = () => {};

/** A schema with no migrations applied yet, for testing the runner itself. */
async function withBareSchema(fn) {
  const schema = `gw_bare_${crypto.randomBytes(6).toString('hex')}`;
  const admin = new pg.Pool({ connectionString: TEST_DATABASE_URL, max: 1 });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = schemaPool(schema);
  try {
    return await fn(pool);
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
}

test('migrations apply once; a second run applies nothing and the tables exist', { skip: dbSkip }, () => withTestDatabase(async (db, schema) => {
  assert.deepEqual(db.applied, ['001_initial.sql', '002_connected_accounts.sql', '003_pending_connections.sql', '004_account_agent.sql']);
  assert.deepEqual(await runMigrations(db.pool), []);
  const { rows } = await db.pool.query(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = $1 ORDER BY table_name`, [schema],
  );
  assert.deepEqual(rows.map((r) => r.table_name), [
    'audit_events', 'browser_sessions', 'capability_pins', 'connected_accounts', 'logout_jti', 'oauth_states',
    'pending_connections', 'schema_migrations', 'users',
  ]);
}));

test('a runner waits for the advisory lock, and concurrent runners apply each migration once', { skip: dbSkip }, () => withBareSchema(async (pool) => {
  const holder = await pool.connect();
  await holder.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
  let finished = false;
  const running = runMigrations(pool).then((applied) => { finished = true; return applied; });
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(finished, false, 'the runner must wait while another session holds the lock');
  await holder.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]);
  holder.release();
  assert.deepEqual(await running, ['001_initial.sql', '002_connected_accounts.sql', '003_pending_connections.sql', '004_account_agent.sql']);
}));

test('two runners started together apply each migration exactly once', { skip: dbSkip }, () => withBareSchema(async (pool) => {
  const shipped = (await listMigrations()).length;
  const [a, b] = await Promise.all([runMigrations(pool), runMigrations(pool)]);
  assert.equal(a.length + b.length, shipped);
  const { rows } = await pool.query('SELECT count(*)::int AS n FROM schema_migrations');
  assert.equal(rows[0].n, shipped);
}));

test('a failing migration is rolled back completely and not recorded', { skip: dbSkip }, () => withBareSchema(async (pool) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'gw-mig-'));
  try {
    await writeFile(path.join(dir, '001_ok.sql'), 'CREATE TABLE first_table (id int);');
    await writeFile(path.join(dir, '002_bad.sql'), 'CREATE TABLE second_table (id int); SELECT no_such_function();');
    await assert.rejects(runMigrations(pool, { dir }), /migration 002_bad\.sql failed/);
    const { rows } = await pool.query('SELECT version FROM schema_migrations ORDER BY version');
    assert.deepEqual(rows.map((r) => r.version), ['001']);
    const tables = await pool.query(`SELECT to_regclass('second_table') AS t`);
    assert.equal(tables.rows[0].t, null, 'the failed migration left no table behind');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}));

test('pins survive a restart: approvals, changed tools and pending tools keep their state', { skip: dbSkip }, () => withTestDatabase(async (db) => {
  const config = configFor(['alpha']);
  const c1 = createCatalogue({ config, pinStore: db.pins });
  await c1.load();
  c1.ingest('alpha', [tool('one')]);                       // first discovery: approved
  c1.ingest('alpha', [tool('one'), tool('two')]);          // later tool: pending
  c1.approve('alpha.two');
  c1.ingest('alpha', [tool('one', 'changed text'), tool('two')]); // one changed: held
  await c1.flush();

  const c2 = createCatalogue({ config, pinStore: db.pins });  // a restart
  await c2.load();
  c2.ingest('alpha', [tool('one', 'changed text'), tool('two'), tool('three')]);
  assert.deepEqual(c2.visibleCapabilities(null).map((c) => c.id), ['alpha.two']);
  const pending = Object.fromEntries(c2.pendingApprovals().map((p) => [p.id, p.status]));
  assert.deepEqual(pending, { 'alpha.one': 'changed', 'alpha.three': 'pending' }, 'a tool new after a restart is not auto-approved');

  const { rows } = await db.pool.query('SELECT capability_id, state FROM capability_pins ORDER BY capability_id');
  assert.deepEqual(rows.map((r) => [r.capability_id, r.state]), [['alpha.one', 'approved'], ['alpha.two', 'approved']]);
}));

test('a failing pin write is logged and does not stop the catalogue', { skip: dbSkip }, async () => {
  const errors = [];
  const failing = { loadAll: async () => [], save: async () => { throw new Error('database is down'); } };
  const catalogue = createCatalogue({
    config: configFor(['alpha']),
    pinStore: failing,
    logger: { info: noopLogger, warn: noopLogger, error: (obj) => errors.push(obj) },
  });
  catalogue.ingest('alpha', [tool('one')]);
  assert.deepEqual(catalogue.visibleCapabilities(null).map((c) => c.id), ['alpha.one']);
  await catalogue.flush();
  assert.equal(errors.length, 1);
  assert.equal(errors[0].capability, 'alpha.one');
});

test('audit rows hold only the fixed columns, and purge removes rows past retention', { skip: dbSkip }, () => withTestDatabase(async (db, schema) => {
  const { rows: columns } = await db.pool.query(
    `SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'audit_events' ORDER BY ordinal_position`,
    [schema],
  );
  assert.deepEqual(columns.map((c) => c.column_name), ['id', 'at', 'sub', 'capability', 'server', 'account_id', 'outcome', 'duration_ms', 'error_class']);

  await db.audit.insert({ sub: 'u1', capability: 'alpha.one', server: 'alpha', outcome: 'ok', durationMs: 12.6 });
  await db.audit.insert({ sub: null, capability: 'alpha.two', server: null, outcome: 'denied', durationMs: 0, errorClass: 'denied' });
  await db.pool.query(`UPDATE audit_events SET at = now() - interval '100 days' WHERE outcome = 'denied'`);

  assert.equal(await db.jtis.remember('old-jti', Math.floor(Date.now() / 1000) - 10), true);
  assert.equal(await db.jtis.remember('live-jti', Math.floor(Date.now() / 1000) + 3600), true);

  const counts = await purgeExpired(db.pool, { retentionDays: 90 });
  assert.deepEqual(counts, { auditEvents: 1, logoutJtis: 1, pendingConnections: 0 });
  const { rows } = await db.pool.query('SELECT outcome, duration_ms, sub FROM audit_events');
  assert.deepEqual(rows, [{ outcome: 'ok', duration_ms: 13, sub: 'u1' }]);
}));

test('a logout token id is accepted once', { skip: dbSkip }, () => withTestDatabase(async (db) => {
  const expires = Math.floor(Date.now() / 1000) + 300;
  assert.equal(await db.jtis.remember('abc', expires), true);
  assert.equal(await db.jtis.remember('abc', expires), false);
}));

test('sessions: a user row is upserted, a session is found while live, and revoked by subject', { skip: dbSkip }, () => withTestDatabase(async (db) => {
  assert.deepEqual(await db.users.upsertSignIn('u-1', 'first@example.test'), { state: 'active' });
  assert.deepEqual(await db.users.upsertSignIn('u-1', 'second@example.test'), { state: 'active' });
  const { rows } = await db.pool.query('SELECT email FROM users WHERE sub = $1', ['u-1']);
  assert.equal(rows[0].email, 'second@example.test');

  const later = new Date(Date.now() + 3_600_000);
  await db.sessions.create({ sid: 's-live', sub: 'u-1', expiresAt: later });
  await db.sessions.create({ sid: 's-old', sub: 'u-1', expiresAt: new Date(Date.now() - 1000) });
  assert.deepEqual(await db.sessions.find('s-live'), { sub: 'u-1', email: 'second@example.test', state: 'active' });
  assert.equal(await db.sessions.find('s-old'), null, 'an expired session is not found');
  assert.equal(await db.sessions.revokeSubject('u-1'), 2);
  assert.equal(await db.sessions.find('s-live'), null);
}));

test('a disabled user has no live session', { skip: dbSkip }, () => withTestDatabase(async (db) => {
  await db.users.upsertSignIn('u-2', null);
  await db.sessions.create({ sid: 's-2', sub: 'u-2', expiresAt: new Date(Date.now() + 60_000) });
  await db.pool.query(`UPDATE users SET state = 'disabled' WHERE sub = 'u-2'`);
  assert.equal(await db.sessions.find('s-2'), null);
}));

test('the pin store round-trips a pending pin with no approved hash', { skip: dbSkip }, () => withTestDatabase(async (db) => {
  await db.pins.save({ capabilityId: 'alpha.p', serverId: 'alpha', approvedHash: null, firstSeen: new Date().toISOString() });
  const [pin] = await db.pins.loadAll();
  assert.equal(pin.capabilityId, 'alpha.p');
  assert.equal(pin.approvedHash, null);
}));

test('a schema name that is not an identifier is refused before connecting', async () => {
  await assert.rejects(openDatabase({ url: 'postgres://nowhere.invalid/db', searchPath: 'x; DROP' }), /valid schema name/);
});

test('gateway-admin migrate and purge work on the database and report usage errors without it', { skip: dbSkip }, () => withTestDatabase(async (_db, schema) => {
  const out = [];
  const err = [];
  const openDb = (url) => openDatabase({ url, searchPath: schema });
  assert.equal(await runCli(['migrate'], { env: { DATABASE_URL: TEST_DATABASE_URL }, out: (s) => out.push(s), err: (s) => err.push(s), openDb }), 0);
  assert.deepEqual(out, ['database is up to date']);
  out.length = 0;
  assert.equal(await runCli(['purge'], { env: { DATABASE_URL: TEST_DATABASE_URL }, out: (s) => out.push(s), err: (s) => err.push(s), openDb }), 0);
  assert.match(out[0], /purged 0 audit events and 0 logout tokens \(retention 90 days\)/);
  assert.equal(await runCli(['purge'], { env: { DATABASE_URL: TEST_DATABASE_URL, AUDIT_RETENTION_DAYS: '0' }, out: () => {}, err: (s) => err.push(s), openDb }), 2);
  assert.equal(await runCli(['migrate'], { env: {}, out: () => {}, err: (s) => err.push(s), openDb }), 2);
  assert.match(err.at(-1), /DATABASE_URL must be set/);
}));
