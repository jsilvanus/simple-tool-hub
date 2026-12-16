import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * @typedef {{
 *   id: string,
 *   name: string,
 *   url: string,
 *   enabled: boolean,
 *   section?: string,
 *   mcpSection?: string,
 *   groups?: string[],
 *   environments?: string[],
 *   createdAt: string,
 * }} DiscoverySource
 *
 * @typedef {{
 *   id: string,
 *   slug: string,
 *   title: string,
 *   url: string,
 *   kind: 'app' | 'mcp',
 *   description?: string,
 *   icon?: string,
 *   section: string,
 *   groups?: string[],
 *   newTab?: boolean,
 *   createdAt: string,
 *   updatedAt: string,
 * }} ManualApp
 *
 * @typedef {{
 *   version: number,
 *   discoveries: DiscoverySource[],
 *   manualApps: ManualApp[],
 * }} HubState
 *
 * @typedef {Awaited<ReturnType<typeof createStateStore>>} StateStore
 */

/** Validate an HTTP(S) URL and return its normalized string. */
export function validateHttpUrl(value, field = 'url') {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${field} is required`);
  }
  let parsed;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw new Error(`${field} must be a valid URL`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${field} must use http or https`);
  }
  return parsed.toString().replace(/\/+$/, '');
}

/** Convert an arbitrary string into a URL-safe slug. */
export function slugify(value, fallback = 'item') {
  const s = String(value ?? '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return s || fallback;
}

/** Parse comma-separated or array lists into a clean string array (or undefined if empty). */
function parseList(value, { lowercase = false } = {}) {
  const list = Array.isArray(value)
    ? value.map((v) => String(v).trim())
    : typeof value === 'string'
      ? value.split(',').map((v) => v.trim())
      : [];
  const normalized = list
    .filter(Boolean)
    .map((v) => (lowercase ? v.toLowerCase() : v));
  const clean = [...new Set(normalized)];
  return clean.length > 0 ? clean : undefined;
}

/** Parse comma-separated or array group lists into a clean string array (or undefined if empty). */
export function parseGroups(value) {
  return parseList(value);
}

/** Parse comma-separated or array environment lists into a lowercase string array (or undefined if empty). */
export function parseEnvironments(value) {
  return parseList(value, { lowercase: true });
}

/**
 * Persistent JSON state store for Tunnus discovery sources and manually added apps.
 * @param {string | null} filePath  Pass null for an in-memory-only store (useful in tests).
 * @param {{ initialDiscoveries?: Array<{ id?: string, name?: string, url: string, enabled?: boolean, section?: string, mcpSection?: string, groups?: string[] | string, environments?: string[] | string }> }} [opts]
 */
export async function createStateStore(filePath, opts = {}) {
  /** @type {HubState} */
  let state = { version: 1, discoveries: [], manualApps: [] };

  if (filePath) {
    try {
      const raw = await fs.readFile(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        state = {
          version: 1,
          discoveries: Array.isArray(parsed.discoveries) ? parsed.discoveries : [],
          manualApps: Array.isArray(parsed.manualApps) ? parsed.manualApps : [],
        };
      }
    } catch (err) {
      if (/** @type {any} */ (err)?.code !== 'ENOENT') throw err;
    }
  }

  let seeded = false;
  for (const d of opts.initialDiscoveries ?? []) {
    if (!d?.url) continue;
    const url = validateHttpUrl(d.url, 'discovery url');
    if (state.discoveries.some((existing) => existing.url === url)) continue;
    const baseId = d.id ? slugify(d.id, 'tunnus') : slugify(d.name || new URL(url).hostname, 'tunnus');
    const id = ensureUniqueId(baseId, state.discoveries.map((x) => x.id));
    state.discoveries.push({
      id,
      name: (d.name || new URL(url).hostname).trim(),
      url,
      enabled: d.enabled !== false,
      section: d.section || 'apps',
      mcpSection: d.mcpSection || 'mcps',
      groups: parseGroups(d.groups),
      environments: parseEnvironments(d.environments),
      createdAt: new Date().toISOString(),
    });
    seeded = true;
  }

  async function persist() {
    if (!filePath) return;
    const dir = path.dirname(filePath);
    await fs.mkdir(dir, { recursive: true });
    const tmp = `${filePath}.${crypto.randomUUID()}.tmp`;
    await fs.writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    await fs.rename(tmp, filePath);
  }

  if (seeded) await persist();

  return {
    /** @returns {DiscoverySource[]} */
    listDiscoveries() {
      return state.discoveries.map((d) => ({
        ...d,
        groups: d.groups ? [...d.groups] : undefined,
        environments: d.environments ? [...d.environments] : undefined,
      }));
    },

    /** @param {string} id */
    getDiscovery(id) {
      const found = state.discoveries.find((d) => d.id === id);
      return found
        ? {
            ...found,
            groups: found.groups ? [...found.groups] : undefined,
            environments: found.environments ? [...found.environments] : undefined,
          }
        : null;
    },

    /**
     * @param {{ name?: string, url: string, enabled?: boolean, section?: string, mcpSection?: string, groups?: string[] | string, environments?: string[] | string }} input
     * @returns {Promise<DiscoverySource>}
     */
    async addDiscovery(input) {
      const url = validateHttpUrl(input?.url, 'url');
      if (state.discoveries.some((d) => d.url === url)) {
        throw new Error(`Discovery URL "${url}" is already configured`);
      }
      const fallbackName = new URL(url).hostname;
      const name = String(input?.name ?? '').trim() || fallbackName;
      const id = ensureUniqueId(slugify(name, 'tunnus'), state.discoveries.map((d) => d.id));
      /** @type {DiscoverySource} */
      const entry = {
        id,
        name,
        url,
        enabled: input?.enabled !== false,
        section: String(input?.section ?? '').trim() || 'apps',
        mcpSection: String(input?.mcpSection ?? '').trim() || 'mcps',
        groups: parseGroups(input?.groups),
        environments: parseEnvironments(input?.environments),
        createdAt: new Date().toISOString(),
      };
      state.discoveries.push(entry);
      await persist();
      return { ...entry };
    },

    /**
     * @param {string} id
     * @param {Partial<Pick<DiscoverySource, 'name' | 'url' | 'enabled' | 'section' | 'mcpSection' | 'groups' | 'environments'>>} patch
     * @returns {Promise<DiscoverySource | null>}
     */
    async updateDiscovery(id, patch) {
      const idx = state.discoveries.findIndex((d) => d.id === id);
      if (idx === -1) return null;
      const current = state.discoveries[idx];
      const nextUrl = patch.url !== undefined ? validateHttpUrl(patch.url, 'url') : current.url;
      if (nextUrl !== current.url && state.discoveries.some((d) => d.id !== id && d.url === nextUrl)) {
        throw new Error(`Discovery URL "${nextUrl}" is already configured`);
      }
      const next = {
        ...current,
        name: patch.name !== undefined ? String(patch.name).trim() || current.name : current.name,
        url: nextUrl,
        enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : current.enabled,
        section: patch.section !== undefined ? String(patch.section).trim() || 'apps' : current.section,
        mcpSection: patch.mcpSection !== undefined ? String(patch.mcpSection).trim() || 'mcps' : current.mcpSection,
        groups: patch.groups !== undefined ? parseGroups(patch.groups) : current.groups,
        environments: patch.environments !== undefined ? parseEnvironments(patch.environments) : current.environments,
      };
      state.discoveries[idx] = next;
      await persist();
      return { ...next };
    },

    /** @param {string} id */
    async removeDiscovery(id) {
      const before = state.discoveries.length;
      state.discoveries = state.discoveries.filter((d) => d.id !== id);
      if (state.discoveries.length === before) return false;
      await persist();
      return true;
    },

    /** @returns {ManualApp[]} */
    listManualApps() {
      return state.manualApps.map((a) => ({ ...a, groups: a.groups ? [...a.groups] : undefined }));
    },

    /** @param {string} id */
    getManualApp(id) {
      const found = state.manualApps.find((a) => a.id === id);
      return found ? { ...found, groups: found.groups ? [...found.groups] : undefined } : null;
    },

    /**
     * @param {{ title: string, url: string, kind?: 'app' | 'mcp', description?: string, icon?: string, section?: string, groups?: string[] | string, newTab?: boolean }} input
     * @returns {Promise<ManualApp>}
     */
    async addManualApp(input) {
      const title = String(input?.title ?? '').trim();
      if (!title) throw new Error('title is required');
      const url = validateHttpUrl(input?.url, 'url');
      const kind = input?.kind === 'mcp' ? 'mcp' : 'app';
      const baseSlug = slugify(title, kind);
      const id = ensureUniqueId(baseSlug, state.manualApps.map((a) => a.id));
      const now = new Date().toISOString();
      /** @type {ManualApp} */
      const app = {
        id,
        slug: `manual-${id}`,
        title,
        url,
        kind,
        description: String(input?.description ?? '').trim() || undefined,
        icon: String(input?.icon ?? '').trim() || undefined,
        section: String(input?.section ?? '').trim() || (kind === 'mcp' ? 'mcps' : 'apps'),
        groups: parseGroups(input?.groups),
        newTab: input?.newTab !== false,
        createdAt: now,
        updatedAt: now,
      };
      state.manualApps.push(app);
      await persist();
      return { ...app };
    },

    /**
     * @param {string} id
     * @param {Partial<Omit<ManualApp, 'id' | 'slug' | 'createdAt' | 'updatedAt'>>} patch
     * @returns {Promise<ManualApp | null>}
     */
    async updateManualApp(id, patch) {
      const idx = state.manualApps.findIndex((a) => a.id === id);
      if (idx === -1) return null;
      const current = state.manualApps[idx];
      const kind = patch.kind !== undefined ? (patch.kind === 'mcp' ? 'mcp' : 'app') : current.kind;
      const next = {
        ...current,
        title: patch.title !== undefined ? String(patch.title).trim() || current.title : current.title,
        url: patch.url !== undefined ? validateHttpUrl(patch.url, 'url') : current.url,
        kind,
        description: patch.description !== undefined ? String(patch.description).trim() || undefined : current.description,
        icon: patch.icon !== undefined ? String(patch.icon).trim() || undefined : current.icon,
        section: patch.section !== undefined ? String(patch.section).trim() || (kind === 'mcp' ? 'mcps' : 'apps') : current.section,
        groups: patch.groups !== undefined ? parseGroups(patch.groups) : current.groups,
        newTab: patch.newTab !== undefined ? Boolean(patch.newTab) : current.newTab,
        updatedAt: new Date().toISOString(),
      };
      state.manualApps[idx] = next;
      await persist();
      return { ...next };
    },

    /** @param {string} id */
    async removeManualApp(id) {
      const before = state.manualApps.length;
      state.manualApps = state.manualApps.filter((a) => a.id !== id);
      if (state.manualApps.length === before) return false;
      await persist();
      return true;
    },
  };
}

function ensureUniqueId(base, existingIds) {
  const set = new Set(existingIds);
  if (!set.has(base)) return base;
  let n = 2;
  while (set.has(`${base}-${n}`)) n += 1;
  return `${base}-${n}`;
}
