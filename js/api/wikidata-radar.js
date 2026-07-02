/**
 * OrbiS — Wikidata Historical Radar Query
 *
 * Fetches historically significant entities near a GPS coordinate using the
 * Wikidata SPARQL endpoint's wikibase:around geospatial service.
 *
 * Italian-first design:
 *   - Label language preference is "it,en" — Wikidata returns the best
 *     available Italian label/description, falling back to English.
 *   - In practice, Italian coverage in Bologna, Rome, Florence etc. is
 *     near-complete for historical entities, giving rich native-language facts.
 *   - The resulting facts are formatted in Italian by radar-manager.js before
 *     being dispatched to the mt5-small AI worker.
 *
 * Other design constraints:
 *   - Queries are filtered to a curated set of historical entity types only,
 *     preventing noise (shops, transport stops, etc.) from polluting the radar.
 *   - Cache keys are grid-snapped to ~1.1 km cells (2 decimal places) so that
 *     GPS jitter within the same neighbourhood reuses one cached result.
 *   - Supports AbortSignal for clean request cancellation.
 *   - Automatic retry with exponential back-off on HTTP 429 / 503.
 */

const SPARQL_ENDPOINT = 'https://query.wikidata.org/sparql';
const USER_AGENT = 'OrbiS-HistoricalRadar/1.0 (https://github.com/orbis-app)';

/**
 * Language preference for Wikidata labels.
 * "it" first — falls back to English only if no Italian label exists.
 * This is the primary quality lever for Italian narrative generation.
 */
const LANG_PRIORITY = 'it,en';

/**
 * Max result rows — MEMORY GUARD, do not raise.
 * A 10 km test-mode radius over Rome/Paris matches thousands of entities;
 * without a strict LIMIT the SPARQL response alone can exceed WebView memory
 * budgets. Rows are pre-sorted by coordinate proximity (ORDER BY ASC(?dist))
 * so the 20 we keep are always the structurally most relevant ones.
 */
const RESULT_LIMIT = 20;

/** Retry config */
const MAX_RETRIES = 3;
const INITIAL_BACKOFF_MS = 2000;

/**
 * Hard timeout per fetch attempt. If the user walks into a 4G dead zone the
 * request is aborted instead of hanging the scan pipeline indefinitely;
 * RadarManager then falls back to the "area offline" card.
 */
const FETCH_TIMEOUT_MS = 15000;

/**
 * Historical entity type allowlist (Wikidata Q-ids).
 * Only entities whose P31 (instance of) or P279 (subclass of) matches one
 * of these classes are included in radar results.
 *
 * Q178561  — battle
 * Q198     — war
 * Q4       — death (historic notable)
 * Q3947    — house (historic)
 * Q839954  — archaeological site
 * Q483242  — monument
 * Q7777567 — historical event
 * Q12280   — bridge (historic structures)
 * Q23413   — castle
 * Q16748867— historic district
 * Q1549591 — municipality (former / destroyed)
 * Q57821   — fortification
 * Q2065736 — cultural property
 * Q3010369 — historical landmark
 */
const HISTORICAL_TYPES = [
  'wd:Q178561', // battle
  'wd:Q198',    // war
  'wd:Q839954', // archaeological site
  'wd:Q483242', // monument
  'wd:Q7777567', // historical event
  'wd:Q23413',  // castle
  'wd:Q57821',  // fortification
  'wd:Q3010369', // historical landmark
  'wd:Q2065736', // cultural property
  'wd:Q16748867', // historic district
  'wd:Q3947',   // historic house
].join(' ');

// ---------------------------------------------------------------------------
// Genre classification (Pillar B)
//
// Each fact is tagged with a narrative genre so radar-manager.js can pick the
// matching storytelling persona for the AI prompt and achievement-manager.js
// can advance the right trophy bucket.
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
  // Q483242 monument, Q839954 archaeological site, Q7777567 historical event,
  // Q3010369 landmark, Q2065736 cultural property, Q16748867 district
  // → default 'heritage', refined by keywords below.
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

/**
 * Grid-snap a coordinate to reduce cache fragmentation.
 * 2 decimal places ≈ 1.1 km precision.
 * @param {number} val
 * @returns {number}
 */
function snapCoord(val) {
  return Math.round(val * 100) / 100;
}

/** Module-level cache: cache key → Promise<Array> */
const _cache = new Map();

/**
 * Build the SPARQL query with Italian-first label preference.
 * @param {number} lat
 * @param {number} lng
 * @param {number} radiusKm
 * @returns {string}
 */
