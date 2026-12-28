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
import { AccountError } from '../accounts/errors.js';
import { browserLoginConfig } from './config.js';
import { PAGE_HEADERS, accountPage, accountPageHeaders, connectConfirmPage, messagePage, signedOutPage } from './pages.js';
import { aiVisibleAccounts } from '../accounts/readiness.js';

/**
 * The account rows for the account page, each marked when it is an agent account, and when the AI does not
 * use it because an agent is connected to the same service (see accounts/readiness.js).
 * @param {Array<{ id: string, providerId: string, label: string, state: string, isDefault: boolean, isAgent?: boolean }>} accounts
 */
function markAiUse(accounts) {
  const visible = new Set(aiVisibleAccounts(accounts).map((a) => a.id));
  return accounts.map((a) => ({
    id: a.id,
    providerId: a.providerId,
    label: a.label,
    state: a.state,
    isDefault: a.isDefault,
    isAgent: a.isAgent === true,
    aiHidden: a.isAgent !== true && !visible.has(a.id),
  }));
}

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
 *   accountPath?: string,
 *   db: import('../db/index.js').Database | null,
 *   logger: { info: Function, warn: Function, error: Function },
 *   forgetSubject: (sub: string) => number,
 *   connections?: ReturnType<typeof import('../accounts/service.js').createConnectedAccounts> | null,
 *   handoff?: ReturnType<typeof import('../accounts/handoff.js').createHandoff> | null,
 *   now?: () => number,
 * }} deps
 * @returns {import('express').Router | null}
 */
