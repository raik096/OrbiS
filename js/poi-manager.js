/**
 * OrbiS — POI Manager
 * Merges and cross-references data from Wikipedia, Overpass, and Wikidata
 * to create rich, unified Points of Interest.
 */

import WikipediaAPI from './api/wikipedia.js';
import OverpassAPI from './api/overpass.js';
import WikidataAPI from './api/wikidata.js';
import NominatimAPI from './api/nominatim.js';
import Geolocation from './geolocation.js';

/**
 * Category display names (Italian)
 */
export const CATEGORY_LABELS = {
  church: 'Chiesa',
  palace: 'Palazzo',
  monument: 'Monumento',
  museum: 'Museo',
  square: 'Piazza',
  ruins: 'Rovine',
  tower: 'Torre',
  fountain: 'Fontana',
  bridge: 'Ponte',
  garden: 'Giardino',
  default: 'Luogo',
};

/**
 * Category colors (matching CSS variables)
 */
export const CATEGORY_COLORS = {
  church: '#8b5cf6',
  palace: '#f59e0b',
  monument: '#ef4444',
  museum: '#3b82f6',
  square: '#10b981',
  ruins: '#d97706',
  tower: '#ec4899',
  fountain: '#06b6d4',
  bridge: '#6366f1',
  garden: '#22c55e',
  default: '#94a3b8',
};

class POIManager {
  constructor() {
    this.wikipedia = new WikipediaAPI('it');
    this.overpass = new OverpassAPI();
    this.wikidata = new WikidataAPI();
    this.nominatimAPI = new NominatimAPI();
    this.pois = [];
    this.listeners = [];
  }

  /**
   * Load POIs from all sources and merge them.
   * @param {number} lat
   * @param {number} lon
   * @param {number} radius - Radius in meters
   * @returns {Promise<Array>} Merged POIs
   */
  async loadPOIs(lat, lon, radius = 500) {
    // Fetch from all three sources in parallel
    const [wikiResults, overpassResults, wikidataResults] = await Promise.allSettled([
      this.wikipedia.searchNearby(lat, lon, radius),
      this.overpass.queryPOIs(lat, lon, radius),
      this.wikidata.queryNearbyEntities(lat, lon, radius / 1000),
    ]);

    const wikiArticles = wikiResults.status === 'fulfilled' ? wikiResults.value : [];
    const osmPOIs = overpassResults.status === 'fulfilled' ? overpassResults.value : [];
    const wdEntities = wikidataResults.status === 'fulfilled' ? wikidataResults.value : [];

    // Merge all sources
    this.pois = this._mergeSources(wikiArticles, osmPOIs, wdEntities, lat, lon);

    // Notify listeners
    this._notifyListeners(this.pois);

    return this.pois;
  }

  /**
   * Get a specific POI by ID and load its full details.
   * @param {string} id
   * @returns {Promise<Object>} POI with full details
   */
  async getPOIDetails(id) {
    const poi = this.pois.find((p) => p.id === id);
    if (!poi) return null;

    // If we already have the full extract, return immediately
    if (poi.fullExtract) {
      return poi;
    }

    // Load Wikipedia summary if we have a title
    if (poi.wikiTitle) {
      try {
        const [summary, html] = await Promise.all([
          this.wikipedia.getArticleSummary(poi.wikiTitle),
          this.wikipedia.getArticleHTML(poi.wikiTitle),
        ]);

        poi.fullExtract = summary.extract || '';
        poi.htmlExtract = html || '';
        if (summary.thumbnail && !poi.image) {
          poi.image = summary.thumbnail;
        }
      } catch (e) {
        console.error('Failed to load details for', poi.name, e);
      }
    }

    return poi;
  }

  /**
   * Generates a comprehensive summary of the area based on location and POIs.
   * @param {number} lat 
   * @param {number} lon 
   * @param {number} radius 
   * @param {Array} pois 
   * @returns {Promise<Object>} The summary object containing city, wikiSummary, and algorithmic text
   */
  async generateAreaSummary(lat, lon, radius, pois) {
    let summary = {
      city: null,
      wikiSummary: null,
      algorithmicSummary: null
    };

    if (!pois || pois.length === 0) {
      summary.algorithmicSummary = `Non abbiamo trovato punti di interesse documentati nel raggio di ${radius} metri.`;
      return summary;
    }

    // 1. Generate algorithmic summary
    const total = pois.length;
    const categories = {};
    pois.forEach(p => {
      categories[p.category] = (categories[p.category] || 0) + 1;
    });

    const topCategories = Object.entries(categories)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 2)
      .map(([cat, count]) => `${count} ${CATEGORY_LABELS[cat] ? CATEGORY_LABELS[cat].toLowerCase() : 'luoghi'}`)
      .join(' e ');