function buildQuery(lat, lng, radiusKm) {
  return `
SELECT DISTINCT ?item ?itemLabel ?itemDescription ?dist ?inception ?type WHERE {
  SERVICE wikibase:around {
    ?item wdt:P625 ?location .
    bd:serviceParam wikibase:center "Point(${lng} ${lat})"^^geo:wktLiteral .
    bd:serviceParam wikibase:radius "${radiusKm}" .
    bd:serviceParam wikibase:distance ?dist .
  }
  ?item wdt:P31/wdt:P279* ?type .
  VALUES ?type { ${HISTORICAL_TYPES} }
  OPTIONAL { ?item wdt:P571 ?inception . }
  # Italian-first: Wikidata resolves ?itemLabel and ?itemDescription in
  # the best available language from this ordered preference list.
  SERVICE wikibase:label { bd:serviceParam wikibase:language "${LANG_PRIORITY}". }
}
ORDER BY ASC(?dist)
LIMIT ${RESULT_LIMIT}
`.trim();
}

/**
 * Execute a SPARQL fetch with retry logic.
 * @param {string} sparql
 * @param {AbortSignal|null} signal
 * @param {number} attempt
 * @returns {Promise<Object>} raw SPARQL JSON
 */
async function fetchSparql(sparql, signal, attempt = 0) {
  const url = `${SPARQL_ENDPOINT}?query=${encodeURIComponent(sparql)}`;

  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

  // Per-attempt timeout controller, chained to the caller's AbortSignal.
  // Guarantees the scan pipeline can never hang on a stalled connection
  // (4G dead zone) — the request self-aborts after FETCH_TIMEOUT_MS.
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

/**
 * Parse SPARQL bindings into a clean array of facts.
 * @param {Object} data - raw SPARQL JSON response
 * @returns {Array<{name:string, description:string, qid:string, year:string|null, genre:string}>}
 */
function parseBindings(data) {
  const bindings = data?.results?.bindings;
  if (!Array.isArray(bindings)) return [];

  // An item matching several historical classes yields one row per class.
  // First pass: fold rows into one entry per Q-id, collecting all its types.
  const byQid = new Map();

  for (const b of bindings) {
    const qid = b.item?.value?.split('/').pop();
    if (!qid) continue;

    const typeQid = b.type?.value?.split('/').pop();

    if (byQid.has(qid)) {
      if (typeQid) byQid.get(qid).typeQids.push(typeQid);
      continue;
    }

    const name = b.itemLabel?.value || '';
    const description = b.itemDescription?.value || '';

    // Skip entries that are just Q-ids (no label resolved) or have empty descriptions
    if (!name || name.startsWith('Q') || (!description && !name)) continue;

    const rawYear = b.inception?.value;
    let year = null;
    if (rawYear) {
      const m = rawYear.match(/^(-?\d{4})/);
      if (m) {
        const y = parseInt(m[1]);
        year = y < 0 ? `${Math.abs(y)} a.C.` : `${y}`;
      }
    }

    byQid.set(qid, { name, description, qid, year, typeQids: typeQid ? [typeQid] : [] });
  }

  // Second pass: tag each fact with its narrative genre.
  const results = [];
  for (const entry of byQid.values()) {
    const { typeQids, ...fact } = entry;
    fact.genre = classifyGenre(typeQids, fact.name, fact.description);
    results.push(fact);
  }

  return results;
}

/**
 * Fetch historical entities near the given coordinates.
 *
 * @param {number} lat         - Latitude (WGS84)
 * @param {number} lng         - Longitude (WGS84)
 * @param {number} [radiusKm=0.5] - Search radius in kilometres
 * @param {AbortSignal|null} [signal=null] - Optional AbortSignal for cancellation
 * @returns {Promise<Array<{name:string, description:string, qid:string, year:string|null, genre:string}>>}
 */
export async function fetchGhostsOfHistory(lat, lng, radiusKm = 0.5, signal = null) {
  // Grid-snap for cache stability
  const snapLat = snapCoord(lat);
  const snapLng = snapCoord(lng);
  const cacheKey = `radar_${snapLat}_${snapLng}_${radiusKm}`;

  if (_cache.has(cacheKey)) {
    return _cache.get(cacheKey);
  }

  const sparql = buildQuery(snapLat, snapLng, radiusKm);

  // Store promise (not result) so concurrent callers at same location share one fetch
  const promise = fetchSparql(sparql, signal)
    .then(parseBindings)
    .catch((err) => {
      // Evict failed entry so it's retried next time
      _cache.delete(cacheKey);
      if (err.name === 'AbortError') {
        // Rethrow so RadarManager can detect cancellation
        throw err;
      }
      console.error('[RadarQuery] fetchGhostsOfHistory failed:', err);
      return [];
    });

  _cache.set(cacheKey, promise);

  // Evict after 10 minutes to allow fresh data on revisit
  setTimeout(() => _cache.delete(cacheKey), 10 * 60 * 1000);

  return promise;
}

/**
 * Clear the entire radar query cache.
 * Exported for the Developer Test Mode panel so fresh Wikidata data is
 * fetched after changing the mock position or radius.
 */
export function clearRadarCache() {
  _cache.clear();
  console.log('[RadarQuery] Cache cleared');
}
