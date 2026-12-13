#!/usr/bin/env node
// gateway-admin: most commands talk to a running gateway through its admin API (see README "Admin CLI").
// Reads GATEWAY_URL (the gateway base URL, including BASE_PATH) and GATEWAY_ADMIN_TOKEN.
// migrate and purge work on the database directly and read DATABASE_URL.
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { openDatabase } from './db/index.js';
import { parseRetentionDays, purgeExpired } from './db/retention.js';
import { createCipher, parseKeyRing } from './accounts/crypto.js';
import { rekeyAll } from './accounts/rekey.js';

const USAGE = `Usage: gateway-admin <command>

  servers                   List downstream servers with health and tool count
  refresh <server-id>       Discover one server's tools now
  pending-approvals         List capabilities waiting for approval
  approve <capability-id>   Approve a new or changed capability
  migrate                   Apply pending database migrations (no gateway needed)
  purge                     Delete audit rows past retention and expired logout tokens (no gateway needed)
  rekey                     Re-encrypt connected-account tokens under the active GATEWAY_TOKEN_KEYS key (no gateway needed)

Environment:
  GATEWAY_URL           Gateway base URL, including BASE_PATH (e.g. https://tools.example/gateway)
  GATEWAY_ADMIN_TOKEN   The gateway's GATEWAY_ADMIN_TOKEN
  DATABASE_URL          For migrate, purge and rekey
  AUDIT_RETENTION_DAYS  For purge, default 90
  GATEWAY_TOKEN_KEYS    For rekey: the key ring, with the old key still in it and the new one first`;

/** Command name -> number of positional arguments it takes. */
const COMMANDS = { servers: 0, refresh: 1, 'pending-approvals': 0, approve: 1, migrate: 0, purge: 0, rekey: 0 };
const DATABASE_COMMANDS = new Set(['migrate', 'purge', 'rekey']);

/** @param {string[]} headers @param {string[][]} rows */
export function formatTable(headers, rows) {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i]).length)));
  const line = (cells) => cells.map((c, i) => String(c).padEnd(widths[i])).join('  ').trimEnd();
  return [line(headers), ...rows.map(line)].join('\n');
}

/**
 * migrate and purge: open the database (which applies pending migrations), then act. Errors name the
 * error code only, so a connection string never reaches the output.
 * @param {string} command
 * @param {NodeJS.ProcessEnv} env
 * @param {{ out: (s: string) => void, err: (s: string) => void, openDb: (url: string) => ReturnType<typeof openDatabase> }} io
 * @returns {Promise<number>}
 */
async function runDatabaseCommand(command, env, { out, err, openDb }) {
  const url = (env.DATABASE_URL ?? '').trim();
  if (!url) {
    err('DATABASE_URL must be set');
    return 2;
  }
  let retentionDays;
  let cipher;
  if (command === 'purge') {
    try {
      retentionDays = parseRetentionDays(env);
    } catch (e) {
      err(/** @type {Error} */ (e).message);
      return 2;
    }
  }
  if (command === 'rekey') {
    try {
      cipher = createCipher(parseKeyRing(env.GATEWAY_TOKEN_KEYS));
    } catch (e) {
      err(/** @type {Error} */ (e).message);
      return 2;
    }
  }
  let db;
  try {
    db = await openDb(url);
  } catch (e) {
    err(`could not use the database (${/** @type {any} */ (e)?.code ?? 'error'})`);
    return 1;
  }
  try {
    if (command === 'migrate') {
      out(db.applied.length === 0 ? 'database is up to date' : `applied ${db.applied.join(', ')}`);
    } else if (command === 'rekey') {
      const counts = await rekeyAll({ pool: db.pool, cipher });
      out(`re-encrypted ${counts.accounts} connected-account tokens and ${counts.pendingStates} pending connections under key ${cipher.activeKid}`);
    } else {
      const counts = await purgeExpired(db.pool, { retentionDays: /** @type {number} */ (retentionDays) });
      out(`purged ${counts.auditEvents} audit events and ${counts.logoutJtis} logout tokens (retention ${retentionDays} days)`);
    }
    return 0;
  } catch (e) {
    err(`${command} failed (${/** @type {any} */ (e)?.code ?? 'error'})`);
    return 1;
  } finally {
    await db.close();
  }
}

