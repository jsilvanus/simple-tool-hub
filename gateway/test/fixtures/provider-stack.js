/**
 * Test helper: one capability-provider fixture behind a real downstream manager and catalogue,
 * wired the way src/server.js wires them, with the invoker and a log collector. Used by the
 * catalogue, invoke and e2e tests. Not a server fixture itself.
 */
import pino from 'pino';
import { validateConfig } from '../../src/config.js';
import { createCatalogue } from '../../src/catalogue/index.js';
import { createDownstreamManager } from '../../src/downstream/manager.js';
import { createInvoker, parseInvokeLimits } from '../../src/invoke.js';
import { createUserLimiter } from '../../src/limits.js';
import { startProviderServer } from './provider-server.js';

export const PROVIDER_ENV = { GATEWAY_ALLOW_INSECURE_DOWNSTREAM: 'true' };

/**
 * @param {{ fixture?: object, server?: object, env?: Record<string, string>, extraServers?: object[] }} [options]
 *   `fixture` goes to startProviderServer; `server` overrides the provider's config entry (id `prov`).
 */
export async function startProviderStack({ fixture = {}, server = {}, env = {}, extraServers = [] } = {}) {
  const fx = await startProviderServer(fixture);
  const logs = [];
  const logger = pino({ level: 'info' }, { write: (line) => { logs.push(line); } });
  const config = validateConfig({
    servers: [
      { id: 'prov', title: 'Provider', transport: { type: 'http', url: fx.url }, capabilityProvider: true, ...server },
      ...extraServers,
    ],
  }, { env: PROVIDER_ENV });
  /** @type {ReturnType<typeof createDownstreamManager>} */
  let manager;
  const catalogue = createCatalogue({ config, logger, isAvailable: (id) => Boolean(manager?.getTools(id)?.available) });
  manager = createDownstreamManager({
    config,
    env: { ...PROVIDER_ENV, ...env },
    logger,
    backoffBaseMs: 50,
    backoffCapMs: 400,
    onToolsChanged: (id, tools) => catalogue.ingest(id, tools),
  });
  await manager.start();
  const invoker = createInvoker({
    catalogue,
    manager,
    config,
    logger,
    limiter: createUserLimiter(parseInvokeLimits({ ...env })),
  });
  return {
    fx,
    config,
    manager,
    catalogue,
    invoker,
    logs,
    /** The audit records written so far. */
    audit() {
      return logs.map((line) => JSON.parse(line)).filter((entry) => entry.audit === 'invoke');
    },
    async stop() {
      await manager.stop();
      await fx.stop();
    },
  };
}
