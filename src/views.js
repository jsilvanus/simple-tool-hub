const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ESC[c]);

/**
 * Page shell.
 * @param {import('./config.js').HubConfig} config
 * @param {{ title?: string, body: string, user?: any, authMode?: string, showAdmin?: boolean }} page
 */
export function layout(config, { title, body, user, authMode, showAdmin }) {
  const l = config.labels;
  const bp = config.basePath;
  const adminLink = showAdmin ? `<a href="${bp}/admin">${esc(l.admin || 'Admin')}</a> ` : '';
  const auth =
    authMode === 'oidc'
      ? user
        ? `${adminLink}<span>${esc(l.signedInAs)} ${esc(user.name || user.email || user.sub)}</span> <a href="${bp}/auth/logout">${esc(l.signOut)}</a>`
        : `<a href="${bp}/auth/login">${esc(l.signIn)}</a>`
      : adminLink;
  return `<!doctype html>
<html lang="${esc(config.lang)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title ? `${title} – ${config.name}` : config.name)}</title>
<link rel="stylesheet" href="${bp}/assets/style.css">
<script src="${bp}/assets/view-switcher.js" defer></script>
</head>
<body>
<header class="top">
  <a class="brand" href="${bp}/">${config.logo ? `<img src="${esc(config.logo)}" alt="" height="28"> ` : ''}${esc(config.name)}</a>
  <nav class="auth">${auth}</nav>
</header>
<main>${body}</main>
</body>
</html>`;
}

function renderCardBadges(t) {
  const badges = [];
  if (t.kind === 'mcp') badges.push('<span class="badge badge-mcp">MCP</span>');
  if (t.environment) badges.push(`<span class="badge">${esc(t.environment)}</span>`);
  if (t.discoveryName) badges.push(`<span class="badge badge-src">${esc(t.discoveryName)}</span>`);
  else if (t.sourceType === 'manual') badges.push('<span class="badge badge-src">Manual</span>');
  if (Array.isArray(t.capabilities) && t.capabilities.length) {
    badges.push(...t.capabilities.slice(0, 3).map((c) => `<span class="badge badge-cap">${esc(c)}</span>`));
  }
  return badges.length ? `<span class="card-badges">${badges.join('')}</span>` : '';
}

export function landing(config, sections, ctx) {
  const l = config.labels;
  const displaySections = sections.some((section) => section.id === 'mcps')
    ? sections
    : [...sections, { id: 'mcps', title: 'MCP Servers', order: 110, tools: [], guides: [] }];
  const viewToolbar = `<div class="view-toolbar" role="group" aria-label="Tool view">
<button type="button" class="view-button" data-view="cards" aria-label="Card view" title="Card view">▦</button>
<button type="button" class="view-button" data-view="compact" aria-label="Compact card view" title="Compact card view">▤</button>
<button type="button" class="view-button" data-view="list" aria-label="List view" title="List view">☰</button>
</div>`;
  const body = displaySections.length
    ? `${viewToolbar}${displaySections.map((s) => {
      const gatewayUrl = `${config.basePath}/mcp`;
      const gateway = s.id === 'mcps'
        ? [{
              kind: 'mcp',
              title: 'Tool Hub MCP Gateway',
              description: 'Use this gateway to access the parish MCP tools.',
              icon: '🔌',
          href: gatewayUrl,
            }]
          : [];
      const sectionTools = s.id === 'mcps'
        ? [...gateway, ...s.tools.map((t) => t.kind === 'mcp'
          ? { ...t, description: 'Available through the Tool Hub MCP Gateway.', href: gatewayUrl }
          : t)]
        : s.tools;
        return `<section aria-labelledby="s-${esc(s.id)}">
<h2 id="s-${esc(s.id)}">${esc(s.title)}</h2>
${s.description ? `<p class="lead">${esc(s.description)}</p>` : ''}
<ul class="cards">
${sectionTools.map((t) => t.kind === 'mcp'
  ? `<li class="card mcp-card"><button type="button" class="card-link mcp-copy" data-mcp-url="${esc(t.href)}" aria-label="Copy ${esc(t.title)} MCP address">
${t.icon ? `<span class="icon" aria-hidden="true">${esc(t.icon)}</span>` : ''}<span class="card-title">${esc(t.title)}</span>
${t.description ? `<span class="card-desc">${esc(t.description)}</span>` : ''}${renderCardBadges(t)}<span class="copy-label">Copy MCP address</span></button></li>`
  : `<li class="card"><a class="card-link" href="${esc(t.href)}"${t.newTab ? ' target="_blank" rel="noopener noreferrer"' : ''}>
${t.icon ? `<span class="icon" aria-hidden="true">${esc(t.icon)}</span>` : ''}<span class="card-title">${esc(t.title)}</span>
${t.description ? `<span class="card-desc">${esc(t.description)}</span>` : ''}${renderCardBadges(t)}</a>
${t.guideHref ? `<a class="guide-link" href="${esc(t.guideHref)}">${esc(l.guide)}</a>` : ''}</li>`).join('\n')}
${s.guides.map((g) => `<li class="card"><a class="card-link" href="${esc(g.href)}"><span class="icon" aria-hidden="true">▶</span><span class="card-title">${esc(g.title)}</span>
${g.description ? `<span class="card-desc">${esc(g.description)}</span>` : ''}</a></li>`).join('\n')}
</ul>
</section>`;
      }).join('\n')}`
    : `<p>${esc(l.noTools)}</p>`;
  return layout(config, { body, ...ctx });
}
