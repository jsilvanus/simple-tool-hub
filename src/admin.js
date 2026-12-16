import express from 'express';
import { getUser } from './auth/index.js';
import { parseEnvironments } from './state.js';
import { layout, esc } from './views.js';

const DEFAULT_ENVIRONMENTS = ['production', 'staging', 'development'];

function parseEnvironmentsFromForm(body) {
  const checked = Array.isArray(body?.environments)
    ? body.environments
    : typeof body?.environments === 'string'
      ? [body.environments]
      : [];
  const custom = typeof body?.environmentsCustom === 'string' ? body.environmentsCustom.split(',') : [];
  return parseEnvironments([...checked, ...custom]) ?? [];
}

function renderEnvPicker(selected = [], available = []) {
  const selectedSet = new Set((selected || []).map((e) => String(e).toLowerCase()));
  const options = [...new Set([...DEFAULT_ENVIRONMENTS, ...(available || []), ...selectedSet])];
  const checkboxes = options
    .map(
      (env) =>
        `<label class="env-check"><input type="checkbox" name="environments" value="${esc(env)}"${selectedSet.has(env) ? ' checked' : ''}><span>${esc(env)}</span></label>`,
    )
    .join('');
  return `<fieldset class="env-fieldset">
  <legend>Environments <span class="muted">(none selected = all)</span></legend>
  <div class="env-options">${checkboxes}</div>
  <label class="env-custom">Custom environments (comma-separated) <input name="environmentsCustom" type="text" placeholder="qa, preview"></label>
</fieldset>`;
}

function renderEnvBadges(environments) {
  if (!environments?.length) return '<span class="badge">All environments</span>';
  return environments.map((e) => `<span class="badge badge-env">${esc(e)}</span>`).join('');
}

/**
 * True if the caller is allowed to access admin routes.
 * When authMode is 'none', local admin access is allowed.
 * @param {import('./registry.js').User | null} user
 * @param {import('./config.js').HubConfig} config
 * @param {'none' | 'oidc'} authMode
 */
export function isAdmin(user, config, authMode) {
  if (authMode === 'none') return true;
  if (!user) return false;
  const adminGroups = config.adminGroups ?? ['admins'];
  return adminGroups.some((g) => user.groups.includes(g));
}

function redirectAdmin(res, basePath, params = {}) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v) qs.set(k, String(v));
  }
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  res.redirect(`${basePath}/admin${suffix}`);
}

