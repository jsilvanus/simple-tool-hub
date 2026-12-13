// Per-user invocation limits: a sliding one-minute call window and a concurrency cap, held in
// memory. Keys are user subjects ('anonymous' when the gateway does not authenticate). Idle keys
// are swept lazily on acquire, so no timer is needed. See docs/mcp-gateway-plan.md section 4.

export const LIMIT_WINDOW_MS = 60_000;

/**
 * @typedef {{ ok: true, release: () => void }} Granted
 * @typedef {{ ok: false, reason: 'rate' | 'concurrency' }} Refused
 * @typedef {Granted | Refused} Slot
 */

/**
 * @param {{ perMinute: number, maxConcurrent: number, now?: () => number }} options
 */
export function createUserLimiter({ perMinute, maxConcurrent, now = () => Date.now() }) {
  /** @type {Map<string, { calls: number[], inflight: number }>} */
  const entries = new Map();
  let lastSweep = now();

  /** @param {{ calls: number[] }} entry @param {number} t */
  function prune(entry, t) {
    const cutoff = t - LIMIT_WINDOW_MS;
    while (entry.calls.length > 0 && entry.calls[0] <= cutoff) entry.calls.shift();
  }

  /** Drops keys with no calls in the window and nothing in flight. At most once per window. */
  function sweep(t) {
    if (t - lastSweep < LIMIT_WINDOW_MS) return;
    lastSweep = t;
    for (const [key, entry] of entries) {
      prune(entry, t);
      if (entry.inflight === 0 && entry.calls.length === 0) entries.delete(key);
    }
  }

  return {
    /**
     * Takes a slot for one invocation. The caller must call `release()` exactly when the call ends;
     * a refused call is not counted in the window.
     * @param {string} key
     * @returns {Slot}
     */
    acquire(key) {
      const t = now();
      sweep(t);
      let entry = entries.get(key);
      if (!entry) {
        entry = { calls: [], inflight: 0 };
        entries.set(key, entry);
      }
      prune(entry, t);
      if (entry.inflight >= maxConcurrent) return { ok: false, reason: 'concurrency' };
      if (entry.calls.length >= perMinute) return { ok: false, reason: 'rate' };
      entry.calls.push(t);
      entry.inflight += 1;
      const owned = entry;
      let released = false;
      return {
        ok: true,
        release() {
          if (released) return;
          released = true;
          owned.inflight -= 1;
        },
      };
    },

    /** Number of keys currently tracked (for tests and diagnostics). */
    size() {
      return entries.size;
    },
  };
}
