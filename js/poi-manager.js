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
import aiWorkerBus from './ai-worker-bus.js';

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
    // aiModelReady is now driven by the shared aiWorkerBus singleton.
    // POIManager no longer owns its own Worker — this eliminates the
    // duplicate mt5-small download that previously occurred.
    this.aiModelReady = false;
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
   * Generate an AI summary for a popup using the best available text source.
   * Source fallback chain: Wikipedia intro -> Wikidata description -> OSM tags.
   * @param {Object} poi
   * @param {{ onProgress?: Function }} options
   * @returns {Promise<{ snippet: string, sources: Array<{label, url, type}> }>}
   */
  async getAIPopupSummary(poi, options = {}) {
    if (poi._aiPopupSummary) return poi._aiPopupSummary;

    const raw = await this._getPopupRawText(poi);
    const sources = this._buildPopupSources(poi);
    const rawText = raw.text || this._categoryFallbackText(poi);

    try {
      const snippet = await this._summarizeWithWorker(rawText, options.onProgress);
      const result = {
        snippet: this._cleanSnippet(snippet || rawText),
        sources,
        sourceType: raw.type,
      };
      poi._aiPopupSummary = result;
      return result;
    } catch (error) {
      console.warn('AI popup summary failed, using fallback text:', error);
      const result = {
        snippet: this._cleanSnippet(rawText),
        sources,
        sourceType: raw.type,
      };
      poi._aiPopupSummary = result;
      return result;
    }
  }

  /**
   * Fetch a short historical snippet and source list for the map speech bubble popup.
   * Uses cache so repeat opens are instant.
   * @param {Object} poi
   * @returns {Promise<{ snippet: string, sources: Array<{label, url, icon}> }>}
   */
  async getPopupSummary(poi) {
    // Return cached result if already fetched
    if (poi._popupSummary) return poi._popupSummary;

    let snippet = '';
    const sources = [];

    // 1. Try Wikipedia short summary (highest quality)
    if (poi.wikiTitle) {
      try {
        const text = await this.wikipedia.getShortSummary(poi.wikiTitle);
        if (text) snippet = text;
      } catch (e) {
        // silent — fall through
      }
    }

    // 2. Fallback: Wikidata description
    if (!snippet && poi.description) {
      snippet = poi.description;
    }

    // 3. Fallback: category-contextual phrase
    if (!snippet) {
      snippet = this._categoryFallbackText(poi);
    }

    // Build source list
    if (poi.wikiUrl) {
      sources.push({ label: 'Wikipedia', url: poi.wikiUrl, type: 'wikipedia' });
    }
    if (poi.wikidataId) {
      sources.push({
        label: 'Wikidata',
        url: `https://www.wikidata.org/wiki/${poi.wikidataId}`,
        type: 'wikidata',
      });
    }
    if (poi.osmUrl) {
      sources.push({ label: 'OpenStreetMap', url: poi.osmUrl, type: 'osm' });
    }

    const result = { snippet, sources };
    poi._popupSummary = result; // cache on the POI object
    return result;
  }

  isAIModelReady() {
    return this.aiModelReady;
  }

  /**
   * Generate a contextual fallback description based on POI category.
   * @param {Object} poi
   * @returns {string}
   */
  _categoryFallbackText(poi) {
    const name = poi.name || 'Questo luogo';
    const inception = poi.inception ? ` (${poi.inception})` : '';
    const architect = poi.architect ? `, progettato da ${poi.architect}` : '';

    const templates = {
      church: `${name}${inception} è un luogo di culto di interesse storico e architettonico${architect}.`,
      palace: `${name}${inception} è un palazzo storico che testimonia l'architettura del passato${architect}.`,
      monument: `${name} è un monumento che commemora eventi o figure di rilevanza storica.`,
      museum: `${name} è un museo dedicato alla conservazione e valorizzazione del patrimonio culturale.`,
      square: `${name} è una piazza storica che ha fatto da cornice a eventi importanti nel corso dei secoli.`,
      ruins: `${name} sono rovine storiche che testimoniano l'insediamento umano in quest'area nel passato.`,
      tower: `${name}${inception} è una torre storica, un tempo parte del sistema difensivo o di avvistamento della zona.`,
      fountain: `${name} è una fontana storica, punto di ritrovo e simbolo della vita urbana nei secoli passati.`,
      bridge: `${name} è un ponte storico che ha svolto un ruolo chiave nelle comunicazioni e nel commercio della zona.`,
      garden: `${name} è un giardino storico che offre uno spazio verde di pregio nel tessuto urbano.`,
      default: `${name} è un luogo di interesse storico e culturale che vale la pena esplorare.`,
    };

    return templates[poi.category] || templates.default;
  }

  /**
   * Summarize text using the shared AI worker bus.
   * The bus resolves requests via the singleton mt5-small worker.
   * On Android OOM it automatically uses the template fallback.
   * @param {string} text
   * @param {Function} [onProgress]
   * @returns {Promise<string>}
   */
  _summarizeWithWorker(text, onProgress) {
    return new Promise((resolve, reject) => {
      aiWorkerBus.summarize(text, {
        idPrefix: 'poi',
        onProgress: (evt) => {
          // Mirror model_ready into our local flag so map-view.js can query it
          if (evt.type === 'model_ready') this.aiModelReady = true;
          onProgress?.(evt);
        },
        onResult: resolve,
        onError: reject,
      });
    });
  }

  async _getPopupRawText(poi) {
    if (poi.wikiTitle) {
      try {
        const summary = await this.wikipedia.getArticleSummary(poi.wikiTitle);
        if (summary?.extract) {
          return { text: summary.extract, type: 'wikipedia' };
        }
      } catch (error) {
        console.warn('Wikipedia intro unavailable for AI popup:', error);
      }
    }

    if (poi.description) {
      return { text: poi.description, type: 'wikidata' };
    }

    const osmText = this._osmTagFallbackText(poi);
    if (osmText) {
      return { text: osmText, type: 'osm' };
    }

    return { text: this._categoryFallbackText(poi), type: 'fallback' };
  }

  _osmTagFallbackText(poi) {
    const tags = poi.osmTags || {};
    const values = [
      tags.description,
      tags['description:it'],
      tags.historic ? `historic=${tags.historic}` : '',
      tags.tourism ? `tourism=${tags.tourism}` : '',
      tags.amenity ? `amenity=${tags.amenity}` : '',
      tags.building ? `building=${tags.building}` : '',
    ].filter(Boolean);

    if (values.length === 0) return '';

    return `${poi.name}: ${values.join('. ')}`;
  }

  _buildPopupSources(poi) {
    const sources = [];

    if (poi.wikiUrl) {
      sources.push({ label: 'Wikipedia', url: poi.wikiUrl, type: 'wikipedia' });
    }
    if (poi.wikidataId) {
      sources.push({
        label: 'Wikidata',
        url: `https://www.wikidata.org/wiki/${poi.wikidataId}`,
        type: 'wikidata',
      });
    }
    if (poi.osmUrl) {
      sources.push({ label: 'OpenStreetMap', url: poi.osmUrl, type: 'osm' });
    }

    return sources;
  }

  _cleanSnippet(text) {
    return String(text || '')
      .replace(/^summarize:\s*/i, '')
      .replace(/\s+/g, ' ')
      .trim();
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
        osmTags: osm.tags || {},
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
          osmTags: {},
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
            osmTags: {},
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
