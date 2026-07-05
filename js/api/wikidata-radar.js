/**
 * OrbiS — Wikidata Historical Data Layer
 *
 * Two entry points:
 *   fetchGhostsOfHistory(lat, lng, radiusKm, signal) — all historical events
 *     in range, categorized (instance-of class, part-of conflict, time) and
 *     tagged with a narrative genre for the AI personas + trophy buckets.
 *   findNearestEvent(lat, lng) — the single closest event with distance and
 *     compass bearing, searched over a wide radius so the radar UI always
 *     has something to point at even when nothing is in scan range.
 *
 * Robustness contract (the WDQS endpoint is slow and rate-limited):
 *   - Descriptive User-Agent on every request (WDQS policy requirement —
 *     anonymous UAs get throttled aggressively).
 *   - 15 s per-attempt timeout chained to the caller's AbortSignal.
 *   - Exponential back-off retry on HTTP 429/503.
 *   - Errors NEVER reach the UI as throws: fetchGhostsOfHistory resolves []
 *     and findNearestEvent resolves null. The only exception is AbortError,
 *     rethrown so radar-manager can distinguish clean cancellation.
 *   - Two-tier cache keyed by coarse geohash (precision 6 ≈ 1.2 km cell):
 *     in-memory promise map for the session, plus a Preferences/localStorage
 *     tier via storage.js with a TTL, so re-opening the app on the same
 *     street corner doesn't re-hit the endpoint at all.
 *
 * Italian-first: label language preference "it,en" — near-complete Italian
 * coverage for historical entities in Italy, English fallback elsewhere.
 */

import storage from '../storage.js';
import { geohash, haversineDistance, bearing, compassDirection } from '../geo-math.js';

const SPARQL_ENDPOINT = 'https://query.wikidata.org/sparql';
const USER_AGENT = 'OrbiS-HistoricalRadar/1.0 (https://github.com/raik096/OrbiS; contact: alazzari@tai.it)';

const LANG_PRIORITY = 'it,en';

/**
 * Max result rows — MEMORY GUARD, do not raise.
 * A 10 km test-mode radius over Rome/Paris matches thousands of entities;
 * rows are pre-sorted by proximity (ORDER BY ASC(?dist)) so the 20 kept are
 * always the structurally most relevant.
 */
const RESULT_LIMIT = 20;

/**
 * Staged search radii for findNearestEvent — "the radar is never empty".
 * A single 50 km around-query is too expensive for WDQS in sparse areas
 * (measured: 15 s timeout in rural Tuscany); small stages answer fast near
 * civilization and only the rare true void pays for the wide pass.
 */
const NEAREST_SEARCH_STAGES_KM = [10, 25, 50];

/** Retry config */
const MAX_RETRIES = 3;
const INITIAL_BACKOFF_MS = 2000;

/** Hard timeout per fetch attempt (4G dead-zone guard). */
const FETCH_TIMEOUT_MS = 15000;

/** TTL for the durable (Preferences/localStorage) cache tier. */
const PERSISTED_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 h — history doesn't move

/** Geohash precision for cache keys. 6 chars ≈ 1.2 km × 0.6 km cell. */
const CACHE_GEOHASH_PRECISION = 6;

/**
 * Historical entity type allowlist (Wikidata Q-ids), matched via P31/P279*.
 * Curated: prevents shops/transport noise from polluting the radar.
 */
const HISTORICAL_TYPES = [
  'wd:Q178561',   // battle
  'wd:Q198',      // war
  'wd:Q839954',   // archaeological site
  'wd:Q483242',   // monument
  'wd:Q7777567',  // historical event
  'wd:Q23413',    // castle
  'wd:Q57821',    // fortification
  'wd:Q3010369',  // historical landmark
  'wd:Q2065736',  // cultural property
  'wd:Q16748867', // historic district
  'wd:Q3947',     // historic house
].join(' ');

// ---------------------------------------------------------------------------
// Genre classification (Pillar B)
//
// Two-stage classifier:
//   1. Structural — the matched Wikidata P31/P279 class (strongest signal).
//   2. Lexical    — Italian/English keyword scan over label + description,
//      which catches genres Wikidata typing can't express (love stories,
//      folklore) and refines ambiguous classes.
// ---------------------------------------------------------------------------

/** Structural mapping: matched class Q-id → genre. */
const TYPE_GENRE = {
  Q178561: 'war',       // battle
  Q198: 'war',          // war
  Q57821: 'war',        // fortification
  Q3947: 'biography',   // historic house — lived-in places tell human stories
  Q23413: 'biography',  // castle — dynastic residence
  // monument / archaeological site / event / landmark / cultural property /
  // district → default 'heritage', refined by keywords below.
};