/**
 * Runs one admin command. Returns the process exit code: 0 success, 1 gateway or request failure,
 * 2 usage or configuration error.
 * @param {string[]} argv
 * @param {{ env?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch, out?: (s: string) => void, err?: (s: string) => void,
 *   openDb?: (url: string) => ReturnType<typeof openDatabase> }} [io]
 * @returns {Promise<number>}
 */
export async function run(argv, {
  env = process.env, fetchImpl = globalThis.fetch, out = console.log, err = console.error,
  openDb = (url) => openDatabase({ url }),
} = {}) {
  const [command, ...args] = argv;
  if (command === '--help' || command === '-h') {
    out(USAGE);
    return 0;
  }
  if (!Object.hasOwn(COMMANDS, command) || args.length !== COMMANDS[command]) {
    err(USAGE);
    return 2;
  }
  if (DATABASE_COMMANDS.has(command)) return runDatabaseCommand(command, env, { out, err, openDb });
  const base = (env.GATEWAY_URL ?? '').trim().replace(/\/+$/, '');
  const token = env.GATEWAY_ADMIN_TOKEN ?? '';
  if (!base || !token) {
    err('GATEWAY_URL and GATEWAY_ADMIN_TOKEN must both be set');
    return 2;
  }

  /** Resolves with `error` set to the exit code on failure, or null with the parsed body. @returns {Promise<{ error: number | null, body: any }>} */
  async function request(method, path) {
    let res;
    try {
      res = await fetchImpl(`${base}/admin${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      });
    } catch {
      err(`could not reach the gateway at ${base}`);
      return { error: 1, body: null };
    }
    if (res.status === 401) {
      err('unauthorized: GATEWAY_ADMIN_TOKEN does not match the gateway');
      return { error: 1, body: null };
    }
    if (res.status === 404) {
      err('not found: the id is unknown, or GATEWAY_ADMIN_TOKEN is not set on the gateway');
      return { error: 1, body: null };
    }
    if (!res.ok) {
      err(`the gateway answered HTTP ${res.status}`);
      return { error: 1, body: null };
    }
    return { error: null, body: await res.json() };
  }

  switch (command) {
    case 'servers': {
      const result = await request('GET', '/servers');
      if (result.error !== null) return result.error;
      const rows = result.body.servers.map((s) => [s.id, s.health, s.toolCount, s.pendingApprovals, s.enabled ? 'yes' : 'no']);
      out(rows.length === 0 ? 'No servers are configured.' : formatTable(['ID', 'HEALTH', 'TOOLS', 'PENDING', 'ENABLED'], rows));
      return 0;
    }
    case 'refresh': {
      const result = await request('POST', `/servers/${encodeURIComponent(args[0])}/refresh`);
      if (result.error !== null) return result.error;
      const s = result.body;
      const reasons = s.healthReasons?.length ? ` (${s.healthReasons.join(', ')})` : '';
      const detail = s.lastError ? `, last error: ${s.lastError}` : '';
      out(`${s.id}: health ${s.health}${reasons}, ${s.toolCount} tools${detail}`);
      return 0;
    }
    case 'pending-approvals': {
      const result = await request('GET', '/pending-approvals');
      if (result.error !== null) return result.error;
      const items = result.body.items;
      if (items.length === 0) {
        out('No capabilities are waiting for approval.');
        return 0;
      }
      out(formatTable(['CAPABILITY', 'STATUS', 'SERVER', 'TITLE'],
        items.map((i) => [i.id, i.status, i.serverId, i.title])));
      return 0;
    }
    case 'approve': {
      const result = await request('POST', `/capabilities/${encodeURIComponent(args[0])}/approve`);
      if (result.error !== null) return result.error;
      out(`approved ${result.body.id}`);
      return 0;
    }
    default:
      err(USAGE);
      return 2;
  }
}

const isMain = process.argv[1] !== undefined
  && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url;
if (isMain) {
  run(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
