import test from 'node:test';
import assert from 'node:assert/strict';
import { accountPage, esc, messagePage, PAGE_HEADERS, signedOutPage } from '../src/account/pages.js';
import { cookie, derive, matchesDerived, parseCookies, sign, verify } from '../src/auth/session.js';

const SECRET = 'y'.repeat(40);

test('esc escapes every HTML-significant character', () => {
  assert.equal(esc(`<script>"a" & 'b'</script>`), '&lt;script&gt;&quot;a&quot; &amp; &#39;b&#39;&lt;/script&gt;');
  assert.equal(esc(null), '');
});

test('the account page escapes the email address, so markup in a claim cannot run', () => {
  const html = accountPage({ basePath: '/gw', email: '"><img src=x onerror=alert(1)>', csrf: 'tok' });
  assert.ok(!html.includes('<img'));
  assert.ok(html.includes('&quot;&gt;&lt;img'));
  assert.ok(html.includes('action="/gw/auth/logout"'));
  assert.ok(html.includes('name="csrf" value="tok"'));
});

test('pages never contain scripts, and the sign-out form is a POST', () => {
  for (const html of [accountPage({ basePath: '', email: null, csrf: 'c' }), signedOutPage({ basePath: '' }), messagePage({ title: 't', text: 'x', basePath: '' })]) {
    assert.ok(!/<script/i.test(html));
  }
  assert.ok(accountPage({ basePath: '', email: 'a@b.test', csrf: 'c' }).includes('method="post"'));
});

test('page headers forbid scripts and framing and stop caching', () => {
  assert.match(PAGE_HEADERS['Content-Security-Policy'], /default-src 'none'/);
  assert.match(PAGE_HEADERS['Content-Security-Policy'], /frame-ancestors 'none'/);
  assert.equal(PAGE_HEADERS['X-Frame-Options'], 'DENY');
  assert.equal(PAGE_HEADERS['Cache-Control'], 'no-store');
});

test('signed values verify, and a tampered or expired value does not', () => {
  const token = sign({ purpose: 'session', sid: 'abc' }, SECRET, 60);
  assert.equal(verify(token, SECRET).sid, 'abc');
  assert.equal(verify(token, 'z'.repeat(40)), null, 'wrong secret');
  const [body, mac] = token.split('.');
  const forged = Buffer.from(JSON.stringify({ purpose: 'session', sid: 'evil', exp: 9999999999 })).toString('base64url');
  assert.equal(verify(`${forged}.${mac}`, SECRET), null, 'changed body');
  assert.equal(verify(sign({ sid: 'x' }, SECRET, -10), SECRET), null, 'expired');
  assert.equal(verify(`${body}`, SECRET), null, 'no signature');
  assert.equal(verify(undefined, SECRET), null);
});

test('CSRF values are bound to their session and compared exactly', () => {
  const token = derive(SECRET, 'csrf', 'sid-1');
  assert.equal(matchesDerived(SECRET, 'csrf', 'sid-1', token), true);
  assert.equal(matchesDerived(SECRET, 'csrf', 'sid-2', token), false);
  assert.equal(matchesDerived(SECRET, 'csrf', 'sid-1', undefined), false);
  assert.equal(matchesDerived(SECRET, 'csrf', 'sid-1', token.slice(0, 10)), false);
});

test('cookies are HttpOnly and SameSite=Lax, Secure on https, and deleted with Max-Age=0', () => {
  const set = cookie('gw_session', 'v', { path: '/gw', secure: true, maxAge: 60 });
  assert.match(set, /HttpOnly/);
  assert.match(set, /SameSite=Lax/);
  assert.match(set, /; Secure/);
  assert.match(set, /Path=\/gw/);
  assert.match(cookie('gw_session', '', { path: '/', secure: false, maxAge: 0 }), /Max-Age=0/);
  assert.deepEqual(parseCookies('a=1; b=two%20words; bad'), { a: '1', b: 'two words' });
});

test('the account page marks an agent account and an own connection the AI does not use', () => {
  const html = accountPage({
    basePath: '', email: 'a@b.test', csrf: 'c',
    providers: [{ id: 'library', title: 'Library' }],
    accounts: [
      { id: 'own', providerId: 'library', label: 'own@x.test', state: 'active', isDefault: true, aiHidden: true },
      { id: 'agent', providerId: 'library', label: 'Kanttori <agentti>', state: 'active', isDefault: false, isAgent: true },
    ],
  });
  assert.ok(html.includes('The AI uses only agent accounts for Library. To use your own connection again, disconnect every agent connected to it.'));
  assert.ok(html.includes('The AI does not use this connection while an agent is connected to Library. To use it again, disconnect every agent connected to it.'));
  assert.ok(!html.includes('(default)'), 'a hidden own connection is not shown as the default');
  assert.ok(html.includes('(agent)'));
  assert.ok(html.includes('Kanttori &lt;agentti&gt;'), 'labels are escaped');
});