/**
 * Lexical patterns, checked in priority order. Love and folklore come first:
 * they have no reliable Wikidata class, so keywords are their only signal
 * and must win over the broad structural defaults.
 */
const GENRE_KEYWORDS = [
  { genre: 'love',      re: /\bamor|amant[ei]|nozze|matrimoni|sposaliz|fidanza|love\b|wedding|betroth/i },
  { genre: 'folklore',  re: /leggend|mitolog|\bmit[oi]\b|folclor|folklor|fantasm|spettr|miracol|appariz|legend|myth|haunt|ghost/i },
  { genre: 'war',       re: /battagli|guerr|assedi|milit|legion|caserm|trincea|eccidi|battle|war\b|siege|garrison/i },
  { genre: 'biography', re: /casa natale|dimora|\bnacque\b|\bvisse\b|\bmorì\b|poeta|scrittor|pittor|scienziat|birthplace|residence of/i },
];

/**
 * Classify a fact into a narrative genre.
 * @param {string[]} typeQids - matched HISTORICAL_TYPES Q-ids for this item
 * @param {string} name
 * @param {string} description
 * @returns {'war'|'biography'|'love'|'folklore'|'heritage'}
 */
export function classifyGenre(typeQids, name, description) {
  const text = `${name} ${description}`;

  for (const { genre, re } of GENRE_KEYWORDS) {
    if (re.test(text)) return genre;
  }
  for (const qid of typeQids) {
    if (TYPE_GENRE[qid]) return TYPE_GENRE[qid];
  }
  return 'heritage';
}

// ---------------------------------------------------------------------------
// SPARQL construction
// ---------------------------------------------------------------------------

/**
 * Build the around-query.
 *
 * Categorization triples:
 *   ?type       — the matched historical class (instance-of, via P31/P279*)
 *   ?partOfLabel — P361 "part of" (e.g. a battle's parent war); the label
 *                  service auto-binds ?partOfLabel because ?partOf is selected
 *   ?pointInTime / ?inception — P585 preferred for events, P571 for
 *                  structures; both optional, merged client-side
 *   ?location   — P625 WKT point, needed for bearing math client-side
 *
 * @param {number} lat
 * @param {number} lng
 * @param {number} radiusKm
 * @param {number} limit
 * @returns {string}
 */
export function buildQuery(lat, lng, radiusKm, limit = RESULT_LIMIT) {
  return `
SELECT ?item ?itemLabel ?itemDescription ?dist ?type ?location ?inception ?pointInTime ?partOf ?partOfLabel WHERE {
  SERVICE wikibase:around {
    ?item wdt:P625 ?location .
    bd:serviceParam wikibase:center "Point(${lng} ${lat})"^^geo:wktLiteral .
    bd:serviceParam wikibase:radius "${radiusKm}" .
    bd:serviceParam wikibase:distance ?dist .
  }
  ?item wdt:P31/wdt:P279* ?type .
  VALUES ?type { ${HISTORICAL_TYPES} }
  OPTIONAL { ?item wdt:P571 ?inception . }
  OPTIONAL { ?item wdt:P585 ?pointInTime . }
  OPTIONAL { ?item wdt:P361 ?partOf . }
  SERVICE wikibase:label { bd:serviceParam wikibase:language "${LANG_PRIORITY}". }
}
ORDER BY ASC(?dist)
LIMIT ${limit}
`.trim();
}

// ---------------------------------------------------------------------------
// Transport: timeout + retry + back-off
// ---------------------------------------------------------------------------

/**
 * Execute a SPARQL fetch with timeout and retry logic.
 * @param {string} sparql
 * @param {AbortSignal|null} signal
 * @param {number} attempt
 * @returns {Promise<Object>} raw SPARQL JSON
 */
