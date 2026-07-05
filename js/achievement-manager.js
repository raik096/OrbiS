/**
 * OrbiS — Achievement & Trophy Engine (Pillar C)
 *
 * Fully encapsulated gamification layer. The radar pipeline reports each
 * successful scan via recordDiscoveries(facts); this module classifies the
 * facts into progress buckets, persists distinct-site tallies, and fires
 * unlock callbacks when a trophy threshold is crossed.
 *
 * Distinctness guarantee: progress counts unique Wikidata Q-ids per bucket,
 * so re-scanning the Colosseum ten times still counts as ONE Roman site.
 *
 * Persistence goes through js/storage.js (verified writes + in-memory
 * fallback), so trophies survive Android low-memory localStorage eviction
 * whenever a durable backend is available, and never crash when it isn't.
 */

import storage from './storage.js';

const STATE_KEY = 'achievements';
const SCHEMA_VERSION = 1;

/**
 * Trophy REGISTRY — the single place trophies are defined. Adding a trophy
 * is ONE entry here; the toast, the Trophy Room grid, progress bars, rarity
 * styling and persistence all follow from the data. Never touch UI code.
 *
 * Fields:
 *   id       — stable slug (also the persistence key — never rename)
 *   title    — display name (Italian)
 *   icon     — the trophy's "art" (emoji glyph; swap for an image ref later
 *              by adding e.g. `art: '/trophies/centurione.webp'` — the room
 *              prefers `art` when present)
 *   description — earned-state copy
 *   rarity   — 'common' | 'rare' | 'legendary' (drives the aged-gold styling)
 *   bucket   — progress counter the trophy reads from. Buckets are derived
 *              from a fact's `genre` (see wikidata-radar.js classifier) plus
 *              an era split for war sites:
 *                war-ancient  — war facts with year < 1900 or no year
 *                war-modern   — war facts with year ≥ 1900
 *                biography / love / folklore — direct genre buckets
 *   target   — distinct sites required to unlock.
 *
 * SEAM (future trophy kinds): every entry today is implicitly
 * `kind: 'collection'` (distinct-Q-id counting). Streak or weekly-objective
 * trophies would add a `kind` field and their own tally source in
 * recordDiscoveries — the room renders from getTrophyBoard() regardless.
 */
export const TROPHIES = [
  {
    id: 'il-centurione',
    title: 'Il Centurione',
    icon: '🏛️',
    description: 'Hai scoperto 3 siti distinti di battaglie e strutture militari antiche.',
    rarity: 'rare',
    bucket: 'war-ancient',
    target: 3,
  },
  {
    id: 'cronista-grande-guerra',
    title: 'Cronista della Grande Guerra',
    icon: '🎖️',
    description: 'Hai sbloccato 3 zone di conflitti moderni.',
    rarity: 'rare',
    bucket: 'war-modern',
    target: 3,
  },
  {
    id: 'custode-del-folklore',
    title: 'Custode del Folklore',
    icon: '🌙',
    description: 'Hai scansionato 3 aree legate a miti e leggende popolari.',
    rarity: 'legendary',
    bucket: 'folklore',
    target: 3,
  },
  {
    id: 'biografo-errante',
    title: 'Il Biografo Errante',
    icon: '🖋️',
    description: 'Hai visitato 3 dimore storiche o luoghi di vite illustri.',
    rarity: 'common',
    bucket: 'biography',
    target: 3,
  },
  {
    id: 'cuore-antico',
    title: 'Cuore Antico',
    icon: '💞',
    description: 'Hai riscoperto 3 luoghi di amori e alleanze dinastiche.',
    rarity: 'legendary',
    bucket: 'love',
    target: 3,
  },
];

/**
 * Schema guard for persisted state.
 * @param {*} s
 * @returns {boolean}
 */
function _isValidState(s) {
  return (
    s &&
    typeof s === 'object' &&
    s.version === SCHEMA_VERSION &&
    s.buckets && typeof s.buckets === 'object' &&
    s.unlocked && typeof s.unlocked === 'object'
  );
}

/**
 * Derive the progress bucket for a single radar fact.
 * @param {{genre?: string, year?: string|null}} fact
 * @returns {string|null} bucket id, or null when the fact tracks no trophy
 */
