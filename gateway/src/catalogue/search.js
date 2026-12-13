// Keyword search over capability id, title and description. No embeddings: each query term adds
// points for every field that contains it (id 3, title 2, description 1). Results are ordered by
// score, then id, so the same query always gives the same list.

export const DEFAULT_SEARCH_LIMIT = 20;
export const MAX_SEARCH_LIMIT = 50;

/**
 * @param {{ id: string, title: string, description: string }} capability
 * @param {string[]} terms lower-cased query terms
 */
export function scoreCapability(capability, terms) {
  const id = capability.id.toLowerCase();
  const title = capability.title.toLowerCase();
  const description = capability.description.toLowerCase();
  let score = 0;
  for (const term of terms) {
    if (id.includes(term)) score += 3;
    if (title.includes(term)) score += 2;
    if (description.includes(term)) score += 1;
  }
  return score;
}

/**
 * Ranks capabilities for a query. An empty query lists every candidate, ordered by id.
 * @template {{ id: string, title: string, description: string, serverId: string }} T
 * @param {T[]} candidates
 * @param {{ query: string, server?: string, limit?: number }} options
 * @returns {T[]}
 */
export function rankCapabilities(candidates, { query, server, limit = DEFAULT_SEARCH_LIMIT }) {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const scored = [];
  for (const capability of candidates) {
    if (server !== undefined && capability.serverId !== server) continue;
    const score = terms.length === 0 ? 0 : scoreCapability(capability, terms);
    if (terms.length > 0 && score === 0) continue;
    scored.push({ capability, score });
  }
  scored.sort((a, b) => (b.score - a.score) || (a.capability.id < b.capability.id ? -1 : a.capability.id > b.capability.id ? 1 : 0));
  return scored.slice(0, Math.min(limit, MAX_SEARCH_LIMIT)).map((entry) => entry.capability);
}
