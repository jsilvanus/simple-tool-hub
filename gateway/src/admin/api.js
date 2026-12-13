// Admin HTTP API for the gateway-admin CLI. Mounted under BASE_PATH/admin only when
// GATEWAY_ADMIN_TOKEN is set (otherwise the routes do not exist and answer 404).
// Every route needs `Authorization: Bearer <GATEWAY_ADMIN_TOKEN>`. See README "Admin CLI".
import crypto from 'node:crypto';
import express from 'express';

/** Compares two strings in constant time. Both are hashed first, so the length does not leak. @param {string} given @param {string} expected */
export function tokenMatches(given, expected) {
  const a = crypto.createHash('sha256').update(given, 'utf8').digest();
  const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

/**
 * @param {{
 *   token: string,
 *   manager?: ReturnType<typeof import('../downstream/manager.js').createDownstreamManager>,
 *   catalogue: import('../catalogue/index.js').Catalogue,
 *   logger: { info: Function, warn: Function },
 * }} deps
 * @returns {import('express').Router}
 */
export function createAdminRouter({ token, manager, catalogue, logger }) {
  const router = express.Router();

  router.use((req, res, next) => {
    const match = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '');
    if (!match || !tokenMatches(match[1], token)) {
      res.set('WWW-Authenticate', 'Bearer');
      res.status(401).type('text').send('Unauthorized');
      return;
    }
    next();
  });

  router.get('/servers', (_req, res) => {
    const pending = catalogue.pendingApprovals();
    const servers = (manager?.listStatus() ?? []).map((s) => ({
      id: s.id,
      title: s.title,
      enabled: s.enabled,
      health: s.health,
      healthReasons: s.healthReasons,
      available: s.available,
      toolCount: s.toolCount,
      lastError: s.lastError,
      lastSuccessAt: s.lastSuccessAt,
      pendingApprovals: pending.filter((p) => p.serverId === s.id).length,
    }));
    res.json({ servers });
  });

  router.post('/servers/:id/refresh', async (req, res) => {
    if (!manager) {
      res.status(404).json({ error: 'unknown server' });
      return;
    }
    try {
      const s = await manager.discover(req.params.id);
      logger.info({ serverId: s.id, health: s.health }, 'admin refreshed server');
      res.json({
        id: s.id, health: s.health, healthReasons: s.healthReasons, available: s.available, toolCount: s.toolCount, lastError: s.lastError,
      });
    } catch {
      res.status(404).json({ error: 'unknown server' });
    }
  });

  router.get('/pending-approvals', (_req, res) => {
    res.json({ items: catalogue.pendingApprovals() });
  });

  router.post('/capabilities/:id/approve', (req, res) => {
    const result = catalogue.approve(req.params.id);
    if (!result) {
      res.status(404).json({ error: 'unknown capability' });
      return;
    }
    res.json(result);
  });

  return router;
}