function _bucketForFact(fact) {
  const genre = fact.genre || 'heritage';

  if (genre === 'war') {
    // "1918" → modern; "52 a.C." / unknown → ancient (a.C. never parses ≥ 1900)
    const y = parseInt(fact.year, 10);
    const isModern = Number.isFinite(y) && y >= 1900 && !String(fact.year).includes('a.C.');
    return isModern ? 'war-modern' : 'war-ancient';
  }

  if (genre === 'biography' || genre === 'love' || genre === 'folklore') {
    return genre;
  }

  return null; // generic heritage sites don't feed a trophy (yet)
}

class AchievementManager {
  constructor() {
    /**
     * Working state.
     * buckets:  { [bucketId]: string[] }  — distinct Q-ids discovered
     * unlocked: { [trophyId]: ISO date }  — unlock timestamps
     */
    this._state = null;
    this._initPromise = null;

    /** @type {Array<(trophy: Object) => void>} */
    this._unlockListeners = [];
  }

  /**
   * Load persisted trophy state. Idempotent.
   * @returns {Promise<void>}
   */
  init() {
    if (this._initPromise) return this._initPromise;

    this._initPromise = (async () => {
      this._state = await storage.get(STATE_KEY, {
        validate: _isValidState,
        fallback: null,
      }) || { version: SCHEMA_VERSION, buckets: {}, unlocked: {} };
    })();

    return this._initPromise;
  }

  /**
   * Subscribe to trophy unlocks (e.g. to show a toast).
   * @param {(trophy: {id,title,icon,description}) => void} listener
   * @returns {() => void} unsubscribe
   */
  onUnlock(listener) {
    this._unlockListeners.push(listener);
    return () => {
      this._unlockListeners = this._unlockListeners.filter((l) => l !== listener);
    };
  }

  /**
   * Report a successful radar scan. Classifies each fact into its bucket,
   * updates distinct-site tallies, persists, and fires unlock callbacks for
   * every trophy that just crossed its threshold.
   *
   * @param {Array<{qid:string, genre?:string, year?:string|null}>} facts
   * @returns {Promise<Array>} trophies newly unlocked by this scan
   */
  async recordDiscoveries(facts) {
    await this.init();
    if (!Array.isArray(facts) || facts.length === 0) return [];

    let changed = false;

    for (const fact of facts) {
      if (!fact?.qid) continue;
      const bucket = _bucketForFact(fact);
      if (!bucket) continue;

      const ids = (this._state.buckets[bucket] ||= []);
      if (!ids.includes(fact.qid)) {
        ids.push(fact.qid);
        // Cap each bucket: once a trophy is unlocked there's no need to track
        // more Q-ids than the target + a small headroom for the progress display.
        const trophy = TROPHIES.find((t) => t.bucket === bucket);
        const cap = trophy ? trophy.target + 10 : 50;
        if (ids.length > cap) ids.splice(0, ids.length - cap);
        changed = true;
      }
    }

    if (!changed) return [];

    // Evaluate thresholds BEFORE persisting so a storage failure can't
    // permanently swallow an unlock (state is retried on next scan).
    const newlyUnlocked = [];
    for (const trophy of TROPHIES) {
      if (this._state.unlocked[trophy.id]) continue;
      const progress = this._state.buckets[trophy.bucket]?.length || 0;
      if (progress >= trophy.target) {
        this._state.unlocked[trophy.id] = new Date().toISOString();
        newlyUnlocked.push(trophy);
      }
    }

    await storage.set(STATE_KEY, this._state);

    for (const trophy of newlyUnlocked) {
      console.log(`[AchievementManager] 🏆 Trophy unlocked: ${trophy.title}`);
      for (const listener of this._unlockListeners) {
        try { listener(trophy); } catch (err) { console.error('[AchievementManager] Unlock listener failed:', err); }
      }
    }

    return newlyUnlocked;
  }

  /**
   * Full trophy board for a future achievements screen.
   * @returns {Array<{id,title,icon,description,target,progress,unlockedAt}>}
   */
  getTrophyBoard() {
    return TROPHIES.map((t) => ({
      ...t,
      progress: Math.min(t.target, this._state?.buckets[t.bucket]?.length || 0),
      unlockedAt: this._state?.unlocked[t.id] || null,
    }));
  }

  /** @returns {number} count of unlocked trophies */
  getUnlockedCount() {
    return Object.keys(this._state?.unlocked || {}).length;
  }
}

/** App-wide singleton — import this, never instantiate AchievementManager. */
const achievementManager = new AchievementManager();
export default achievementManager;
