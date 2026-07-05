/**
 * OrbiS — History Retriever
 *
 * Fetches historical context for a geographic area by querying:
 *   1. Wikidata SPARQL → historical events (battles, wars, sieges, treaties) +
 *                        notable people (born/died in the area)
 *   2. Wikipedia Geosearch → articles geolocated within the radius, then
 *                            fetches their introductory extracts
 *
 * Results are merged, ranked by textual richness, and assembled into a
 * prompt suitable for the t5-small AI summarizer (~1 600 char limit).
 */

const WIKIDATA_ENDPOINT = 'https://query.wikidata.org/sparql';
const FETCH_TIMEOUT_MS = 12000; // 12 s — guards against 4G dead zones

class HistoryRetriever {
  /**
   * @param {string} [lang='it'] - Wikipedia language edition
   */
  constructor(lang = 'it') {
    this.lang    = lang;
    this.wikiApi = `https://${lang}.wikipedia.org/w/api.php`;
    this._cache  = new Map(); // key: "lat,lon,radiusKm"
  }

  // =========================================================================
  // Public API
  // =========================================================================

  /**
   * Fetch all historical context for an area.
   *
   * @param {number} lat
   * @param {number} lon
   * @param {number} radiusKm  – search radius in km (default: 5)
   * @returns {Promise<{
   *   events: Object[],
   *   people: Object[],
   *   wikiArticles: Object[],
   *   rawTexts: string[],
   *   sources: Object[],
   *   isEmpty: boolean
   * }>}
   */
  async retrieveAreaHistory(lat, lon, radiusKm = 5) {
    const key = `${lat.toFixed(3)},${lon.toFixed(3)},${radiusKm}`;
    if (this._cache.has(key)) return this._cache.get(key);

    // Fire all primary queries in parallel.
    const [eventsRes, peopleRes, geoRes] = await Promise.allSettled([
      this._queryWikidataEvents(lat, lon, radiusKm),
      this._queryWikidataPeople(lat, lon, radiusKm),
      this._queryWikipediaGeosearch(lat, lon, Math.min(radiusKm * 1000, 10000)),
    ]);

    const events      = eventsRes.status === 'fulfilled' ? eventsRes.value  : [];
    const people      = peopleRes.status === 'fulfilled' ? peopleRes.value  : [];
    const geoArticles = geoRes.status    === 'fulfilled' ? geoRes.value     : [];

    // Fetch Wikipedia text extracts for the geosearch hits.
    const pageIds      = geoArticles.map(a => a.pageid);
    const wikiArticles = pageIds.length > 0
      ? await this._fetchWikipediaExtracts(pageIds).catch(() => [])
      : [];

    const result = this._merge(events, people, wikiArticles);
    this._cache.set(key, result);
    return result;
  }

  /**
   * Build the AI-worker prompt from a retrieved result object.
   * t5-small is a summarisation model: prefix with "summarize:" and keep
   * the input under ~1 600 chars for reliable output.
   *
   * @param {{ rawTexts: string[] }} result
   * @returns {string}
   */
  buildAIPrompt(result) {
    if (!result?.rawTexts?.length) return '';

    const body = result.rawTexts
      .slice(0, 7)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 1600);

