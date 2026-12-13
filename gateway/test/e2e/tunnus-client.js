// Signs in to a running Tunnus as a seeded first-party client and obtains access tokens for an
// RFC 8707 `resource` through the authorization code + PKCE flow. The sign-in steps mirror the
// portal's test/e2e/tunnus-login.mjs: email form, one-time code read from the Tunnus log, redirects
// followed by hand so the code can be taken from the redirect to the client's redirect URI.
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';

/**
 * @typedef {{ issuer: string, clientId: string, clientSecret: string, redirectUri: string,
 *   email: string, logsCmd: string }} TunnusOptions
 * @typedef {'email' | 'code' | 'name' | 'continue' | 'confirm'} FormKind
 */

const FORM_TYPE = 'application/x-www-form-urlencoded';

/** @param {Buffer} buf */
const b64url = (buf) => buf.toString('base64url');

/**
 * Payload of a compact JWT, without verifying it. The gateway verifies signatures; the test only
 * reads claims.
 * @param {string} token
 * @returns {Record<string, any>}
 */
export function decodeJwtPayload(token) {
  const [, payload] = token.split('.');
  assert.ok(payload, 'access token is not a compact JWT');
  return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
}

/**
 * @param {TunnusOptions} options
 */
export function createTunnusClient({ issuer, clientId, clientSecret, redirectUri, email, logsCmd }) {
  /** @type {Map<string, string>} */
  const jar = new Map();

  /** @param {Response} res */
  function storeCookies(res) {
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      const name = pair.slice(0, i);
      const value = pair.slice(i + 1);
      if (!value || /Max-Age=0|1970/i.test(c)) jar.delete(name);
      else jar.set(name, value);
    }
  }

  /**
   * One request with the cookie jar. Redirects are not followed, so the caller sees each hop.
   * @param {string} url
   * @param {{ method?: string, body?: URLSearchParams }} [init]
   * @returns {Promise<Response>}
   */
  async function hop(url, init = {}) {
    const cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    /** @type {Record<string, string>} */
    const headers = { cookie };
    if (init.body) headers['content-type'] = FORM_TYPE;
    const res = await fetch(url, { method: init.method ?? 'GET', body: init.body, redirect: 'manual', headers });
    storeCookies(res);
    return res;
  }

  /** Sign-in code lines in the Tunnus log, as JSON strings. @returns {string[]} */
  function codeLines() {
    return execSync(logsCmd, { encoding: 'utf8' }).split('\n').filter((l) => l.includes('sign-in code'));
  }

  /**
   * The one-time code from a logged sign-in mail. The console mail transport logs the subject
   * ("Your sign-in code: 123456") and the text ("Your sign-in code is 123456. ..."), not a `code`
   * field, so the code is read from those.
   * @param {string} line
   * @returns {string}
   */
  function codeFromLine(line) {
    const entry = JSON.parse(line);
    if (typeof entry.code === 'string') return entry.code;
    const match = /sign-in code:? (?:is )?(\d{4,10})/.exec(`${entry.subject ?? ''} ${entry.text ?? ''}`);
    assert.ok(match, 'no sign-in code in the Tunnus log line');
    return match[1];
  }

  /**
   * Waits for a sign-in code logged after the first `baseline` code lines, and returns it.
   * @param {number} baseline
   * @returns {Promise<string>}
   */
  async function nextCode(baseline) {
    for (let i = 0; i < 40; i++) {
      const lines = codeLines();
      if (lines.length > baseline) return codeFromLine(lines[lines.length - 1]);
      await new Promise((r) => setTimeout(r, 300));
    }
    throw new Error('no new sign-in code appeared in the Tunnus log');
  }

  /**
   * The first form on a Tunnus interaction page that the sign-in flow knows how to submit.
   * @param {string} body
   * @param {string} pageUrl
   * @returns {{ action: string, kind: FormKind } | null}
   */
  function formOn(body, pageUrl) {
    for (const match of body.matchAll(/<form[^>]*\baction="([^"]+)"/g)) {
      const action = new URL(match[1].replace(/&amp;/g, '&'), pageUrl).href;
      const path = new URL(action).pathname;
      for (const kind of /** @type {FormKind[]} */ (['email', 'code', 'name', 'continue', 'confirm'])) {
        if (path.endsWith(`/${kind}`)) return { action, kind };
      }
    }
    return null;
  }

  /**
   * Runs the authorization request for `resource`, signing in when the session is new. The cookie jar
   * keeps the session for later calls.
   * @param {string} resource
   * @returns {Promise<{ code: string, verifier: string }>}
   */
  async function authorize(resource) {
    const verifier = b64url(randomBytes(32));
    const challenge = b64url(createHash('sha256').update(verifier).digest());
    const state = b64url(randomBytes(12));
    const start = `${issuer}/auth?${new URLSearchParams({
      client_id: clientId,
      response_type: 'code',
      redirect_uri: redirectUri,
      scope: 'openid groups',
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource,
    })}`;

    let url = start;
    let res = await hop(url);
    /** Code lines logged before the sign-in email was accepted; the new code is the next one. */
    let baseline = 0;
    for (let step = 0; step < 15; step++) {
      const loc = res.headers.get('location');
      if (loc) {
        url = new URL(loc, url).href;
        if (url.startsWith(redirectUri)) {
          const params = new URL(url).searchParams;
          assert.equal(params.get('state'), state, 'state in the redirect does not match');
          const code = params.get('code');
          assert.ok(code, 'no code in the redirect to the client');
          return { code, verifier };
        }
        res = await hop(url);
        continue;
      }
      const form = formOn(await res.text(), url);
      if (!form) throw new Error(`Tunnus page with no step to take (HTTP ${res.status})`);
      let fields = new URLSearchParams();
      if (form.kind === 'email') {
        baseline = codeLines().length;
        fields = new URLSearchParams({ email });
      } else if (form.kind === 'code') {
        fields = new URLSearchParams({ code: await nextCode(baseline) });
      } else if (form.kind === 'name') {
        // A new address signs up: Tunnus asks for a display name once the code is accepted.
        fields = new URLSearchParams({ name: 'Gateway E2E' });
      }
      res = await hop(form.action, { method: 'POST', body: fields });
      url = form.action;
    }
    throw new Error('too many steps in the Tunnus sign-in flow');
  }

  return {
    /**
     * An access token for `resource` (an RFC 8707 resource indicator), from the authorization code
     * exchanged at the token endpoint with PKCE.
     * @param {string} resource
     * @returns {Promise<string>}
     */
    async accessToken(resource) {
      const { code, verifier } = await authorize(resource);
      const res = await fetch(`${issuer}/token`, {
        method: 'POST',
        headers: { 'content-type': FORM_TYPE },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirectUri,
          client_id: clientId,
          client_secret: clientSecret,
          code_verifier: verifier,
          resource,
        }),
      });
      const json = /** @type {any} */ (await res.json().catch(() => ({})));
      assert.equal(res.status, 200, `token request failed: ${json.error ?? res.status}`);
      assert.equal(typeof json.access_token, 'string', 'token response has no access_token');
      return json.access_token;
    },
  };
}