export function createAccountRouter({ env, basePath: gatewayBasePath, accountPath = '', db, logger, forgetSubject, connections = null, handoff = null, now = () => Date.now() }) {
  // Every browser-facing path lives under BASE_PATH + GATEWAY_ACCOUNT_PATH. The router itself is mounted there
  // (src/app.js), so its own routes stay relative; `basePath` below is only used to build links, redirects,
  // form actions, cookie paths and the redirect URI check.
  const basePath = `${gatewayBasePath}${accountPath}`;
  const config = browserLoginConfig(env, { basePath, hasDatabase: Boolean(db), logger });
  if (!config || !db) {
    if (connections) throw new Error('connected accounts need the browser login settings (SESSION_SECRET, OIDC_ISSUER, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET, OIDC_REDIRECT_URI)');
    return null;
  }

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

  /** @param {import('express').Response} res @param {number} status @param {{ title: string, text: string }} page */
  const sendMessage = (res, status, { title, text }) => {
    res.status(status).type('html').send(messagePage({ title, text, basePath }));
  };

  /** A connect link that cannot be used: the answer depends on why (see handoff.inspect). */
  const sendLinkState = (res, status) => {
    if (status === 'other_user') {
      return sendMessage(res, 403, { title: 'Not your link', text: 'This connect link was made for another gateway user. Sign in as the user who asked for it.' });
    }
    if (status === 'gone') {
      return sendMessage(res, 410, { title: 'Link no longer valid', text: 'This connect link has expired or was already used. Ask your AI client to start again.' });
    }
    return sendMessage(res, 404, { title: 'Not found', text: 'This connect link is not valid.' });
  };

  /** Where sign-in may send the browser next: a connect link of this gateway, and nothing else. */
  const connectNextRe = new RegExp(`^${basePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/account/connect/[a-z0-9-]+\\?pending=[0-9a-fA-F-]{36}$`);
  /** @param {unknown} value */
  const isConnectNext = (value) => typeof value === 'string' && connectNextRe.test(value);

  r.get('/account', async (req, res) => {
    const session = await currentSession(req);
    if (!session) {
      res.type('html').send(signedOutPage({ basePath }));
      return;
    }
    const providers = connections ? connections.providerList() : [];
    const accounts = connections ? await connections.listForUser(session.sub) : [];
    // The account page is the only page that submits to providers (the connect forms), so it alone
    // lists their origins in form-action.
    res.set(accountPageHeaders(connections ? await connections.formOrigins() : []));
    res.type('html').send(accountPage({
      basePath,
      email: session.email,
      csrf: derive(secret, 'csrf', session.sid),
      providers,
      accounts: markAiUse(accounts),
    }));
  });

  // Connected accounts. Each POST needs a signed-in session and the page's CSRF token.
  const form = express.urlencoded({ extended: false, limit: '4kb' });

  // A connect link from the hand-off (GET shows it, POST confirms it). The link is single use and only the user
  // it was made for can open it: a signed-in user with another sub gets 403 and nothing is claimed.
  r.get('/account/connect/:provider', async (req, res) => {
    const providerId = req.params.provider;
    const pendingId = typeof req.query.pending === 'string' ? req.query.pending : '';
    if (!handoff || !connections || !connections.hasProvider(providerId) || pendingId === '') {
      return sendMessage(res, 404, { title: 'Not found', text: 'This connect link is not valid.' });
    }
    const session = await currentSession(req);
    if (!session) {
      const next = `${basePath}/account/connect/${providerId}?pending=${pendingId}`;
      res.type('html').send(signedOutPage({ basePath, next: isConnectNext(next) ? next : null }));
      return;
    }
    const state = await handoff.inspect(pendingId, { sub: session.sub, providerId });
    if (state.status !== 'open') return sendLinkState(res, state.status);
    const providerTitle = connections.providerList().find((p) => p.id === providerId)?.title ?? providerId;
    res.set(accountPageHeaders(await connections.formOrigins()));
    res.type('html').send(connectConfirmPage({
      basePath,
      providerId,
      providerTitle,
      pendingId,
      csrf: derive(secret, 'csrf', session.sid),
      email: session.email,
      expiresAt: state.expiresAt,
    }));
  });

  r.post('/account/connect/:provider', form, async (req, res) => {
    const session = await currentSession(req);
    if (!session) return sendMessage(res, 401, { title: 'Sign in first', text: 'Sign in to the gateway, then try again.' });
    if (!matchesDerived(secret, 'csrf', session.sid, req.body?.csrf)) {
      return sendMessage(res, 403, { title: 'Request not accepted', text: 'Reload the account page and try again.' });
    }
    if (!connections || !connections.hasProvider(req.params.provider)) {
      return sendMessage(res, 404, { title: 'Unknown service', text: 'That service cannot be connected.' });
    }
    let pendingId = null;
    if (req.body?.pending !== undefined) {
      if (typeof req.body.pending !== 'string' || !handoff) return sendLinkState(res, 'not_found');
      pendingId = req.body.pending;
      const claim = await handoff.claim(pendingId, { sub: session.sub, providerId: req.params.provider });
      if (claim.status !== 'claimed') return sendLinkState(res, claim.status);
    }
    try {
      const { url } = await connections.beginConnect({
        sub: session.sub, sessionId: session.sid, providerId: req.params.provider, pendingId,
      });
      res.redirect(303, url);
    } catch (err) {
      if (err instanceof AccountError && err.code === 'provider_unavailable') {
        return sendMessage(res, 503, { title: 'Service unavailable', text: 'The service cannot be reached right now. Try again later.' });
      }
      throw err;
    }
  });

  r.get('/account/callback/:provider', async (req, res) => {
    const session = await currentSession(req);
    if (!session) return sendMessage(res, 401, { title: 'Sign in first', text: 'Sign in to the gateway, then try again.' });
    const providerId = req.params.provider;
    if (!connections || !connections.hasProvider(providerId)) {
      return sendMessage(res, 404, { title: 'Unknown service', text: 'That service cannot be connected.' });
    }
    // The callback as the provider redirected to it: the registered redirect URI plus the query.
    const currentUrl = new URL(connections.redirectUriFor(providerId));
    currentUrl.search = new URL(req.originalUrl, 'http://placeholder').search;
    try {
      const { accountId, reconnected, pendingId } = await connections.completeConnect({
        sub: session.sub, sessionId: session.sid, providerId, currentUrl,
      });
      logger.info({ providerId, accountId, reconnected, handoff: pendingId !== null }, 'connected account saved');
      if (pendingId) {
        // Connected for an AI client's request: the client calls again, and finds the account.
        res.type('html').send(messagePage({
          title: 'Account connected',
          text: 'The account is connected. Return to your AI client and call the capability again.',
          basePath,
        }));
        return;
      }
      res.redirect(`${basePath}/account`);
    } catch (err) {
      if (err instanceof AccountError) {
        logger.warn({ providerId, errorClass: err.code }, 'connection not completed');
        return sendMessage(res, 400, {
          title: 'Connection not completed',
          text: 'The connection could not be completed. Start it again from the account page.',
        });
      }
      throw err;
    }
  });

  r.post('/account/accounts/:id/default', form, async (req, res) => {
    const session = await currentSession(req);
    if (!session) return sendMessage(res, 401, { title: 'Sign in first', text: 'Sign in to the gateway, then try again.' });
    if (!matchesDerived(secret, 'csrf', session.sid, req.body?.csrf)) {
      return sendMessage(res, 403, { title: 'Request not accepted', text: 'Reload the account page and try again.' });
    }
    try {
      if (!connections) throw new AccountError('not_found');
      await connections.setDefault({ sub: session.sub, accountId: req.params.id });
    } catch (err) {
      if (err instanceof AccountError && err.code === 'not_found') {
        return sendMessage(res, 404, { title: 'Not found', text: 'That account is not connected to your user.' });
      }
      throw err;
    }
    res.redirect(303, `${basePath}/account`);
  });

  r.post('/account/accounts/:id/disconnect', form, async (req, res) => {
    const session = await currentSession(req);
    if (!session) return sendMessage(res, 401, { title: 'Sign in first', text: 'Sign in to the gateway, then try again.' });
    if (!matchesDerived(secret, 'csrf', session.sid, req.body?.csrf)) {
      return sendMessage(res, 403, { title: 'Request not accepted', text: 'Reload the account page and try again.' });
    }
    try {
      if (!connections) throw new AccountError('not_found');
      await connections.disconnect({ sub: session.sub, accountId: req.params.id });
    } catch (err) {
      if (err instanceof AccountError && err.code === 'not_found') {
        return sendMessage(res, 404, { title: 'Not found', text: 'That account is not connected to your user.' });
      }
      throw err;
    }
    res.redirect(303, `${basePath}/account`);
  });

  r.get('/auth/login', async (req, res) => {
    // A connect link sends the browser through sign-in and back to the link (`next`, validated, signed in the cookie).
    const next = isConnectNext(req.query.next) ? req.query.next : null;
    const flow = {
      purpose: 'login', state: randomState(), nonce: randomNonce(), codeVerifier: randomCodeVerifier(), ...(next ? { next } : {}),
    };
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
    // A successful sign-in lifts the suspension that a back-channel logout put on connected accounts.
    if (connections) await connections.reactivateSubject(claims.sub);
    res.append('Set-Cookie', cookie(SESSION_COOKIE, sign({ purpose: 'session', sid }, secret, SESSION_TTL_SECONDS), { ...cookieOpts, maxAge: SESSION_TTL_SECONDS }));
    logger.info('browser sign-in');
    res.redirect(isConnectNext(flow.next) ? flow.next : `${basePath}/account`);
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
      const { revoked, suspended } = await processLogoutToken({
        token: req.body?.logout_token,
        issuer: config.issuer,
        audience: config.clientId,
        getKeys: issuerClient.getKeys,
        now: now(),
        jtis: db.jtis,
        revokeSessions: db.sessions.revokeSubject,
        forgetSubject,
        suspendAccounts: connections ? (sub) => connections.suspendSubject(sub) : undefined,
      });
      logger.info({ revoked, suspended }, 'back-channel logout applied');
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