function renderAdminPage(config, { user, authMode, discoveries, manualApps, notice, error }) {
  const bp = config.basePath;
  const banner = error
    ? `<p class="banner banner-error" role="alert">${esc(error)}</p>`
    : notice
      ? `<p class="banner banner-ok" role="status">${esc(notice)}</p>`
      : '';

  const allAvailableEnvs = [...new Set(discoveries.flatMap((d) => d.availableEnvironments || []))].sort();

  const discoveryRows = discoveries.length
    ? discoveries
        .map(
          (d) => `<tr>
  <td data-label="Source"><strong>${esc(d.name)}</strong><br><small class="muted">${esc(d.url)}</small></td>
  <td data-label="Status"><span class="status status-${esc(d.status)}">${esc(d.status)}</span>${d.lastError ? `<br><small class="err-text">${esc(d.lastError)}</small>` : ''}</td>
  <td data-label="Environments">
    <div class="env-badges">${renderEnvBadges(d.environments)}</div>
    ${d.availableEnvironments?.length ? `<small class="muted env-available">Available: ${esc(d.availableEnvironments.join(', '))}</small>` : ''}
    <details class="env-edit">
      <summary>Edit environments</summary>
      <form class="env-edit-form" method="post" action="${bp}/admin/discoveries/${esc(d.id)}/environments">
        ${renderEnvPicker(d.environments, d.availableEnvironments)}
        <button type="submit">Save Environments</button>
      </form>
    </details>
  </td>
  <td data-label="Discovered">${esc(d.appCount)} apps · ${esc(d.mcpCount)} MCPs</td>
  <td data-label="Last Synced"><small>${d.lastSyncedAt ? esc(d.lastSyncedAt) : 'Never'}</small></td>
  <td data-label="Actions" class="actions">
    <form method="post" action="${bp}/admin/discoveries/${esc(d.id)}/sync"><button type="submit">Sync</button></form>
    <form method="post" action="${bp}/admin/discoveries/${esc(d.id)}/toggle"><button type="submit">${d.enabled ? 'Disable' : 'Enable'}</button></form>
    <form method="post" action="${bp}/admin/discoveries/${esc(d.id)}/delete"><button type="submit" class="btn-danger">Delete</button></form>
  </td>
</tr>`,
        )
        .join('\n')
    : '<tr><td colspan="6" class="muted">No Tunnus discovery sources configured yet.</td></tr>';

  const appRows = manualApps.length
    ? manualApps
        .map(
          (a) => `<tr>
  <td data-label="Application">${a.icon ? `${esc(a.icon)} ` : ''}<strong>${esc(a.title)}</strong>${a.description ? `<br><small class="muted">${esc(a.description)}</small>` : ''}</td>
  <td data-label="Kind"><span class="badge ${a.kind === 'mcp' ? 'badge-mcp' : ''}">${esc(a.kind.toUpperCase())}</span></td>
  <td data-label="URL"><a href="${esc(a.url)}" target="_blank" rel="noopener noreferrer">${esc(a.url)}</a></td>
  <td data-label="Section / Access">${esc(a.section)}${a.groups?.length ? `<br><small class="muted">groups: ${esc(a.groups.join(', '))}</small>` : ''}</td>
  <td data-label="Actions" class="actions">
    <form method="post" action="${bp}/admin/apps/${esc(a.id)}/delete"><button type="submit" class="btn-danger">Delete</button></form>
  </td>
</tr>`,
        )
        .join('\n')
    : '<tr><td colspan="5" class="muted">No manual applications added yet.</td></tr>';

  const body = `
<div class="admin-head">
  <h1>Tool Hub Admin</h1>
  <a href="${bp}/">← Back to Hub</a>
</div>
${banner}

<section class="admin-panel">
  <h2>Tunnus Discovery Sources</h2>
  <p class="lead">Connect one or more Tunnus instances to automatically discover applications and MCP servers.</p>
  <div class="table-wrap" tabindex="0" role="region" aria-label="Tunnus discovery sources">
    <table class="admin-table">
      <thead><tr><th>Source</th><th>Status</th><th>Environments</th><th>Discovered</th><th>Last Synced</th><th>Actions</th></tr></thead>
      <tbody>${discoveryRows}</tbody>
    </table>
  </div>

  <form class="admin-form" method="post" action="${bp}/admin/discoveries">
    <h3>Add Tunnus Discovery</h3>
    <div class="form-grid">
      <label>Name <input name="name" type="text" placeholder="Riihimäki Tunnus" required></label>
      <label>Tunnus URL <input name="url" type="url" placeholder="https://tunnus.riihimaenseurakunta.fi" required></label>
      <label>Apps Section <input name="section" type="text" value="apps" placeholder="apps"></label>
      <label>MCPs Section <input name="mcpSection" type="text" value="mcps" placeholder="mcps"></label>
      <label>Allowed Groups (comma-separated) <input name="groups" type="text" placeholder="staff, admins"></label>
    </div>
    ${renderEnvPicker([], allAvailableEnvs)}
    <button type="submit">Add &amp; Sync Discovery</button>
  </form>
</section>

<section class="admin-panel">
  <h2>Manual Applications &amp; MCPs</h2>
  <p class="lead">Manually register applications or MCP servers alongside discovered services.</p>
  <div class="table-wrap" tabindex="0" role="region" aria-label="Manual applications and MCPs">
    <table class="admin-table">
      <thead><tr><th>Application</th><th>Kind</th><th>URL</th><th>Section / Access</th><th>Actions</th></tr></thead>
      <tbody>${appRows}</tbody>
    </table>
  </div>

  <form class="admin-form" method="post" action="${bp}/admin/apps">
    <h3>Add Manual Application</h3>
    <div class="form-grid">
      <label>Title <input name="title" type="text" placeholder="My Application" required></label>
      <label>URL <input name="url" type="url" placeholder="https://app.example.org" required></label>
      <label>Kind
        <select name="kind">
          <option value="app">Application</option>
          <option value="mcp">MCP Server</option>
        </select>
      </label>
      <label>Section <input name="section" type="text" placeholder="apps (or mcps)"></label>
      <label>Description <input name="description" type="text" placeholder="Short description"></label>
      <label>Icon (emoji) <input name="icon" type="text" placeholder="🧭"></label>
      <label>Allowed Groups (comma-separated) <input name="groups" type="text" placeholder="staff"></label>
    </div>
    <button type="submit">Add Application</button>
  </form>
</section>
`;

  return layout(config, {
    title: config.labels.admin || 'Admin',
    body,
    user,
    authMode,
    showAdmin: true,
  });
}

