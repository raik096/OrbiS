/**
 * OrbiS — Overpass API Client
 * Queries OpenStreetMap for nearby Points of Interest (tourism, historic, religious).
 */

class OverpassAPI {
  constructor() {
    this.baseUrl = 'https://overpass-api.de/api/interpreter';
    this.cache = new Map();
  }

  // Client-side timeout (ms). The Overpass query uses [timeout:25] for
  // server-side execution, but that doesn't guard against TCP/header stalls.
  static get CLIENT_TIMEOUT_MS() { return 30000; }

  /**
   * Query POIs near given coordinates.
   * @param {number} lat
   * @param {number} lon
   * @param {number} radius - Radius in meters
   * @returns {Promise<Array>} Array of POIs
   */
  async queryPOIs(lat, lon, radius = 500) {
    const cacheKey = `pois_${lat.toFixed(4)}_${lon.toFixed(4)}_${radius}`;
    if (this.cache.has(cacheKey)) {
      return this.cache.get(cacheKey);
    }

    const query = `
      [out:json][timeout:25];
      (
        nwr["tourism"~"attraction|museum|artwork|viewpoint|gallery|monument"](around:${radius},${lat},${lon});
        nwr["historic"](around:${radius},${lat},${lon});
        nwr["amenity"="place_of_worship"](around:${radius},${lat},${lon});
        nwr["building"~"cathedral|church|chapel|mosque|synagogue"](around:${radius},${lat},${lon});
        nwr["man_made"~"tower|bridge"](around:${radius},${lat},${lon});
      );
      out center tags;
    `;

    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), OverpassAPI.CLIENT_TIMEOUT_MS);
      let response;
      try {
        response = await fetch(this.baseUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: `data=${encodeURIComponent(query)}`,
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timeoutId);
      }

      if (!response.ok) throw new Error(`Overpass HTTP ${response.status}`);
      const data = await response.json();

      if (!data.elements || data.elements.length === 0) {
        return [];
      }

      const pois = data.elements
        .map((el) => this._parseElement(el))
        .filter((poi) => poi !== null);

      // Deduplicate by name + proximity
      const deduplicated = this._deduplicate(pois);

      this.cache.set(cacheKey, deduplicated);
      return deduplicated;
    } catch (error) {
      console.error('Overpass queryPOIs error:', error);
      return [];
    }
  }

  /**
   * Parse a single Overpass element into a POI object.
   */
  _parseElement(el) {
    const tags = el.tags || {};

    // Get coordinates (center for ways/relations, direct for nodes)
    const lat = el.center?.lat || el.lat;
    const lon = el.center?.lon || el.lon;

    if (!lat || !lon) return null;

    // Get name
    const name =
      tags['name:it'] ||
      tags.name ||
      tags['name:en'] ||
      tags.alt_name ||
      null;

    if (!name) return null; // Skip unnamed POIs

    // Determine category
    const category = this._categorize(tags);

    // Build address
    const address = [
      tags['addr:street'],
      tags['addr:housenumber'],
      tags['addr:city'],
    ]
      .filter(Boolean)
      .join(', ');

    return {
      id: `osm_${el.type}_${el.id}`,
      name,
      category,
      lat,
      lon,
      address: address || null,
      description: tags.description || tags['description:it'] || null,
      wikipedia: tags.wikipedia || tags['wikipedia:it'] || null,
      wikidata: tags.wikidata || null,
      website: tags.website || tags.url || null,
      osmUrl: `https://www.openstreetmap.org/${el.type}/${el.id}`,
      source: 'overpass',
      tags,
    };
  }

  /**
   * Categorize a POI based on its OSM tags.
   */
  _categorize(tags) {
    // Check specific tag values
    if (
      tags.building === 'cathedral' ||
      tags.building === 'church' ||
      tags.building === 'chapel' ||
      tags.amenity === 'place_of_worship' ||
      tags.historic === 'church'
    ) {
      return 'church';
    }

    if (
      tags.tourism === 'museum' ||
      tags.tourism === 'gallery'
    ) {
      return 'museum';
    }

    if (
      tags.historic === 'castle' ||
      tags.historic === 'palace' ||
      tags.historic === 'manor' ||
      tags.building === 'palace'
    ) {
      return 'palace';
    }

    if (
      tags.historic === 'monument' ||
      tags.historic === 'memorial' ||
      tags.tourism === 'monument'
    ) {
      return 'monument';
    }

    if (
      tags.historic === 'ruins' ||
      tags.historic === 'archaeological_site'
    ) {
      return 'ruins';
    }

    if (
      tags.man_made === 'tower' ||
      tags.historic === 'tower'
    ) {
      return 'tower';
    }

    if (tags.man_made === 'bridge' || tags.historic === 'bridge') {
      return 'bridge';
    }

    if (tags.historic === 'fountain' || tags.amenity === 'fountain') {
      return 'fountain';
    }

    if (tags.leisure === 'garden' || tags.leisure === 'park') {
      return 'garden';
    }

    if (tags.place === 'square') {
      return 'square';
    }

    if (tags.tourism === 'artwork') {
      return 'monument';
    }

    if (tags.tourism === 'viewpoint') {
      return 'default';
    }

    if (tags.historic) {
      return 'monument';
    }

    return 'default';
  }

  /**
   * Deduplicate POIs by name similarity and proximity.
   */
  _deduplicate(pois) {
    const result = [];
    const seen = new Set();

    for (const poi of pois) {
      const normalizedName = poi.name.toLowerCase().trim();
      const key = `${normalizedName}_${poi.lat.toFixed(4)}_${poi.lon.toFixed(4)}`;

      if (!seen.has(key)) {
        seen.add(key);
        result.push(poi);
      }
    }

    return result;
  }
}

export default OverpassAPI;