    return `summarize: ${body}`;
  }

  // =========================================================================
  // Wikidata SPARQL queries
  // =========================================================================

  /**
   * Wikidata SPARQL: historical events within radiusKm of (lat, lon).
   *
   * NOTE: Wikidata wikibase:around uses WKT format Point(LON LAT) —
   *       longitude comes FIRST.
   */
  async _queryWikidataEvents(lat, lon, radiusKm) {
    const center = `Point(${lon} ${lat})`;
    const lang   = this.lang;

    const sparql = `
      SELECT DISTINCT ?item ?itemLabel ?itemDescription ?coords ?inception WHERE {
        SERVICE wikibase:around {
          ?item wdt:P625 ?coords .
          bd:serviceParam wikibase:center "${center}"^^geo:wktLiteral .
          bd:serviceParam wikibase:radius "${radiusKm}" .
          bd:serviceParam wikibase:globe wd:Q2 .
        }
        ?item wdt:P31 ?type .
        VALUES ?type {
          wd:Q178561   wd:Q198      wd:Q167466  wd:Q3024240
          wd:Q1190554  wd:Q11184707 wd:Q188055  wd:Q645883
          wd:Q12139612 wd:Q152004   wd:Q131569
        }
        OPTIONAL { ?item wdt:P585 ?inception . }
        OPTIONAL { ?item wdt:P580 ?inception . }
        SERVICE wikibase:label { bd:serviceParam wikibase:language "${lang},en" . }
      }
      LIMIT 8
    `;

    const data = await this._sparqlFetch(sparql);
    return (data.results?.bindings ?? [])
      .map(b => ({
        type:        'event',
        id:          b.item?.value?.split('/').pop() ?? '',
        name:        b.itemLabel?.value ?? '',
        description: b.itemDescription?.value ?? '',
        inception:   b.inception?.value?.slice(0, 4) ?? null,
        wikidataUrl: b.item?.value ?? null,
      }))
      .filter(e => e.name && !e.name.startsWith('Q'));
  }

  /**
   * Wikidata SPARQL: notable people born or died within radiusKm.
   * Filters by sitelinks > 8 to focus on well-documented individuals.
   */
  async _queryWikidataPeople(lat, lon, radiusKm) {
    const center = `Point(${lon} ${lat})`;
    const lang   = this.lang;

    const sparql = `
      SELECT DISTINCT ?person ?personLabel ?personDescription ?sitelinks WHERE {
        SERVICE wikibase:around {
          ?place wdt:P625 ?coords .
          bd:serviceParam wikibase:center "${center}"^^geo:wktLiteral .
          bd:serviceParam wikibase:radius "${radiusKm}" .
          bd:serviceParam wikibase:globe wd:Q2 .
        }
        {
          ?person wdt:P19 ?place .
        } UNION {
          ?person wdt:P20 ?place .
        }
        ?person wdt:P31 wd:Q5 .
        ?person wikibase:sitelinks ?sitelinks .
        FILTER(?sitelinks > 8)
        SERVICE wikibase:label { bd:serviceParam wikibase:language "${lang},en" . }
      }
      ORDER BY DESC(?sitelinks)
      LIMIT 5
    `;

    const data = await this._sparqlFetch(sparql);
    return (data.results?.bindings ?? [])
      .map(b => ({
        type:        'person',
        id:          b.person?.value?.split('/').pop() ?? '',
        name:        b.personLabel?.value ?? '',
        description: b.personDescription?.value ?? '',
        sitelinks:   parseInt(b.sitelinks?.value ?? '0', 10),
        wikidataUrl: b.person?.value ?? null,
      }))
      .filter(p => p.name && !p.name.startsWith('Q'));
  }

  // =========================================================================
  // Wikipedia Geosearch + Extracts
  // =========================================================================

  /**
   * Wikipedia list=geosearch – articles whose coords are within radiusMeters.
   * API max radius: 10 000 m.
   */
  async _queryWikipediaGeosearch(lat, lon, radiusMeters) {
    const params = new URLSearchParams({
      action:      'query',
      list:        'geosearch',
      gscoord:     `${lat}|${lon}`,
      gsradius:    String(Math.round(radiusMeters)),
      gslimit:     '10',
      gsnamespace: '0',
      format:      'json',
      origin:      '*',
    });

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    let res;
    try {
      res = await fetch(`${this.wikiApi}?${params}`, { signal: controller.signal });
    } finally {
      clearTimeout(timeoutId);
    }
    if (!res.ok) throw new Error(`Wikipedia geosearch HTTP ${res.status}`);
    const data = await res.json();
    return data.query?.geosearch ?? [];
  }

  /**
   * Fetch introductory plain-text extracts (4 sentences each) for page IDs.
   */
  async _fetchWikipediaExtracts(pageIds) {
    if (!pageIds.length) return [];

    const params = new URLSearchParams({
      action:      'query',
      prop:        'extracts',
      exintro:     'true',
      exsentences: '4',
      explaintext: 'true',
      pageids:     pageIds.slice(0, 8).join('|'),
      format:      'json',
      origin:      '*',
    });

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    let res;
    try {
      res = await fetch(`${this.wikiApi}?${params}`, { signal: controller.signal });
    } finally {
      clearTimeout(timeoutId);
    }
    if (!res.ok) throw new Error(`Wikipedia extracts HTTP ${res.status}`);
    const data = await res.json();

    return Object.values(data.query?.pages ?? {})
      .map(page => ({
        type:    'wiki',
        id:      page.pageid,
        name:    page.title,
        extract: (page.extract ?? '').replace(/\n+/g, ' ').trim(),
        url:     `https://${this.lang}.wikipedia.org/wiki/${encodeURIComponent(page.title)}`,
      }))
      .filter(p => p.extract.length > 40);
  }

  // =========================================================================
  // Merge & rank
  // =========================================================================

  /**
   * Merge all sources into ranked text snippets.
   * Priority: Wikipedia extracts (most fluent) → events → people.
   */
  _merge(events, people, wikiArticles) {
    const rawTexts = [];
    const sources  = [];

    for (const art of wikiArticles) {
      if (art.extract) {
        rawTexts.push(art.extract);
        sources.push({ label: art.name, type: 'wikipedia', url: art.url });
      }
    }

    for (const ev of events) {
      if (ev.description) {
        const year = ev.inception ? ` (${ev.inception})` : '';
        rawTexts.push(`${ev.name}${year}: ${ev.description}.`);
        sources.push({ label: ev.name, type: 'event', url: ev.wikidataUrl });
      }
    }

    for (const p of people) {
      if (p.description) {
        rawTexts.push(`${p.name}: ${p.description}.`);
        sources.push({ label: p.name, type: 'person', url: p.wikidataUrl });
      }
    }

    return { events, people, wikiArticles, rawTexts, sources, isEmpty: rawTexts.length === 0 };
  }

  // =========================================================================
  // HTTP helper
  // =========================================================================

  async _sparqlFetch(sparql) {
    const url = `${WIKIDATA_ENDPOINT}?query=${encodeURIComponent(sparql)}&format=json`;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    let res;
    try {
      res = await fetch(url, {
        signal: controller.signal,
        headers: {
          Accept:       'application/sparql-results+json',
          'User-Agent': 'OrbiS-HistoryRetriever/1.0',
        },
      });
    } finally {
      clearTimeout(timeoutId);
    }
    if (!res.ok) throw new Error(`Wikidata SPARQL HTTP ${res.status}`);
    return res.json();
  }
}

export default HistoryRetriever;