/**
 * Admin UI & API router for managing Tunnus discovery sources and manual applications.
 * @param {import('./config.js').HubConfig} config
 * @param {import('./auth/index.js').AuthOptions} auth
 * @param {import('./state.js').StateStore} store
 * @param {import('./discovery.js').DiscoveryManager} discovery
 */
export function adminRouter(config, auth, store, discovery) {
  const r = express.Router();
  const bp = config.basePath;

  const requireAdminHtml = (req, res, next) => {
    const user = getUser(req, auth);
    if (auth.mode === 'oidc' && !user) {
      return res.redirect(`${bp}/auth/login?returnTo=${encodeURIComponent(req.originalUrl)}`);
    }
    if (!isAdmin(user, config, auth.mode)) {
      return res.status(403).type('html').send(
        layout(config, {
          title: config.labels.forbidden,
          body: `<p>${esc(config.labels.forbidden)}</p><p><a href="${bp}/">${esc(config.labels.back)}</a></p>`,
          user,
          authMode: auth.mode,
        }),
      );
    }
    req.adminUser = user;
    next();
  };

  const requireAdminApi = (req, res, next) => {
    const user = getUser(req, auth);
    if (auth.mode === 'oidc' && !user) {
      return res.status(401).json({ error: 'unauthorized' });
    }
    if (!isAdmin(user, config, auth.mode)) {
      return res.status(403).json({ error: 'forbidden' });
    }
    req.adminUser = user;
    next();
  };

  const parseForm = express.urlencoded({ extended: false });
  const parseJson = express.json();

  // --- HTML Admin Console ---
  r.get('/admin', requireAdminHtml, (req, res) => {
    res.type('html').send(
      renderAdminPage(config, {
        user: /** @type {any} */ (req).adminUser,
        authMode: auth.mode,
        discoveries: discovery.getDiscoveryStatuses(),
        manualApps: store.listManualApps(),
        notice: typeof req.query.notice === 'string' ? req.query.notice : undefined,
        error: typeof req.query.error === 'string' ? req.query.error : undefined,
      }),
    );
  });

  r.post('/admin/discoveries', requireAdminHtml, parseForm, async (req, res) => {
    try {
      const environments = parseEnvironmentsFromForm(req.body);
      const created = await store.addDiscovery({
        ...req.body,
        environments: environments.length ? environments : undefined,
      });
      await discovery.syncOne(created.id);
      redirectAdmin(res, bp, { notice: `Added discovery "${created.name}".` });
    } catch (err) {
      redirectAdmin(res, bp, { error: err instanceof Error ? err.message : 'Failed to add discovery' });
    }
  });

  r.post('/admin/discoveries/:id/environments', requireAdminHtml, parseForm, async (req, res) => {
    try {
      const id = String(req.params.id);
      const environments = parseEnvironmentsFromForm(req.body);
      const updated = await store.updateDiscovery(id, { environments });
      if (!updated) return redirectAdmin(res, bp, { error: 'Discovery source not found.' });
      if (updated.enabled) await discovery.syncOne(updated.id);
      redirectAdmin(res, bp, { notice: `Updated environments for "${updated.name}".` });
    } catch (err) {
      redirectAdmin(res, bp, { error: err instanceof Error ? err.message : 'Failed to update environments' });
    }
  });

  r.post('/admin/discoveries/:id/sync', requireAdminHtml, async (req, res) => {
    const result = await discovery.syncOne(String(req.params.id));
    if (!result) return redirectAdmin(res, bp, { error: 'Discovery source not found.' });
    if (result.status === 'error') {
      return redirectAdmin(res, bp, { error: `Sync failed: ${result.lastError}` });
    }
    redirectAdmin(res, bp, { notice: `Synced ${result.tools.length} service(s).` });
  });

  r.post('/admin/discoveries/:id/toggle', requireAdminHtml, async (req, res) => {
    const current = store.getDiscovery(String(req.params.id));
    if (!current) return redirectAdmin(res, bp, { error: 'Discovery source not found.' });
    const updated = await store.updateDiscovery(current.id, { enabled: !current.enabled });
    if (updated?.enabled) await discovery.syncOne(updated.id);
    else discovery.evict(current.id);
    redirectAdmin(res, bp, { notice: `${updated?.enabled ? 'Enabled' : 'Disabled'} "${current.name}".` });
  });

  r.post('/admin/discoveries/:id/delete', requireAdminHtml, async (req, res) => {
    const id = String(req.params.id);
    const removed = await store.removeDiscovery(id);
    discovery.evict(id);
    redirectAdmin(res, bp, removed ? { notice: 'Discovery source removed.' } : { error: 'Discovery source not found.' });
  });

  r.post('/admin/apps', requireAdminHtml, parseForm, async (req, res) => {
    try {
      const app = await store.addManualApp(req.body);
      redirectAdmin(res, bp, { notice: `Added "${app.title}".` });
    } catch (err) {
      redirectAdmin(res, bp, { error: err instanceof Error ? err.message : 'Failed to add application' });
    }
  });

  r.post('/admin/apps/:id/delete', requireAdminHtml, async (req, res) => {
    const removed = await store.removeManualApp(String(req.params.id));
    redirectAdmin(res, bp, removed ? { notice: 'Application removed.' } : { error: 'Application not found.' });
  });

  // --- JSON Admin API ---
  r.get('/api/admin/state', requireAdminApi, (_req, res) => {
    res.json({
      discoveries: discovery.getDiscoveryStatuses(),
      manualApps: store.listManualApps(),
    });
  });

  r.post('/api/admin/discoveries', requireAdminApi, parseJson, async (req, res) => {
    try {
      const created = await store.addDiscovery(req.body);
      const sync = await discovery.syncOne(created.id);
      res.status(201).json({ discovery: created, sync });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid discovery' });
    }
  });

  r.post('/api/admin/discoveries/:id/sync', requireAdminApi, async (req, res) => {
    const result = await discovery.syncOne(String(req.params.id));
    if (!result) return res.status(404).json({ error: 'Not found' });
    res.json(result);
  });

  r.patch('/api/admin/discoveries/:id', requireAdminApi, parseJson, async (req, res) => {
    try {
      const updated = await store.updateDiscovery(String(req.params.id), req.body || {});
      if (!updated) return res.status(404).json({ error: 'Not found' });
      if (updated.enabled) await discovery.syncOne(updated.id);
      else discovery.evict(updated.id);
      res.json(updated);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid update' });
    }
  });

  r.delete('/api/admin/discoveries/:id', requireAdminApi, async (req, res) => {
    const id = String(req.params.id);
    const removed = await store.removeDiscovery(id);
    discovery.evict(id);
    if (!removed) return res.status(404).json({ error: 'Not found' });
    res.status(204).end();
  });

  r.post('/api/admin/apps', requireAdminApi, parseJson, async (req, res) => {
    try {
      const created = await store.addManualApp(req.body);
      res.status(201).json(created);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid application' });
    }
  });

  r.patch('/api/admin/apps/:id', requireAdminApi, parseJson, async (req, res) => {
    try {
      const updated = await store.updateManualApp(String(req.params.id), req.body || {});
      if (!updated) return res.status(404).json({ error: 'Not found' });
      res.json(updated);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid update' });
    }
  });

  r.delete('/api/admin/apps/:id', requireAdminApi, async (req, res) => {
    const removed = await store.removeManualApp(String(req.params.id));
    if (!removed) return res.status(404).json({ error: 'Not found' });
    res.status(204).end();
  });

  return r;
}
