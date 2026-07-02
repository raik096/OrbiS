/**
 * OrbiS — Profile Manager (Pillar D: lightweight local-first identity)
 *
 * Anonymous, zero-friction onboarding: on first launch a secure local profile
 * is created with a random cryptographic user hash. No network, no form, no
 * password. The hash is an opaque device-local identity that a future cloud
 * sync can adopt via linkAccount(token) without migrating any data.
 *
 * Essential data schema (nothing else is ever persisted):
 *   {
 *     version:    1,
 *     userHash:   "64-hex-char SHA-256 digest",
 *     createdAt:  ISO-8601 string,
 *     linkedToken: string|null,     // set when the user links a remote account
 *     discoveredAreas: string[],    // grid-keys of scanned areas (~1.1 km cells)
 *     config: { ... }               // user's app customizations
 *   }
 *
 * Trophy state lives in achievement-manager.js under its own key — the two
 * modules share only the storage abstraction, not state.
 */

import storage from './storage.js';

const PROFILE_KEY = 'profile';
const SCHEMA_VERSION = 1;

/** Hard cap on stored grid-keys — a walking user generates ~1 per 1.1 km. */
const MAX_GRID_KEYS = 2000;

/**
 * Schema guard passed to storage.get(). Rejects truncated or foreign objects
 * so a corrupted write can never poison the app state.
 * @param {*} p
 * @returns {boolean}
 */
function _isValidProfile(p) {
  return (
    p &&
    typeof p === 'object' &&
    p.version === SCHEMA_VERSION &&
    typeof p.userHash === 'string' &&
    p.userHash.length === 64 &&
    Array.isArray(p.discoveredAreas) &&
    typeof p.config === 'object'
  );
}

/**
 * Generate a 64-hex-char anonymous user hash.
 * SHA-256 over 32 CSPRNG bytes when SubtleCrypto is available (secure
 * contexts: https / capacitor://localhost). Falls back to raw CSPRNG hex on
 * older WebViews without crypto.subtle — equally unguessable, just not a digest.
 * @returns {Promise<string>}
 */
async function _generateUserHash() {
  const seed = crypto.getRandomValues(new Uint8Array(32));

  if (crypto.subtle?.digest) {
    const digest = await crypto.subtle.digest('SHA-256', seed);
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  return [...seed].map((b) => b.toString(16).padStart(2, '0')).join('');
}

class ProfileManager {
  constructor() {
    /** @type {Object|null} In-memory working copy of the profile. */
    this._profile = null;
    this._initPromise = null;
  }

  /**
   * Load the profile from storage, creating an anonymous one on first launch.
   * Idempotent — concurrent callers share one initialization.
   * @returns {Promise<Object>} the active profile
   */
  init() {
    if (this._initPromise) return this._initPromise;

    this._initPromise = (async () => {
      const stored = await storage.get(PROFILE_KEY, { validate: _isValidProfile });

      if (stored) {
        this._profile = stored;
      } else {
        this._profile = {
          version: SCHEMA_VERSION,
          userHash: await _generateUserHash(),
          createdAt: new Date().toISOString(),
          linkedToken: null,
          discoveredAreas: [],
          config: {},
        };
        await storage.set(PROFILE_KEY, this._profile);
        console.log('[ProfileManager] Anonymous local profile created');
      }

      return this._profile;
    })();

    return this._initPromise;
  }

  /** @returns {string|null} the anonymous user hash */
  getUserHash() {
    return this._profile?.userHash || null;
  }

  /**
   * Record a discovered area grid-key (deduplicated, capped).
   * @param {string} gridKey - e.g. "44.49_11.34"
   * @returns {Promise<boolean>} true if the area was new
   */
  async addDiscoveredArea(gridKey) {
    if (!this._profile || !gridKey) return false;
    if (this._profile.discoveredAreas.includes(gridKey)) return false;

    this._profile.discoveredAreas.push(gridKey);
    if (this._profile.discoveredAreas.length > MAX_GRID_KEYS) {
      this._profile.discoveredAreas = this._profile.discoveredAreas.slice(-MAX_GRID_KEYS);
    }
    await storage.set(PROFILE_KEY, this._profile);
    return true;
  }

  /** @returns {number} count of distinct areas the user has scanned */
  getDiscoveredAreaCount() {
    return this._profile?.discoveredAreas.length || 0;
  }

  /**
   * Read a config value.
   * @param {string} key
   * @param {*} [fallback]
   */
  getConfig(key, fallback = null) {
    return this._profile?.config?.[key] ?? fallback;
  }

  /**
   * Persist a config value.
   * @param {string} key
   * @param {*} value - JSON-serializable
   */
  async setConfig(key, value) {
    if (!this._profile) return;
    this._profile.config[key] = value;
    await storage.set(PROFILE_KEY, this._profile);
  }

  /**
   * Link this anonymous profile to a remote account token.
   * The local userHash is retained so past discoveries stay attributed.
   * @param {string} token
   */
  async linkAccount(token) {
    if (!this._profile || typeof token !== 'string' || !token) return;
    this._profile.linkedToken = token;
    await storage.set(PROFILE_KEY, this._profile);
    console.log('[ProfileManager] Profile linked to remote account');
  }
}

/** App-wide singleton — import this, never instantiate ProfileManager. */
const profileManager = new ProfileManager();
export default profileManager;