async function fetchSparql(sparql, signal, attempt = 0) {
  const url = `${SPARQL_ENDPOINT}?query=${encodeURIComponent(sparql)}`;

  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

  // Per-attempt timeout controller, chained to the caller's AbortSignal.
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  const onCallerAbort = () => controller.abort();
  signal?.addEventListener('abort', onCallerAbort, { once: true });

  let response;
  try {
    response = await fetch(url, {
      signal: controller.signal,
      headers: {
        Accept: 'application/sparql-results+json',
        'User-Agent': USER_AGENT,
      },
    });
  } catch (err) {
    // Distinguish caller cancellation (clean abort) from our own timeout.
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (err.name === 'AbortError') {
      throw new Error(`Wikidata timeout dopo ${FETCH_TIMEOUT_MS / 1000}s — area temporaneamente offline`);
    }
    throw new Error(`Wikidata network error: ${err.message}`);
  } finally {
    clearTimeout(timeoutId);
    signal?.removeEventListener('abort', onCallerAbort);
  }

  // Rate limit or transient server error → retry with back-off
  if ((response.status === 429 || response.status === 503) && attempt < MAX_RETRIES) {
    const delay = INITIAL_BACKOFF_MS * Math.pow(2, attempt);
    console.warn(`[RadarQuery] HTTP ${response.status} — retrying in ${delay}ms (attempt ${attempt + 1}/${MAX_RETRIES})`);
    await new Promise((res) => setTimeout(res, delay));
    return fetchSparql(sparql, signal, attempt + 1);
  }

  if (!response.ok) {
    throw new Error(`Wikidata SPARQL error: HTTP ${response.status}`);
  }

  return response.json();
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

/** Parse a WKT "Point(lon lat)" literal into {lat, lng}. */
function parseWktPoint(wkt) {
  const m = /Point\(([-\d.]+)\s+([-\d.]+)\)/.exec(wkt || '');
  return m ? { lng: parseFloat(m[1]), lat: parseFloat(m[2]) } : null;
}

/** Normalize a Wikidata date literal to a display year ("1918" / "52 a.C."). */
function parseYear(rawDate) {
  const m = (rawDate || '').match(/^(-?\d{1,4})/);
  if (!m) return null;
  const y = parseInt(m[1], 10);
  return y < 0 ? `${Math.abs(y)} a.C.` : `${y}`;
}

/**
 * Parse SPARQL bindings into a clean array of categorized facts.
 *
 * An item matching several classes / several part-of parents yields one row
 * per combination; the first pass folds rows into one entry per Q-id.
 *
 * @param {Object} data - raw SPARQL JSON response
 * @returns {Array<{qid, name, description, year, lat, lng, distM, partOf, genre}>}
 */
export function parseBindings(data) {
  const bindings = data?.results?.bindings;
  if (!Array.isArray(bindings)) return [];

  const byQid = new Map();

  for (const b of bindings) {
    const qid = b.item?.value?.split('/').pop();
    if (!qid) continue;

    const typeQid = b.type?.value?.split('/').pop();

    if (byQid.has(qid)) {
      const entry = byQid.get(qid);
      if (typeQid && !entry.typeQids.includes(typeQid)) entry.typeQids.push(typeQid);
      // A later row may carry the part-of the first row lacked.
      if (!entry.partOf && b.partOfLabel?.value) entry.partOf = b.partOfLabel.value;
      continue;
    }

    const name = b.itemLabel?.value || '';
    const description = b.itemDescription?.value || '';

    // Skip label-less entries (name resolved to the bare Q-id).
    if (!name || /^Q\d+$/.test(name)) continue;

    const coords = parseWktPoint(b.location?.value);

    byQid.set(qid, {
      qid,
      name,
      description,
      // P585 (point in time) is the semantically right date for events;
      // P571 (inception) is the fallback for structures.
      year: parseYear(b.pointInTime?.value) ?? parseYear(b.inception?.value),
      lat: coords?.lat ?? null,
      lng: coords?.lng ?? null,
      distM: b.dist?.value ? Math.round(parseFloat(b.dist.value) * 1000) : null,
      partOf: b.partOfLabel?.value || null, // parent war/conflict/complex
      typeQids: typeQid ? [typeQid] : [],
    });
  }

  const results = [];
  for (const entry of byQid.values()) {
    const { typeQids, ...fact } = entry;
    fact.genre = classifyGenre(typeQids, fact.name, fact.description);
    results.push(fact);
  }
  return results;
}

// ---------------------------------------------------------------------------
// Two-tier cache: in-memory promise map + durable storage with TTL
// ---------------------------------------------------------------------------

/** Session tier: cache key → Promise<Array>. Shares in-flight fetches too. */
const _memoryCache = new Map();

/**
 * Read the durable tier. Returns null on miss, expiry, or malformed entry.
 * @param {string} key
 * @returns {Promise<Array|null>}
 */
async function _readDurableCache(key) {
  const entry = await storage.get(`wdcache_${key}`, {
    validate: (e) => e && typeof e.ts === 'number' && Array.isArray(e.facts),
  });
  if (!entry) return null;
  if (Date.now() - entry.ts > PERSISTED_CACHE_TTL_MS) {
    storage.remove(`wdcache_${key}`); // lazy eviction
    return null;
  }
  return entry.facts;
}

/** Write the durable tier (best-effort, never blocks the caller). */
function _writeDurableCache(key, facts) {
  storage.set(`wdcache_${key}`, { ts: Date.now(), facts }).catch(() => {});
}

/**
 * Cache-through fetch shared by both public entry points.
 * @param {string} key - geohash-based cache key
 * @param {string} sparql
 * @param {AbortSignal|null} signal
 * @returns {Promise<Array>}
 */
function cachedQuery(key, sparql, signal) {
  if (_memoryCache.has(key)) return _memoryCache.get(key);

  const promise = (async () => {
    const durable = await _readDurableCache(key);
    if (durable) return durable;

    try {
      const facts = parseBindings(await fetchSparql(sparql, signal));
      _writeDurableCache(key, facts);
      return facts;
    } catch (err) {
      _memoryCache.delete(key); // failed entry must be retried next time
      if (err.name === 'AbortError') {
        // Don't propagate AbortError through a shared promise: a second caller
        // sharing this in-flight promise has its own (non-aborted) signal and
        // should receive [] rather than an error it never requested. The first
        // caller's own `if (signal.aborted) return` checks in _runScan are the
        // clean-cancellation path for that caller.
        return [];
      }
      console.error('[RadarQuery] query failed:', err);
      return []; // robustness contract: never throw network errors to the UI
    }
  })();

  _memoryCache.set(key, promise);
  // Session-tier expiry: allow a fresh look after 10 minutes on revisit.
  setTimeout(() => _memoryCache.delete(key), 10 * 60 * 1000);

  return promise;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Fetch all historical entities near the given coordinates.
 *
 * @param {number} lat
 * @param {number} lng
 * @param {number} [radiusKm=0.5]
 * @param {AbortSignal|null} [signal=null]
 * @returns {Promise<Array>} categorized facts — [] on no data OR any failure
 */
export async function fetchGhostsOfHistory(lat, lng, radiusKm = 0.5, signal = null) {
  const cell = geohash(lat, lng, CACHE_GEOHASH_PRECISION);
  const key = `radar_${cell}_${radiusKm}`;
  return cachedQuery(key, buildQuery(lat, lng, radiusKm), signal);
}

/**
 * Find the single closest historical event, however far, with distance and
 * compass bearing from the user. Powers the "never empty" radar needle.
 *
 * @param {number} lat - user latitude
 * @param {number} lng - user longitude
 * @param {AbortSignal|null} [signal=null]
 * @returns {Promise<{event: Object, distanceM: number, bearingDeg: number, direction: string}|null>}
 *          null when nothing exists within NEAREST_SEARCH_RADIUS_KM or on failure
 */
export async function findNearestEvent(lat, lng, signal = null) {
  const cell = geohash(lat, lng, CACHE_GEOHASH_PRECISION);

  // Staged expansion: each stage caches under its own key, so a cell whose
  // 10 km stage succeeded never re-runs the wider (expensive) passes.
  // LIMIT 5, not 1: rows are (item × type × partOf) combinations, and the
  // closest item can be dropped in parsing if label-less — a few spares
  // guarantee a usable result without widening the payload meaningfully.
  let event = null;
  for (const radiusKm of NEAREST_SEARCH_STAGES_KM) {
    const facts = await cachedQuery(
      `nearest_${cell}_${radiusKm}`, buildQuery(lat, lng, radiusKm, 5), signal);
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (facts[0]) { event = facts[0]; break; }
  }
  if (!event) return null;

  // Bearing needs coordinates; SPARQL dist is authoritative but we recompute
  // from the exact user position (the cached result may be up to a cache
  // cell away from where the user stands now).
  if (event.lat === null || event.lng === null) {
    return { event, distanceM: event.distM ?? 0, bearingDeg: 0, direction: 'N' };
  }

  const distanceM = Math.round(haversineDistance(lat, lng, event.lat, event.lng));
  const bearingDeg = Math.round(bearing(lat, lng, event.lat, event.lng));

  return { event, distanceM, bearingDeg, direction: compassDirection(bearingDeg) };
}

/**
 * Clear the session cache tier (Developer Test Mode helper).
 * The durable tier expires via TTL; test mode changes position anyway,
 * which changes the geohash key.
 */
export function clearRadarCache() {
  _memoryCache.clear();
  console.log('[RadarQuery] Session cache cleared');
}
