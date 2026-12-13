import pino from 'pino';
import { loadConfig } from './config.js';
import { createApp } from './app.js';
import { createCatalogue } from './catalogue/index.js';
import { createDownstreamManager } from './downstream/manager.js';

const env = process.env;
const logger = pino({ level: env.LOG_LEVEL || 'info' });

async function main() {
  const config = await loadConfig(env);

  // The catalogue and manager refer to each other: the manager reports tool changes into the
  // catalogue, and the catalogue asks the manager whether a server is reachable.
  /** @type {ReturnType<typeof createDownstreamManager>} */
  let manager;
  const catalogue = createCatalogue({
    config,
    logger,
    isAvailable: (serverId) => Boolean(manager?.getTools(serverId)?.available),
  });
  manager = createDownstreamManager({
    config,
    env,
    logger,
    onToolsChanged: (serverId, tools) => catalogue.ingest(serverId, tools),
  });

  const app = createApp({ config, env, logger, manager, catalogue });
  const port = Number(env.PORT || 3000);
  const server = app.listen(port, () => logger.info({ port }, 'gateway listening'));

  // Discovery runs in the background so a slow downstream server cannot delay the listener.
  manager.start().catch((err) => logger.error({ err: String(err?.message ?? err) }, 'downstream start failed'));

  let stopping = false;
  process.on('SIGTERM', () => {
    if (stopping) return;
    stopping = true;
    logger.info('shutting down');
    server.close();
    manager.stop().finally(() => process.exit(0));
  });
}

main().catch((err) => {
  logger.fatal({ err }, 'startup failed');
  process.exit(1);
});
