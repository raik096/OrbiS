/**
 * OrbiS — Wikidata SPARQL Client
 * Fetches structured data about nearby historical entities from Wikidata.
 */

class WikidataAPI {
  constructor() {
    this.endpointUrl = 'https://query.wikidata.org/sparql';
    this.cache = new Map();
  }

  /**
   * Query nearby entities with coordinates within a radius.
   * @param {number} lat
   * @param {number} lon
   * @param {number} radiusKm - Radius in kilometers
   * @returns {Promise<Array>} Array of enriched entities
   */
  async queryNearbyEntities(lat, lon, radiusKm = 0.5) {
    const cacheKey = `wikidata_${lat.toFixed(4)}_${lon.toFixed(4)}_${radiusKm}`;
    if (this.cache.has(cacheKey)) {
      return this.cache.get(cacheKey);
    }

    const sparql = `
      SELECT ?item ?itemLabel ?itemDescription ?location ?dist ?image ?article ?inception ?architectLabel ?styleLabel WHERE {
        SERVICE wikibase:around {
          ?item wdt:P625 ?location .
          bd:serviceParam wikibase:center "Point(${lon} ${lat})"^^geo:wktLiteral .
          bd:serviceParam wikibase:radius "${radiusKm}" .
          bd:serviceParam wikibase:distance ?dist .
        }
        OPTIONAL { ?item wdt:P18 ?image . }
        OPTIONAL { ?item wdt:P571 ?inception . }
        OPTIONAL { ?item wdt:P84 ?architect . }
        OPTIONAL { ?item wdt:P149 ?style . }
        OPTIONAL {
          ?article schema:about ?item ;
                   schema:isPartOf <https://it.wikipedia.org/> .
        }
        SERVICE wikibase:label { bd:serviceParam wikibase:language "it,en". }
      }
      ORDER BY ASC(?dist)
      LIMIT 50
    `;

    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 15000);
      let response;
      try {
        response = await fetch(
          `${this.endpointUrl}?query=${encodeURIComponent(sparql)}`,
          {
            signal: controller.signal,
            headers: {
              Accept: 'application/sparql-results+json',
              'User-Agent': 'OrbiS-TouristGuide/1.0',
            },
          }
        );
      } finally {
        clearTimeout(timeoutId);
      }

      if (response.status === 429 || response.status === 503) {
        console.warn(`[WikidataAPI] Rate limited (HTTP ${response.status}) — returning empty`);
        return [];
      }
      if (!response.ok) {
        throw new Error(`Wikidata SPARQL error: ${response.status}`);
      }

      const data = await response.json();
      const entities = this._parseResults(data);

      this.cache.set(cacheKey, entities);
      return entities;
    } catch (error) {
      console.error('Wikidata queryNearbyEntities error:', error);
      return [];
    }
  }

  /**
   * Parse SPARQL results into a structured array.
   */
  _parseResults(data) {
    if (!data.results || !data.results.bindings) {
      return [];
    }

    // Deduplicate by Wikidata ID (same item may appear multiple times with different optional values)
    const entityMap = new Map();

    for (const binding of data.results.bindings) {
      const itemUri = binding.item?.value;
      if (!itemUri) continue;

      const qid = itemUri.split('/').pop();

      if (!entityMap.has(qid)) {
        // Parse coordinates from WKT Point
        const coords = this._parseWKTPoint(binding.location?.value);

        entityMap.set(qid, {
          id: `wd_${qid}`,
          qid,
          name: binding.itemLabel?.value || '',
          description: binding.itemDescription?.value || '',
          lat: coords?.lat,
          lon: coords?.lon,
          distance: parseFloat(binding.dist?.value) || null,
          image: this._getImageUrl(binding.image?.value),
          wikipediaUrl: binding.article?.value || null,
          inception: this._parseYear(binding.inception?.value),
          architect: binding.architectLabel?.value || null,
          style: binding.styleLabel?.value || null,
          source: 'wikidata',
        });
      } else {
        // Merge additional data
        const existing = entityMap.get(qid);
        if (!existing.image && binding.image?.value) {
          existing.image = this._getImageUrl(binding.image.value);
        }
        if (!existing.architect && binding.architectLabel?.value) {
          existing.architect = binding.architectLabel.value;
        }
        if (!existing.style && binding.styleLabel?.value) {
          existing.style = binding.styleLabel.value;
        }
      }
    }

    return Array.from(entityMap.values());
  }

  /**
   * Parse WKT Point string "Point(lon lat)" into coordinates.
   */
  _parseWKTPoint(wkt) {
    if (!wkt) return null;
    const match = wkt.match(/Point\(([^ ]+) ([^ ]+)\)/);
    if (!match) return null;
    return {
      lon: parseFloat(match[1]),
      lat: parseFloat(match[2]),
    };
  }

  /**
   * Convert Wikimedia Commons file URL to a thumbnail URL.
   */
  _getImageUrl(url) {
    if (!url) return null;
    // Wikimedia Commons URLs can be used directly
    // For thumbnail, we'll use the Special:FilePath approach
    return url.replace('http://', 'https://');
  }

  /**
   * Parse an ISO date string to extract just the year.
   */
  _parseYear(dateStr) {
    if (!dateStr) return null;
    const match = dateStr.match(/^(-?\d{4})/);
    if (!match) return null;
    const year = parseInt(match[1]);
    if (year < 0) {
      return `${Math.abs(year)} a.C.`;
    }
    return `${year}`;
  }
}

export default WikidataAPI;
