import pino from 'pino';
import { loadConfig } from './config.js';
import { createApp } from './app.js';

const env = process.env;
const logger = pino({ level: env.LOG_LEVEL || 'info' });

async function main() {
  const config = await loadConfig(env);
  const app = createApp({ config, env, logger });
  const port = Number(env.PORT || 3000);
  app.listen(port, () => logger.info({ port }, 'gateway listening'));
}

main().catch((err) => {
  logger.fatal({ err }, 'startup failed');
  process.exit(1);
});
