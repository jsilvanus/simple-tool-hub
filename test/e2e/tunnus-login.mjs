// End-to-end sign-in of a running toolhub (OIDC mode) against a running Tunnus container.
// Env: HUB_URL (default http://127.0.0.1:3000/hub), TUNNUS_ORIGIN (default http://127.0.0.1:4000),
//      TUNNUS_LOGS_CMD (default "docker logs tunnus 2>&1"; prints the sign-in code log lines).
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';

const hub = process.env.HUB_URL || 'http://127.0.0.1:3000/hub';
const idp = process.env.TUNNUS_ORIGIN || 'http://127.0.0.1:4000';
const logsCmd = process.env.TUNNUS_LOGS_CMD || 'docker logs tunnus 2>&1';
const email = 'e2e.user@example.org';

const jar = new Map();
const store = (res) => {
  for (const c of res.headers.getSetCookie()) {
    const [pair] = c.split(';');
    const i = pair.indexOf('=');
    const name = pair.slice(0, i);
    const value = pair.slice(i + 1);
    if (!value || /Max-Age=0|1970/i.test(c)) jar.delete(name);
    else jar.set(name, value);
  }
};
async function go(url, init = {}) {
  for (let i = 0; i < 20; i++) {
    const cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const res = await fetch(url, { ...init, redirect: 'manual', headers: { ...init.headers, cookie } });
    store(res);
    const loc = res.headers.get('location');
    if (loc) {
      url = new URL(loc, url).href;
      init = {};
      continue;
    }
    return { res, url, body: await res.text() };
  }
  throw new Error('too many redirects');
}
const form = (data) => ({ method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(data) });

function codeLines() {
  return execSync(logsCmd, { encoding: 'utf8' }).split('\n').filter((l) => l.includes('sign-in code'));
}

// The console mail transport logs the subject ("Your sign-in code: 123456") and the text
// ("Your sign-in code is 123456. ..."), not a `code` field, so the code is read from those.
function codeFromLine(line) {
  const entry = JSON.parse(line);
  if (typeof entry.code === 'string') return entry.code;
  const match = /sign-in code:? (?:is )?(\d{4,10})/.exec(`${entry.subject ?? ''} ${entry.text ?? ''}`);
  assert.ok(match, 'no sign-in code in the Tunnus log line');
  return match[1];
}

// Waits for a sign-in code logged after the first `baseline` code lines.
async function nextCode(baseline) {
  for (let i = 0; i < 40; i++) {
    const lines = codeLines();
    if (lines.length > baseline) return codeFromLine(lines[lines.length - 1]);
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error('no new sign-in code appeared in the Tunnus log');
}

// The first form on a Tunnus interaction page that the sign-in flow knows how to submit. The
// whole action is taken (it ends in the step name), so the POST goes to that step.
function formOn(body, pageUrl) {
  for (const match of body.matchAll(/<form[^>]*\baction="([^"]+)"/g)) {
    const action = new URL(match[1].replace(/&amp;/g, '&'), pageUrl).href;
    const path = new URL(action).pathname;
    for (const kind of ['email', 'code', 'name', 'continue', 'confirm']) {
      if (path.endsWith(`/${kind}`)) return { action, kind };
    }
  }
  return null;
}

// 1. Unauthenticated visit is sent to the provider.
let p = await go(`${hub}/`);
assert.ok(p.url.startsWith(`${idp}/`), `expected redirect to provider, got ${p.url}`);

// 2. Follows Tunnus's interaction steps until the hub is reached: email, the emailed code, the
// display name a new address supplies, then consent (skipped for first-party clients) or continue.
let baseline = 0;
for (let step = 0; step < 10 && !p.url.startsWith(`${hub}/`); step++) {
  const next = formOn(p.body, p.url);
  if (!next) break;
  if (next.kind === 'email') {
    baseline = codeLines().length;
    p = await go(next.action, form({ email }));
  } else if (next.kind === 'code') {
    p = await go(next.action, form({ code: await nextCode(baseline) }));
  } else if (next.kind === 'name') {
    p = await go(next.action, form({ name: 'E2E User' }));
  } else {
    p = await go(next.action, form({}));
  }
}
assert.ok(p.url.startsWith(`${hub}/`), `expected return to hub, got ${p.url}`);
assert.equal(p.res.status, 200);

// 3. Cards are filtered by the groups claim. The MCP section always shows the gateway card (views.js, the
// same as test/hub.test.js expects), last, after the sections' tools.
const titles = [...p.body.matchAll(/card-title">([^<]+)/g)].map((m) => m[1]);
assert.deepEqual(titles, ['Open tool', 'All group tool', 'Tool Hub MCP Gateway']);

// 4. Forward-auth endpoint.
const cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
const chk = await fetch(`${hub}/auth/check`, { headers: { cookie } });
assert.equal(chk.status, 200);
assert.equal(chk.headers.get('x-toolhub-user-email'), email);
assert.match(chk.headers.get('x-toolhub-user-groups') || '', /\ball\b/);

// 5. Logout ends both sessions and returns to the signed-out page.
p = await go(`${hub}/auth/logout`);
const action = /action="([^"]+)"/.exec(p.body)?.[1];
const xsrf = /name="xsrf" value="([^"]+)"/.exec(p.body)?.[1];
assert.ok(action && xsrf, 'provider logout confirmation not shown');
p = await go(new URL(action.replace(/&amp;/g, '&'), p.url).href, form({ xsrf, logout: 'yes' }));
assert.equal(p.url, `${hub}/auth/signed-out`);
p = await go(`${hub}/`);
assert.ok(p.url.startsWith(`${idp}/`), 'hub should require sign-in again after logout');

console.log('tunnus e2e: ok');
