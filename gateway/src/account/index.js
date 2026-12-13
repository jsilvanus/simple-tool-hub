// Browser login and account pages: /account, /auth/login, /auth/callback, /auth/logout and the
// back-channel logout endpoint. Mounted under BASE_PATH only when browserLoginConfig() is enabled.
// See docs/mcp-gateway-plan.md sections 6 and 11.
import express from 'express';
import { AuthError } from '../auth/errors.js';
import { createIssuerClient } from '../auth/issuer.js';
import { processLogoutToken } from '../auth/backchannel.js';
import { createBrowserOidc, randomCodeVerifier, randomNonce, randomState } from '../auth/browser-oidc.js';
import { cookie, derive, matchesDerived, parseCookies, sign, verify } from '../auth/session.js';
import { newSessionId } from '../db/stores.js';
import { browserLoginConfig } from './config.js';
import { PAGE_HEADERS, accountPage, messagePage, signedOutPage } from './pages.js';

export const SESSION_COOKIE = 'gw_session';
export const LOGIN_COOKIE = 'gw_login';
const SESSION_TTL_SECONDS = 8 * 3600;
const LOGIN_TTL_SECONDS = 600;

/**
 * Builds the account router, or returns null when the browser login is not configured.
 *
 * @param {{
 *   env: NodeJS.ProcessEnv,
 *   basePath: string,
 *   db: import('../db/index.js').Database | null,
 *   logger: { info: Function, warn: Function },
 *   forgetSubject: (sub: string) => number,
 *   now?: () => number,
 * }} deps
 * @returns {import('express').Router | null}
 */
