import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import pino from 'pino';
import { pinoHttp } from 'pino-http';
import client from 'prom-client';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';

const PKG = JSON.parse(readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8'));

/** Normalise a base path: '' for root, otherwise '/x/y'. Same rules as the Tool Hub portal. */
export function normalizeBasePath(value) {
  const trimmed = String(value ?? '').trim().replace(/^\/+|\/+$/g, '');
  return trimmed ? `/${trimmed}` : '';
}

/**
 * Build the gateway Express app. Everything is mounted under BASE_PATH (no proxy prefix stripping needed).
 * Only AUTH_MODE=none is available in this phase.
 * @param {{ config: Readonly<import('./config.js').GatewayConfig>, env?: NodeJS.ProcessEnv, logger?: pino.Logger }} deps
 * @returns {import('express').Express}
 */
export function createApp({ config, env = process.env, logger = pino({ level: 'silent' }) }) {
  const authMode = env.AUTH_MODE || 'none';
  if (authMode !== 'none') {
    throw new Error(`AUTH_MODE=${authMode} is not supported yet; only "none" is available in this release`);
  }
  const basePath = normalizeBasePath(env.BASE_PATH);
  const metricsToken = env.METRICS_TOKEN || '';

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', true);
  app.use(pinoHttp({
    logger: logger.child({}, { redact: ['req.headers.authorization', 'req.headers.cookie', 'res.headers["set-cookie"]'] }),
    // Only the request line and status are logged; bodies and headers are never serialised.
    serializers: {
      req: (req) => ({ id: req.id, method: req.method, url: req.url }),
      res: (res) => ({ statusCode: res.statusCode }),
    },
  }));

  const registry = new client.Registry();
  client.collectDefaultMetrics({ register: registry });
  const requests = new client.Counter({
    name: 'gateway_http_requests_total', help: 'HTTP requests', labelNames: ['status'], registers: [registry],
  });
  app.use((_req, res, next) => {
    res.on('finish', () => requests.inc({ status: String(res.statusCode) }));
    next();
  });

  const mcpHandler = createMcpHandler(() => new McpServer({ name: 'toolhub-gateway', version: PKG.version }), {
    legacy: 'stateless',
    // SDK diagnostics are logged as fixed messages only, so no request content reaches the logs.
    logger: { debug: () => logger.debug('mcp sdk debug'), warn: () => logger.warn('mcp sdk warning') },
    onerror: (err) => logger.error({ err }, 'mcp handler error'),
  });
  const mcpNode = toNodeHandler(mcpHandler, { onerror: (err) => logger.error({ err }, 'mcp transport error') });

  const r = express.Router();
  r.use((_req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Referrer-Policy', 'no-referrer');
    next();
  });
  r.get('/health', (_req, res) => res.json({ status: 'ok' }));
  r.get('/metrics', async (req, res) => {
    const given = (req.headers.authorization || '').replace(/^Bearer /, '');
    const ok = metricsToken && given.length === metricsToken.length
      && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(metricsToken));
    if (!ok) return res.status(metricsToken ? 401 : 404).end();
    res.type(registry.contentType).send(await registry.metrics());
  });
  r.all('/mcp', async (req, res) => {
    await mcpNode(req, res);
  });

  app.use(basePath || '/', r);
  app.use((err, req, res, _next) => {
    req.log?.error({ err }, 'request failed');
    res.status(500).type('text').send('Internal error');
  });

  logger.info({ servers: config.servers.length, basePath }, 'gateway app created');
  return app;
}
