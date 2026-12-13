import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { listMigrations, MIGRATIONS_DIR } from '../src/db/migrate.js';

test('migration files are listed in version order; other names are ignored', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'gw-mig-'));
  try {
    await writeFile(path.join(dir, '002_second.sql'), 'SELECT 1;');
    await writeFile(path.join(dir, '001_first.sql'), 'SELECT 1;');
    await writeFile(path.join(dir, '3_bad.sql'), 'SELECT 1;');
    await writeFile(path.join(dir, 'README.md'), 'notes');
    const list = await listMigrations(dir);
    assert.deepEqual(list.map((m) => m.file), ['001_first.sql', '002_second.sql']);
    assert.deepEqual(list.map((m) => m.version), ['001', '002']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('two migrations with the same version are an error', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'gw-mig-'));
  try {
    await writeFile(path.join(dir, '001_a.sql'), 'SELECT 1;');
    await writeFile(path.join(dir, '001_b.sql'), 'SELECT 1;');
    await assert.rejects(listMigrations(dir), /duplicate migration version 001/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the shipped migrations are numbered from 001 without gaps', async () => {
  const list = await listMigrations(MIGRATIONS_DIR);
  assert.equal(list[0].version, '001');
  assert.deepEqual(list.map((m) => m.version), list.map((_m, i) => String(i + 1).padStart(3, '0')));
});