    const closest = pois[0]; // POIs are already sorted by distance
    
    let text = `Nel raggio di ${radius} metri intorno a te ci sono ${total} punti di interesse storico o culturale. `;
    if (topCategories) {
      text += `La zona è caratterizzata principalmente da ${topCategories}. `;
    }
    if (closest) {
      const dist = Geolocation.formatDistance(closest.distance);
      text += `Il luogo più vicino a te è ${closest.name} (a ${dist}).`;
    }
    
    summary.algorithmicSummary = text;

    // 2. Fetch City context
    try {
      const city = await this.nominatimAPI.getCityFromCoordinates(lat, lon);
      if (city) {
        summary.city = city;
        // Get Wikipedia summary for the city
        const cityWiki = await this.wikipedia.searchPOI(city, lat, lon);
        if (cityWiki && cityWiki.length > 0) {
          const wikiDetails = await this.wikipedia.getArticleSummary(cityWiki[0].title);
          if (wikiDetails && wikiDetails.extract) {
            summary.wikiSummary = wikiDetails.extract;
          }
        }
      }
    } catch (e) {
      console.warn("Failed to generate city context:", e);
    }

    return summary;
  }

  /**
   * Subscribe to POI updates.
   * @param {Function} listener
   * @returns {Function} unsubscribe
   */
  onPOIsUpdated(listener) {
    this.listeners.push(listener);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== listener);
    };
  }

  /**
   * Get all unique categories from loaded POIs.
   */
  getCategories() {
    const cats = new Set(this.pois.map((p) => p.category));
    return Array.from(cats).sort();
  }

  /**
   * Filter POIs by category.
   */
  filterByCategory(category) {
    if (!category || category === 'all') {
      return this.pois;
    }
    return this.pois.filter((p) => p.category === category);
  }

  // ==========================================
  // PRIVATE: Merging Logic
  // ==========================================

  /**
   * Merge data from all three sources into unified POI objects.
   */
  _mergeSources(wikiArticles, osmPOIs, wdEntities, userLat, userLon) {
    const merged = new Map();

    // 1. Start with OSM POIs as the base (they have the best categorization)
    for (const osm of osmPOIs) {
      const key = this._generateKey(osm.name, osm.lat, osm.lon);
      merged.set(key, {
        id: osm.id,
        name: osm.name,
        category: osm.category,
        lat: osm.lat,
        lon: osm.lon,
        address: osm.address,
        description: osm.description || '',
        image: null,
        wikiTitle: null,
        wikiUrl: null,
        wikidataId: osm.wikidata,
        osmUrl: osm.osmUrl,
        website: osm.website,
        fullExtract: null,
        htmlExtract: null,
        inception: null,
        architect: null,
        style: null,
        distance: Geolocation.calculateDistance(userLat, userLon, osm.lat, osm.lon),
        relevanceScore: 1,
        sources: ['overpass'],
      });

      // Try to extract Wikipedia title from OSM wikipedia tag
      if (osm.wikipedia) {
        const wikiTitle = osm.wikipedia.replace(/^[a-z]{2}:/, '');
        merged.get(key).wikiTitle = wikiTitle;
        merged.get(key).wikiUrl = `https://it.wikipedia.org/wiki/${encodeURIComponent(wikiTitle)}`;
      }
    }

    // 2. Merge Wikipedia articles
    for (const wiki of wikiArticles) {
      if (!wiki.lat || !wiki.lon) continue;

      const matchKey = this._findMatch(merged, wiki.title, wiki.lat, wiki.lon);

      if (matchKey) {
        // Enrich existing POI
        const existing = merged.get(matchKey);
        existing.wikiTitle = wiki.title;
        existing.wikiUrl = wiki.url;
        if (wiki.thumbnail) existing.image = wiki.thumbnail;
        if (wiki.description) existing.description = wiki.description;
        existing.relevanceScore += 2;
        if (!existing.sources.includes('wikipedia')) {
          existing.sources.push('wikipedia');
        }
      } else {
        // Add as new POI
        const key = this._generateKey(wiki.title, wiki.lat, wiki.lon);
        merged.set(key, {
          id: wiki.id,
          name: wiki.title,
          category: 'default',
          lat: wiki.lat,
          lon: wiki.lon,
          address: null,
          description: wiki.description || '',
          image: wiki.thumbnail,
          wikiTitle: wiki.title,
          wikiUrl: wiki.url,
          wikidataId: null,
          website: null,
          fullExtract: null,
          htmlExtract: null,
          inception: null,
          architect: null,
          style: null,
          distance: Geolocation.calculateDistance(userLat, userLon, wiki.lat, wiki.lon),
          relevanceScore: 2,
          sources: ['wikipedia'],
        });
      }
    }

    // 3. Merge Wikidata entities
    for (const wd of wdEntities) {
      if (!wd.lat || !wd.lon) continue;

      const matchKey = this._findMatch(merged, wd.name, wd.lat, wd.lon);

      if (matchKey) {
        // Enrich existing POI
        const existing = merged.get(matchKey);
        existing.wikidataId = wd.qid;
        if (wd.image && !existing.image) existing.image = wd.image;
        if (wd.inception) existing.inception = wd.inception;
        if (wd.architect) existing.architect = wd.architect;
        if (wd.style) existing.style = wd.style;
        if (wd.description && !existing.description) existing.description = wd.description;
        if (wd.wikipediaUrl && !existing.wikiUrl) {
          existing.wikiUrl = wd.wikipediaUrl;
          // Extract title from URL
          const titleMatch = wd.wikipediaUrl.match(/\/wiki\/(.+)$/);
          if (titleMatch) {
            existing.wikiTitle = decodeURIComponent(titleMatch[1]).replace(/_/g, ' ');
          }
        }
        existing.relevanceScore += 1;
        if (!existing.sources.includes('wikidata')) {
          existing.sources.push('wikidata');
        }
      } else {
        // Add as new POI only if it has a meaningful name
        if (wd.name && !wd.name.startsWith('Q')) {
          const key = this._generateKey(wd.name, wd.lat, wd.lon);
          merged.set(key, {
            id: wd.id,
            name: wd.name,
            category: 'default',
            lat: wd.lat,
            lon: wd.lon,
            address: null,
            description: wd.description || '',
            image: wd.image,
            wikiTitle: null,
            wikiUrl: wd.wikipediaUrl,
            wikidataId: wd.qid,
            website: null,
            fullExtract: null,
            htmlExtract: null,
            inception: wd.inception,
            architect: wd.architect,
            style: wd.style,
            distance: wd.distance ? wd.distance * 1000 : Geolocation.calculateDistance(userLat, userLon, wd.lat, wd.lon),
            relevanceScore: 1,
            sources: ['wikidata'],
          });
        }
      }
    }

    // Convert to array, sort by relevance then distance
    const result = Array.from(merged.values());
    result.sort((a, b) => {
      // Primary: relevance (more sources = more relevant)
      if (b.relevanceScore !== a.relevanceScore) {
        return b.relevanceScore - a.relevanceScore;
      }
      // Secondary: distance
      return a.distance - b.distance;
    });

    return result;
  }

  /**
   * Generate a normalized key for deduplication.
   */
  _generateKey(name, lat, lon) {
    const normName = (name || '').toLowerCase().trim().replace(/\s+/g, '_');
    return `${normName}_${lat.toFixed(4)}_${lon.toFixed(4)}`;
  }

  /**
   * Find a matching POI in the merged map by name similarity and proximity.
   */
  _findMatch(merged, name, lat, lon) {
    if (!name) return null;
    const normName = name.toLowerCase().trim();

    for (const [key, poi] of merged) {
      const poiName = poi.name.toLowerCase().trim();

      // Check proximity (< 80m)
      const dist = Geolocation.calculateDistance(poi.lat, poi.lon, lat, lon);
      if (dist > 80) continue;

      // Check name similarity
      if (
        poiName === normName ||
        poiName.includes(normName) ||
        normName.includes(poiName) ||
        this._similarity(poiName, normName) > 0.6
      ) {
        return key;
      }
    }

    return null;
  }

  /**
   * Simple string similarity (Dice coefficient).
   */
  _similarity(s1, s2) {
    if (!s1 || !s2) return 0;
    if (s1 === s2) return 1;

    const bigrams1 = new Set();
    for (let i = 0; i < s1.length - 1; i++) {
      bigrams1.add(s1.substring(i, i + 2));
    }

    const bigrams2 = new Set();
    for (let i = 0; i < s2.length - 1; i++) {
      bigrams2.add(s2.substring(i, i + 2));
    }

    let intersection = 0;
    for (const bigram of bigrams1) {
      if (bigrams2.has(bigram)) intersection++;
    }

    return (2 * intersection) / (bigrams1.size + bigrams2.size);
  }

  _notifyListeners(pois) {
    this.listeners.forEach((l) => l(pois));
  }
}

export default POIManager;
