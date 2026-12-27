import pino from 'pino';
import { loadConfig } from './config.js';
import { createApp } from './app.js';
import { createCatalogue } from './catalogue/index.js';
import { createDownstreamManager } from './downstream/manager.js';
import { createDiscoverySync, parseDiscoveryRefreshMs } from './discovery.js';
import { openDatabase } from './db/index.js';
import { parseRetentionDays, startPurgeJob } from './db/retention.js';

const env = process.env;
const logger = pino({ level: env.LOG_LEVEL || 'info' });

async function main() {
  const config = await loadConfig(env);
  // Validated before anything listens, so a bad value stops the process at startup.
  const retentionDays = parseRetentionDays(env);
  const discoveryRefreshMs = parseDiscoveryRefreshMs(env.DISCOVERY_REFRESH_MS);
  if (config.providers.length > 0 && !env.DATABASE_URL) {
    throw new Error('providers need DATABASE_URL: connected accounts are stored in the database');
  }
  // The database is optional: without DATABASE_URL the pins are in memory and audit goes to stdout only.
  const db = env.DATABASE_URL ? await openDatabase({ url: env.DATABASE_URL }) : null;
  if (db) logger.info({ migrationsApplied: db.applied.length }, 'database ready');

  // The catalogue and manager refer to each other: the manager reports tool changes into the
  // catalogue, and the catalogue asks the manager whether a server is reachable.
  /** @type {ReturnType<typeof createDownstreamManager>} */
  let manager;
  const catalogue = createCatalogue({
    config,
    logger,
    // A per-user server has no shared discovery; it is reachable when enabled, and each user's list is read on demand.
    isAvailable: (serverId) => {
      const perUser = config.servers.find((s) => s.id === serverId && s.toolList === 'user');
      if (perUser) return perUser.enabled;
      return Boolean(manager?.getTools(serverId)?.available);
    },
    pinStore: db?.pins,
  });
  // Pins are loaded before the first request or discovery, so approvals survive a restart.
  await catalogue.load();
  manager = createDownstreamManager({
    config,
    env,
    logger,
    onToolsChanged: (serverId, tools) => catalogue.ingest(serverId, tools),
  });

  const app = createApp({ config, env, logger, manager, catalogue, db });
  const port = Number(env.PORT || 3000);
  const server = app.listen(port, () => logger.info({ port }, 'gateway listening'));
  const purge = db ? startPurgeJob({ pool: db.pool, retentionDays, logger }) : null;

  // Discovery runs in the background so a slow downstream server cannot delay the listener.
  manager.start().catch((err) => logger.error({ err: String(err?.message ?? err) }, 'downstream start failed'));

  let activeDiscoveredIds = new Set();
  const discovery = config.discoveries.length > 0
    ? createDiscoverySync({
      discoveries: config.discoveries,
      staticServerIds: new Set(config.servers.map((s) => s.id)),
      staticTransportUrls: config.servers.map((s) => s.transport.url),
      env,
      logger,
      refreshIntervalMs: discoveryRefreshMs,
      onSync: async (servers) => {
        const nextIds = new Set(servers.map((s) => s.id));
        for (const oldId of activeDiscoveredIds) {
          if (!nextIds.has(oldId)) catalogue.removeServer(oldId);
        }
        for (const s of servers) catalogue.upsertServer(s);
        activeDiscoveredIds = nextIds;
        await manager.syncDiscoveredServers(servers);
      },
    })
    : null;
  discovery?.start().catch((err) => logger.error({ err: String(err?.message ?? err) }, 'tunnus discovery start failed'));

  let stopping = false;
  process.on('SIGTERM', () => {
    if (stopping) return;
    stopping = true;
    logger.info('shutting down');
    server.close();
    purge?.stop();
    Promise.resolve(discovery?.stop())
      .then(() => manager.stop())
      .then(() => catalogue.flush())
      .then(() => db?.close())
      .catch((err) => logger.error({ err: String(err?.message ?? err) }, 'shutdown error'))
      .finally(() => process.exit(0));
  });
}

main().catch((err) => {
  logger.fatal({ err }, 'startup failed');
  process.exit(1);
});
