// Server-rendered account pages. No scripts, one stylesheet block, and every dynamic value escaped.

/** Headers for every account page and the sign-in redirects. */
export const PAGE_HEADERS = Object.freeze({
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'X-Frame-Options': 'DENY',
  'Cache-Control': 'no-store',
});

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** @param {unknown} value */
export function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ESCAPES[/** @type {keyof typeof ESCAPES} */ (c)]);
}

/**
 * The account page's CSP. form-action also lists the providers' origins: a connect form answers with a
 * redirect to the provider, and browsers apply form-action to that redirect too.
 * @param {string[]} formOrigins
 */
export function accountPageHeaders(formOrigins) {
  // Origins are scheme://host[:port] from the config, so they need no escaping in a header value.
  const extra = formOrigins.join(' ');
  return {
    ...PAGE_HEADERS,
    'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'${extra ? ` ${extra}` : ''}; frame-ancestors 'none'; base-uri 'none'`,
  };
}

const STYLE = `body{font-family:system-ui,sans-serif;margin:0;background:#f6f7f9;color:#1d2330}
main{max-width:34rem;margin:4rem auto;background:#fff;border-radius:8px;padding:2rem;box-shadow:0 1px 3px rgba(0,0,0,.1)}
h1{font-size:1.4rem;margin-top:0}h2{font-size:1.05rem}h3{font-size:1rem;margin-bottom:.3rem}
button{font:inherit;padding:.5rem 1rem;border-radius:6px;border:1px solid #1d2330;background:#1d2330;color:#fff;cursor:pointer}
button.secondary{background:#fff;color:#1d2330}
form.inline{display:inline;margin:0 .4rem .4rem 0}
a{color:#1d4ed8}ul{padding-left:1.2rem}li{margin-bottom:.6rem}`;

const STATE_TEXT = {
  active: 'Connected',
  reauthorization_required: 'Needs to be connected again',
  suspended: 'Paused until you sign in again',
};

/** @param {string} title @param {string} body */
function layout(title, body) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(title)}</title>
<style>${STYLE}</style>
</head>
<body>
<main>
${body}
</main>
</body>
</html>
`;
}

/**
 * @param {{ basePath: string, next?: string | null }} options `next` is the path to come back to after sign-in
 *   (a connect link), validated by the caller
 */
export function signedOutPage({ basePath, next = null }) {
  const login = next ? `${esc(basePath)}/auth/login?next=${encodeURIComponent(next)}` : `${esc(basePath)}/auth/login`;
  return layout('Account', `<h1>Gateway account</h1>
<p>You are not signed in.</p>
<p><a href="${login}">Sign in with Tunnus</a></p>`);
}

/**
 * The confirm step of a hand-off connect link. The form posts the page's CSRF token and the pending id to
 * the connect route; nothing happens until the user presses the button.
 * @param {{ basePath: string, providerId: string, providerTitle: string, pendingId: string, csrf: string,
 *   email: string | null, expiresAt: Date }} options
 */
export function connectConfirmPage({ basePath, providerId, providerTitle, pendingId, csrf, email, expiresAt }) {
  const base = esc(basePath);
  return layout(`Connect ${providerTitle}`, `<h1>Connect ${esc(providerTitle)}</h1>
<p>Signed in as <strong>${esc(email ?? 'no email address on record')}</strong>.</p>
<p>An AI client needs a ${esc(providerTitle)} account for your gateway. Connect it only if you asked for this.</p>
<form method="post" action="${base}/account/connect/${esc(providerId)}">
<input type="hidden" name="csrf" value="${esc(csrf)}">
<input type="hidden" name="pending" value="${esc(pendingId)}">
<button type="submit">Connect ${esc(providerTitle)}</button>
</form>
<p>This link works once and expires at ${esc(expiresAt.toISOString())}.</p>`);
}

/**
 * @param {{ basePath: string, email: string | null, csrf: string,
 *   providers?: Array<{ id: string, title: string }>,
 *   accounts?: Array<{ id: string, providerId: string, label: string, state: string, isDefault: boolean, isAgent?: boolean, aiHidden?: boolean }> }} options
 */
export function accountPage({ basePath, email, csrf, providers = [], accounts = [] }) {
  const base = esc(basePath);
  const token = `<input type="hidden" name="csrf" value="${esc(csrf)}">`;
  const sections = providers.map((provider) => {
    const mine = accounts.filter((a) => a.providerId === provider.id);
    const rows = mine.map((a) => {
      const actions = [];
      if (a.state === 'reauthorization_required') {
        actions.push(`<form class="inline" method="post" action="${base}/account/connect/${esc(provider.id)}">${token}<button type="submit">Reconnect</button></form>`);
      }
      if (!a.isDefault && a.state !== 'suspended') {
        actions.push(`<form class="inline" method="post" action="${base}/account/accounts/${esc(a.id)}/default">${token}<button type="submit" class="secondary">Make default</button></form>`);
      }
      actions.push(`<form class="inline" method="post" action="${base}/account/accounts/${esc(a.id)}/disconnect">${token}<button type="submit" class="secondary">Disconnect</button></form>`);
      const status = STATE_TEXT[/** @type {keyof typeof STATE_TEXT} */ (a.state)] ?? 'Unknown';
      let note = '';
      if (a.isAgent) {
        note = `<p class="note">The AI uses only agent accounts for ${esc(provider.title)}. To use your own connection again, disconnect every agent connected to it.</p>`;
      } else if (a.aiHidden) {
        note = `<p class="note">The AI does not use this connection while an agent is connected to ${esc(provider.title)}. To use it again, disconnect every agent connected to it.</p>`;
      }
      const defaultText = a.isDefault && !a.aiHidden ? ' (default)' : '';
      return `<li><strong>${esc(a.label)}</strong>${a.isAgent ? ' (agent)' : ''} &mdash; ${esc(status)}${defaultText}${note}<br>${actions.join('')}</li>`;
    });
    const list = rows.length > 0 ? `<ul>${rows.join('')}</ul>` : '<p>No account connected.</p>';
    const connect = `<form method="post" action="${base}/account/connect/${esc(provider.id)}">${token}<button type="submit">${mine.length > 0 ? 'Connect another account' : 'Connect account'}</button></form>`;
    return `<h3>${esc(provider.title)}</h3>\n${list}\n${connect}`;
  });
  const connected = providers.length === 0
    ? '<p>No services can be connected yet.</p>'
    : sections.join('\n');
  return layout('Account', `<h1>Gateway account</h1>
<p>Signed in as <strong>${esc(email ?? 'no email address on record')}</strong>.</p>
<h2>Connected accounts</h2>
${connected}
<h2>Sign out</h2>
<form method="post" action="${base}/auth/logout">
${token}
<button type="submit">Sign out</button>
</form>`);
}

/** @param {{ title: string, text: string, basePath: string }} options */
export function messagePage({ title, text, basePath }) {
  return layout(title, `<h1>${esc(title)}</h1>
<p>${esc(text)}</p>
<p><a href="${esc(basePath)}/account">Back to the account page</a></p>`);
}