export function createAccountRouter({ env, basePath, db, logger, forgetSubject, now = () => Date.now() }) {
  const config = browserLoginConfig(env, { basePath, hasDatabase: Boolean(db), logger });
  if (!config || !db) return null;

  const secret = config.sessionSecret;
  const cookieOpts = { path: basePath || '/', secure: config.secure };
  const oidc = createBrowserOidc({
    issuer: config.issuer,
    clientId: config.clientId,
    clientSecret: config.clientSecret,
    redirectUri: config.redirectUri,
  });
  // Back-channel tokens are checked against the same JWKS rules as access tokens. This client keeps its
  // own key cache; group lookups live in the MCP gate and are dropped through forgetSubject.
  const issuerClient = createIssuerClient({ issuer: config.issuer, now });

  const r = express.Router();
  // Scoped to the account paths: this router is mounted on the whole app, and /mcp must not get these.
  r.use(['/account', '/auth'], (_req, res, next) => {
    for (const [name, value] of Object.entries(PAGE_HEADERS)) res.set(name, value);
    next();
  });

  /** The live session for this request, or null. A session cookie that no longer maps to a session is cleared. */
  async function currentSession(req) {
    const payload = verify(parseCookies(req.headers.cookie)[SESSION_COOKIE], secret);
    if (!payload || payload.purpose !== 'session' || typeof payload.sid !== 'string') return null;
    const row = await db.sessions.find(payload.sid);
    if (!row || row.state !== 'active') return null;
    return { sid: payload.sid, sub: row.sub, email: row.email };
  }

  r.get('/account', async (req, res) => {
    const session = await currentSession(req);
    if (!session) {
      res.type('html').send(signedOutPage({ basePath }));
      return;
    }
    res.type('html').send(accountPage({
      basePath,
      email: session.email,
      csrf: derive(secret, 'csrf', session.sid),
    }));
  });

  r.get('/auth/login', async (_req, res) => {
    const flow = { purpose: 'login', state: randomState(), nonce: randomNonce(), codeVerifier: randomCodeVerifier() };
    const url = await oidc.authorizationUrl(flow);
    res.append('Set-Cookie', cookie(LOGIN_COOKIE, sign(flow, secret, LOGIN_TTL_SECONDS), { ...cookieOpts, maxAge: LOGIN_TTL_SECONDS }));
    res.redirect(url);
  });

  r.get('/auth/callback', async (req, res) => {
    const flow = verify(parseCookies(req.headers.cookie)[LOGIN_COOKIE], secret);
    res.append('Set-Cookie', cookie(LOGIN_COOKIE, '', { ...cookieOpts, maxAge: 0 }));
    if (!flow || flow.purpose !== 'login') {
      res.status(400).type('html').send(messagePage({ title: 'Sign-in expired', text: 'Please start the sign-in again.', basePath }));
      return;
    }
    const current = new URL(config.redirectUri);
    current.search = new URL(req.originalUrl, 'http://placeholder').search;
    let claims;
    try {
      claims = await oidc.callback(current, { state: flow.state, nonce: flow.nonce, codeVerifier: flow.codeVerifier });
    } catch (err) {
      // The error class is logged; provider responses and codes are not.
      logger.warn({ errorClass: /** @type {any} */ (err)?.code ?? 'sign_in_failed' }, 'browser sign-in failed');
      res.status(400).type('html').send(messagePage({ title: 'Sign-in failed', text: 'The sign-in could not be completed.', basePath }));
      return;
    }
    if (typeof claims.sub !== 'string' || claims.sub === '') {
      res.status(400).type('html').send(messagePage({ title: 'Sign-in failed', text: 'The sign-in could not be completed.', basePath }));
      return;
    }
    const email = typeof claims.email === 'string' ? claims.email : null;
    const user = await db.users.upsertSignIn(claims.sub, email);
    if (user.state !== 'active') {
      res.status(403).type('html').send(messagePage({ title: 'Account not active', text: 'This account cannot use the gateway.', basePath }));
      return;
    }
    const sid = newSessionId();
    await db.sessions.create({ sid, sub: claims.sub, expiresAt: new Date(now() + SESSION_TTL_SECONDS * 1000) });
    res.append('Set-Cookie', cookie(SESSION_COOKIE, sign({ purpose: 'session', sid }, secret, SESSION_TTL_SECONDS), { ...cookieOpts, maxAge: SESSION_TTL_SECONDS }));
    logger.info('browser sign-in');
    res.redirect(`${basePath}/account`);
  });

  r.post('/auth/logout', express.urlencoded({ extended: false, limit: '4kb' }), async (req, res) => {
    const session = await currentSession(req);
    if (session) {
      // SameSite=Lax already stops cross-site POSTs; the token makes the check explicit.
      if (!matchesDerived(secret, 'csrf', session.sid, req.body?.csrf)) {
        res.status(403).type('html').send(messagePage({ title: 'Request not accepted', text: 'Reload the account page and try again.', basePath }));
        return;
      }
      await db.sessions.remove(session.sid);
    }
    res.append('Set-Cookie', cookie(SESSION_COOKIE, '', { ...cookieOpts, maxAge: 0 }));
    res.redirect(303, `${basePath}/account`);
  });

  r.post('/auth/backchannel-logout', express.urlencoded({ extended: false, limit: '16kb' }), async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const { revoked } = await processLogoutToken({
        token: req.body?.logout_token,
        issuer: config.issuer,
        audience: config.clientId,
        getKeys: issuerClient.getKeys,
        now: now(),
        jtis: db.jtis,
        revokeSessions: db.sessions.revokeSubject,
        forgetSubject,
      });
      logger.info({ revoked }, 'back-channel logout applied');
      res.status(200).end();
    } catch (err) {
      if (err instanceof AuthError && err.code === 'unavailable') {
        logger.warn({ reason: err.message }, 'back-channel logout unavailable');
        res.status(503).end();
        return;
      }
      if (err instanceof AuthError) {
        logger.info({ reason: err.message }, 'back-channel logout rejected');
        res.status(400).type('text').send('invalid logout token');
        return;
      }
      throw err;
    }
  });

  return r;
}
