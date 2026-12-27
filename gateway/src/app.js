import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import pino from 'pino';
import { pinoHttp } from 'pino-http';
import client from 'prom-client';
import { createMcpHandler, createRequestStateCodec, McpServer } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createOAuthGate, getUser } from './auth/index.js';
import { createCatalogue } from './catalogue/index.js';
import { registerCapabilityTools, registerDirectTools, TOOLS_LIST_CACHE_HINT } from './catalogue/tools.js';
import { createAdminRouter } from './admin/api.js';
import { createInvoker, parseInvokeLimits } from './invoke.js';
import { createUserLimiter } from './limits.js';
import { createAccountRouter } from './account/index.js';
import { normalizeAccountPath } from './account/config.js';
import { createCipher, parseKeyRing } from './accounts/crypto.js';
import { createConnectedAccounts } from './accounts/service.js';
import { createHandoff } from './accounts/handoff.js';
import { createUserToolLists } from './userlists.js';
import { hasDirectServers } from './catalogue/direct.js';

const PKG = JSON.parse(readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8'));

/**
 * GATEWAY_LEGACY_URL_ELICITATION: `true` sends 2025-11-25 clients the -32042 URL-elicitation error for a
 * hand-off. Unset or `false` (the default) gives them an ordinary result. See src/accounts/responses.js.
 * @param {string | undefined} raw
 */
export function parseLegacyUrlElicitation(raw) {
  if (raw === undefined || raw === '' || raw === 'false') return false;
  if (raw === 'true') return true;
  throw new Error('Invalid gateway config: GATEWAY_LEGACY_URL_ELICITATION must be true or false');
}

/** Normalise a base path: '' for root, otherwise '/x/y'. Same rules as the Tool Hub portal. */
export function normalizeBasePath(value) {
  const trimmed = String(value ?? '').trim().replace(/^\/+|\/+$/g, '');
  return trimmed ? `/${trimmed}` : '';
}

/**
 * Build the gateway Express app. Everything is mounted under BASE_PATH (no proxy prefix stripping needed).
 *
 * AUTH_MODE=none (default) serves /mcp without authentication. AUTH_MODE=oauth makes the gateway an
 * OAuth protected resource: /mcp requires a Tunnus bearer token, and the RFC 9728 metadata document is
 * served at `<BASE_PATH>/.well-known/oauth-protected-resource/mcp`. See src/auth/index.js.
 *
 * @param {object} deps
 * @param {Readonly<import('./config.js').GatewayConfig>} deps.config
 * @param {NodeJS.ProcessEnv} [deps.env]
 * @param {pino.Logger} [deps.logger]
 * @param {object} [deps.authOptions]  Test seams for the OAuth gate (`now`, `jwksMinRefreshMs`,
 *   `groupCacheSeconds`, `fetchImpl`); see createOAuthGate.
 * @param {(server: import('@modelcontextprotocol/server').McpServer) => void} [deps.configureServer]
 *   Called once for each MCP server instance, to register extra tools. Tool callbacks get the request
 *   user from `getUser(ctx)` (src/auth/index.js).
 * @param {ReturnType<typeof import('./downstream/manager.js').createDownstreamManager>} [deps.manager]
 *   Downstream manager, used for readiness and the admin API. Optional, so tests can omit it.
 * @param {import('./catalogue/index.js').Catalogue} [deps.catalogue]
 *   Capability catalogue behind search_capabilities and describe_capability. Required with `manager`,
 *   because the caller must feed it from the manager's onToolsChanged. Without a manager it is built empty.
 * @param {import('./db/index.js').Database | null} [deps.db]
 *   Database handle when DATABASE_URL is set. Enables audit rows and, with the browser-login settings,
 *   the account pages and back-channel logout (src/account/index.js).
 *   Required when the config has providers, together with GATEWAY_TOKEN_KEYS and the browser login.
 * @returns {import('express').Express}
 */
export function createApp({
  config, env = process.env, logger = pino({ level: 'silent' }), authOptions, configureServer, manager, catalogue: suppliedCatalogue,
  db = null,
}) {
  const authMode = env.AUTH_MODE || 'none';
  if (authMode !== 'none' && authMode !== 'oauth') {
    throw new Error(`AUTH_MODE=${authMode} is not supported; use "none" or "oauth"`);
  }
  const basePath = normalizeBasePath(env.BASE_PATH);
  // Browser-facing routes live under BASE_PATH + GATEWAY_ACCOUNT_PATH (empty by default). Throws when malformed.
  const accountPath = normalizeAccountPath(env.GATEWAY_ACCOUNT_PATH);
  const gate = authMode === 'oauth'
    ? createOAuthGate({ env, basePath, logger, options: authOptions })
    : null;
  const metricsToken = env.METRICS_TOKEN || '';
  if (manager && !suppliedCatalogue) {
    // Without the catalogue the manager's tool changes would go nowhere, so the caller must wire it.
    throw new Error('createApp: pass the catalogue that is fed by this manager\'s onToolsChanged');
  }
  const catalogue = suppliedCatalogue ?? createCatalogue({
    config,
    logger,
    isAvailable: (serverId) => {
      const perUser = config.servers.find((s) => s.id === serverId && s.toolList === 'user');
      if (perUser) return perUser.enabled;
      return Boolean(manager?.getTools(serverId)?.available);
    },
  });
  const adminToken = env.GATEWAY_ADMIN_TOKEN || '';
  const legacyUrlElicitation = parseLegacyUrlElicitation(env.GATEWAY_LEGACY_URL_ELICITATION);
  // Connected accounts (phase 8): only with providers configured. Everything they need is checked here,
  // so a missing setting stops the process at startup rather than failing on the first connect.
  let connections = null;
  let handoff = null;
  if (config.providers.length > 0) {
    if (!db) throw new Error('providers need DATABASE_URL: connected accounts are stored in the database');
    if (!env.GATEWAY_TOKEN_KEYS) throw new Error('providers need GATEWAY_TOKEN_KEYS (see gateway/README.md, "Connected accounts")');
    const cipher = createCipher(parseKeyRing(env.GATEWAY_TOKEN_KEYS));
    if (!env.OIDC_REDIRECT_URI) {
      throw new Error('connected accounts need the browser login settings (SESSION_SECRET, OIDC_ISSUER, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET, OIDC_REDIRECT_URI)');
    }
    let publicOrigin;
    try {
      publicOrigin = new URL(env.OIDC_REDIRECT_URI).origin;
    } catch {
      throw new Error('OIDC_REDIRECT_URI is not a valid URL');
    }
    if (!env.GATEWAY_PUBLIC_URL) throw new Error('connected accounts need GATEWAY_PUBLIC_URL');
    const publicBase = env.GATEWAY_PUBLIC_URL.replace(/\/+$/, '');
    connections = createConnectedAccounts({ db, providers: config.providers, cipher, env, publicOrigin, basePath: `${basePath}${accountPath}`, logger });
    // Connect links are GATEWAY_PUBLIC_URL (which carries BASE_PATH) plus the account path.
    handoff = createHandoff({ db, connections, publicBase: `${publicBase}${accountPath}` });
  }
  // Per-user tool lists (toolList 'user'): their cache is dropped whenever the user's connection goes away.
  let userLists = null;
  if (connections && config.servers.some((server) => server.toolList === 'user')) {
    userLists = createUserToolLists({ config, catalogue, manager, connections, logger });
    const disconnect = connections.disconnect;
    connections.disconnect = async (args) => {
      const result = await disconnect(args);
      userLists.dropUser(args.sub);
      return result;
    };
    const suspend = connections.suspendSubject;
    connections.suspendSubject = async (sub) => {
      const result = await suspend(sub);
      userLists.dropUser(sub);
      return result;
    };
  }
  if (config.servers.some((server) => server.auth.mode === 'user') && !connections) {
    throw new Error('servers with auth mode "user" need connected accounts (providers and DATABASE_URL)');
  }
  // The requestState codec (docs/mcp-gateway-plan.md protocol baseline): signed, not encrypted, and it carries
  // only the pending connection id and the capability id. Without a secret, 2026 hand-offs carry no requestState.
  const codec = env.GATEWAY_STATE_SECRET
    ? createRequestStateCodec({ key: env.GATEWAY_STATE_SECRET, ttlSeconds: 600 })
    : null;
  const accountTools = { connections, handoff, codec, legacyUrlElicitation, userLists };
  // Built once per app, not per MCP server instance: the per-user limits must be shared across requests.
  const invoker = createInvoker({
    catalogue,
    manager,
    config,
    logger,
    limiter: createUserLimiter(parseInvokeLimits(env)),
    auditStore: db?.audit,
    connections,
    handoff,
  });

  const app = express();
  app.disable('x-powered-by');
  if (connections) app.locals.connectedAccounts = connections;
  app.set('trust proxy', true);
  app.use(pinoHttp({
    logger: logger.child({}, { redact: ['req.headers.authorization', 'req.headers.cookie', 'res.headers["set-cookie"]'] }),
    // Only the request method, path (no query string) and status are logged; bodies and headers never are.
    serializers: {
      // The path only: a query string can carry an authorization code or state (/auth/callback).
      req: (req) => ({ id: req.id, method: req.method, url: String(req.url).split('?')[0] }),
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

  // Direct-mode warnings are logged once per skipped capability, not once per request.
  const warnedSkips = new Set();
  const onSkip = (skip) => {
    const key = `${skip.capability}|${skip.reason}`;
    if (warnedSkips.has(key)) return;
    warnedSkips.add(key);
    logger.warn({ capability: skip.capability, name: skip.name, reason: skip.reason }, 'direct tool skipped');
  };
  // A fresh server per request, so the tool list can depend on the caller. The caller's user comes
  // from the transport's authInfo (set by the auth gate); without AUTH_MODE=oauth there is no user.
  const mcpHandler = createMcpHandler(async (ctx) => {
    const user = getUser({ authInfo: ctx.authInfo });
    const server = new McpServer(
      { name: 'toolhub-gateway', version: PKG.version },
      {
        cacheHints: TOOLS_LIST_CACHE_HINT,
        // The SDK checks the requestState of a retried call with this before the handler runs.
        ...(codec ? { requestState: { verify: codec.verify } } : {}),
      },
    );
    registerCapabilityTools(server, { catalogue, invoker, accounts: accountTools });
    // Direct tools have no account argument, but their readiness and account choice need the user's accounts.
    await accountTools.userLists?.ensure(user);
    const accountRows = connections && user && hasDirectServers(config) ? await connections.listForUser(user.sub) : [];
    registerDirectTools(server, {
      catalogue, invoker, config, user, accounts: accountTools, accountRows, onSkip,
    });
    configureServer?.(server);
    return server;
  }, {
    legacy: 'stateless',
    // SDK diagnostics are logged as fixed messages only, so no request content reaches the logs.
    logger: { debug: () => logger.debug('mcp sdk debug'), warn: () => logger.warn('mcp sdk warning') },
    onerror: (err) => logger.error({ err }, 'mcp handler error'),
  });
  const mcpNode = toNodeHandler(mcpHandler, { onerror: (err) => logger.error({ err }, 'mcp transport error') });
  // Any catalogue change (discovery, approval) reaches every open subscriptions/listen stream as
  // notifications/tools/list_changed. The notice carries no data, so clients simply list again.
  if (typeof catalogue.onChange === 'function') {
    catalogue.onChange(() => mcpHandler.notify.toolsChanged());
  }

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
  // The admin API does not exist at all unless GATEWAY_ADMIN_TOKEN is set (its routes then 404).
  if (adminToken) {
    r.use('/admin', createAdminRouter({ token: adminToken, manager, catalogue, logger }));
  }
  // Browser login and account pages: only with DATABASE_URL and the browser-login settings.
  const account = createAccountRouter({
    env, basePath, accountPath, db, logger, forgetSubject: gate ? gate.forgetSubject : () => 0, connections, handoff,
  });
  if (account) r.use(accountPath || '/', account);
  if (gate) {
    r.get(gate.metadataRoutePath, gate.metadataHandler);
    // requireAuth sets req.auth; toNodeHandler forwards it to the MCP handler as authInfo.
    r.all('/mcp', gate.requireAuth, async (req, res) => {
      await mcpNode(req, res);
    });
  } else {
    r.all('/mcp', async (req, res) => {
      await mcpNode(req, res);
    });
  }

  if (gate) {
    app.get('/.well-known/oauth-protected-resource/mcp', gate.metadataHandler);
    if (basePath) {
      app.get(`/.well-known/oauth-protected-resource${basePath}/mcp`, gate.metadataHandler);
    }
  }
  app.use(basePath || '/', r);
  app.use((err, req, res, _next) => {
    req.log?.error({ err }, 'request failed');
    res.status(500).type('text').send('Internal error');
  });

  logger.info({ servers: config.servers.length, basePath, authMode }, 'gateway app created');
  return app;
}
