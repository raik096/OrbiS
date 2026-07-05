/**
 * OrbiS — Persistent Storage Abstraction
 *
 * Single choke-point for all local persistence (profile, trophies, config).
 *
 * Why not raw localStorage?
 *   Android WebView may evict localStorage under low-memory / low-disk
 *   pressure, and writes can silently fail when the quota is exhausted.
 *   This module layers three defences:
 *
 *   1. Backend probing — prefers the Capacitor Preferences plugin when the
 *      native bridge exposes it (survives WebView data pressure), falls back
 *      to localStorage, and finally to an in-memory Map so the app never
 *      crashes even in fully storage-less contexts (private mode, etc.).
 *   2. Write verification — every localStorage write is read back and
 *      compared; a mismatch downgrades to the in-memory mirror for the
 *      session instead of losing data silently.
 *   3. Schema verification — get() accepts a `validate` callback; corrupted
 *      or truncated JSON never propagates to callers, it returns the
 *      fallback value instead.
 *
 * All keys are namespaced with 'orbis:' to avoid collisions with Leaflet
 * or third-party libraries sharing the WebView origin.
 */

const NS = 'orbis:';

/** In-memory mirror — last-resort backend and safety net for failed writes. */
const _memory = new Map();

/**
 * Maximum number of entries kept in the in-memory mirror. When exceeded the
 * oldest entry (insertion order) is evicted. 500 entries × ~1 KB each ≈ 500 KB
 * — large enough to cover any session without unbounded growth.
 */
const MAX_MEMORY_ENTRIES = 500;

/** Set to true once a localStorage write fails verification. */
let _localStorageBroken = false;

/**
 * Resolve the native Capacitor Preferences plugin if the bridge exposes it.
 * Accessed via the window global (not an import) so the web bundle does not
 * depend on a plugin that may not be installed.
 * @returns {Object|null}
 */
function _capacitorPreferences() {
  try {
    const cap = window.Capacitor;
    if (cap?.isPluginAvailable?.('Preferences')) {
      return cap.Plugins?.Preferences || null;
    }
  } catch (_) { /* bridge not present — web build */ }
  return null;
}

/**
 * Verified localStorage write. Returns false when the value did not persist
 * (quota exhausted, private mode, WebView eviction race).
 * @param {string} key
 * @param {string} serialized
 * @returns {boolean}
 */
function _verifiedLocalWrite(key, serialized) {
  try {
    localStorage.setItem(key, serialized);
    return localStorage.getItem(key) === serialized;
  } catch (_) {
    return false;
  }
}

const storage = {
  /**
   * Read and parse a stored value.
   *
   * @param {string} key - Unnamespaced key (e.g. 'profile')
   * @param {Object} [opts]
   * @param {*} [opts.fallback=null] - Returned when missing or corrupted
   * @param {(parsed: *) => boolean} [opts.validate] - Schema guard; a falsy
   *        return treats the stored value as corrupted.
   * @returns {Promise<*>}
   */
  async get(key, { fallback = null, validate } = {}) {
    const nsKey = NS + key;

    let raw = null;

    const prefs = _capacitorPreferences();
    if (prefs) {
      try {
        raw = (await prefs.get({ key: nsKey }))?.value ?? null;
      } catch (_) { /* fall through to web backends */ }
    }

    if (raw === null && !_localStorageBroken) {
      try {
        raw = localStorage.getItem(nsKey);
      } catch (_) { /* private mode / disabled */ }
    }

    if (raw === null && _memory.has(nsKey)) {
      raw = _memory.get(nsKey);
    }

    if (raw === null) return fallback;

    try {
      const parsed = JSON.parse(raw);
      if (validate && !validate(parsed)) {
        console.warn(`[Storage] Schema validation failed for "${key}" — using fallback`);
        return fallback;
      }
      return parsed;
    } catch (_) {
      console.warn(`[Storage] Corrupted JSON for "${key}" — using fallback`);
      return fallback;
    }
  },

  /**
   * Serialize and persist a value across every available backend.
   * The in-memory mirror is always updated, so reads within the session are
   * consistent even when durable persistence fails.
   *
   * @param {string} key
   * @param {*} value - Must be JSON-serializable
   * @returns {Promise<boolean>} true when at least one durable backend accepted the write
   */
  async set(key, value) {
    const nsKey = NS + key;
    const serialized = JSON.stringify(value);

    // Session-consistent mirror, updated unconditionally.
    _memory.set(nsKey, serialized);

    // Evict the oldest entry when the mirror exceeds its cap so a long
    // session doesn't accumulate hundreds of stale cache blobs.
    if (_memory.size > MAX_MEMORY_ENTRIES) {
      _memory.delete(_memory.keys().next().value);
    }
    let durable = false;

    const prefs = _capacitorPreferences();
    if (prefs) {
      try {
        await prefs.set({ key: nsKey, value: serialized });
        durable = true;
      } catch (_) { /* native write failed — try web storage */ }
    }

    if (!_localStorageBroken) {
      if (_verifiedLocalWrite(nsKey, serialized)) {
        durable = true;
      } else {
        _localStorageBroken = true;
        console.warn('[Storage] localStorage write failed verification — in-memory mode for this session');
      }
    }

    return durable;
  },

  /**
   * Remove a key from every backend.
   * @param {string} key
   * @returns {Promise<void>}
   */
  async remove(key) {
    const nsKey = NS + key;
    _memory.delete(nsKey);

    const prefs = _capacitorPreferences();
    if (prefs) {
      try { await prefs.remove({ key: nsKey }); } catch (_) { /* ignore */ }
    }
    try { localStorage.removeItem(nsKey); } catch (_) { /* ignore */ }
  },
};

export default storage;
