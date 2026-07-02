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

/** Max entities to return. Kept at 12 so the formatted AI prompt stays tight. */
const RESULT_LIMIT = 12;

/** Retry config */
const MAX_RETRIES = 3;
const INITIAL_BACKOFF_MS = 2000;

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
SELECT DISTINCT ?item ?itemLabel ?itemDescription ?dist ?inception WHERE {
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

  let response;
  try {
    response = await fetch(url, {
      signal,
      headers: {
        Accept: 'application/sparql-results+json',
        'User-Agent': USER_AGENT,
      },
    });
  } catch (err) {
    if (err.name === 'AbortError') throw err;
    throw new Error(`Wikidata network error: ${err.message}`);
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
 * @returns {Array<{name:string, description:string, qid:string, year:string|null}>}
 */
function parseBindings(data) {
  const bindings = data?.results?.bindings;
  if (!Array.isArray(bindings)) return [];

  const seen = new Set();
  const results = [];

  for (const b of bindings) {
    const qid = b.item?.value?.split('/').pop();
    if (!qid || seen.has(qid)) continue;
    seen.add(qid);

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

    results.push({ name, description, qid, year });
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
 * @returns {Promise<Array<{name:string, description:string, qid:string, year:string|null}>>}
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
