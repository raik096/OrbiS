/**
 * OrbiS — Wikipedia API Client
 * Fetches geolocated articles and summaries from Wikipedia.
 */

class WikipediaAPI {
  constructor(lang = 'it') {
    this.lang = lang;
    this.baseUrl = `https://${lang}.wikipedia.org/w/api.php`;
    this.cache = new Map();
  }

  /**
   * Search for Wikipedia articles near a given location.
   * @param {number} lat
   * @param {number} lon
   * @param {number} radius - Search radius in meters (max 10000)
   * @returns {Promise<Array>} Array of nearby articles
   */
  async searchNearby(lat, lon, radius = 500) {
    const cacheKey = `nearby_${lat.toFixed(4)}_${lon.toFixed(4)}_${radius}`;
    if (this.cache.has(cacheKey)) {
      return this.cache.get(cacheKey);
    }

    const params = new URLSearchParams({
      action: 'query',
      format: 'json',
      generator: 'geosearch',
      ggscoord: `${lat}|${lon}`,
      ggsradius: Math.min(radius, 10000),
      ggslimit: 50,
      prop: 'coordinates|pageimages|description|info',
      inprop: 'url',
      piprop: 'thumbnail',
      pithumbsize: 400,
      origin: '*',
    });

    try {
      const response = await fetch(`${this.baseUrl}?${params}`);
      if (!response.ok) throw new Error(`Wikipedia HTTP ${response.status}`);
      const data = await response.json();

      if (!data.query || !data.query.pages) {
        return [];
      }

      const articles = Object.values(data.query.pages).map((page) => ({
        id: `wiki_${page.pageid}`,
        title: page.title,
        description: page.description || '',
        url: page.fullurl || `https://${this.lang}.wikipedia.org/wiki/${encodeURIComponent(page.title)}`,
        lat: page.coordinates?.[0]?.lat,
        lon: page.coordinates?.[0]?.lon,
        thumbnail: page.thumbnail?.source || null,
        source: 'wikipedia',
      }));

      this.cache.set(cacheKey, articles);
      return articles;
    } catch (error) {
      console.error('Wikipedia searchNearby error:', error);
      // Try fallback to English Wikipedia if Italian fails
      if (this.lang !== 'en') {
        return this._fallbackSearch(lat, lon, radius);
      }
      return [];
    }
  }

  /**
   * Get article summary (extract) by title.
   * @param {string} title
   * @returns {Promise<{extract: string, thumbnail: string|null}>}
   */
  async getArticleSummary(title) {
    const cacheKey = `summary_${title}`;
    if (this.cache.has(cacheKey)) {
      return this.cache.get(cacheKey);
    }

    const params = new URLSearchParams({
      action: 'query',
      format: 'json',
      titles: title,
      prop: 'extracts|pageimages',
      exintro: '1',
      explaintext: '1',
      exsentences: 10,
      piprop: 'thumbnail',
      pithumbsize: 800,
      origin: '*',
    });

    try {
      const response = await fetch(`${this.baseUrl}?${params}`);
      if (!response.ok) throw new Error(`Wikipedia HTTP ${response.status}`);
      const data = await response.json();

      if (!data.query || !data.query.pages) {
        return { extract: '', thumbnail: null };
      }

      const page = Object.values(data.query.pages)[0];
      if (page.pageid === undefined || page.pageid < 0) {
        // Page not found, try English
        if (this.lang !== 'en') {
          return this._fallbackSummary(title);
        }
        return { extract: '', thumbnail: null };
      }

      const result = {
        extract: page.extract || '',
        thumbnail: page.thumbnail?.source || null,
      };

      this.cache.set(cacheKey, result);
      return result;
    } catch (error) {
      console.error('Wikipedia getArticleSummary error:', error);
      return { extract: '', thumbnail: null };
    }
  }

  /**
   * Get HTML extract for richer formatting.
   * @param {string} title
   * @returns {Promise<string>}
   */
  async getArticleHTML(title) {
    const cacheKey = `html_${title}`;
    if (this.cache.has(cacheKey)) {
      return this.cache.get(cacheKey);
    }

    const params = new URLSearchParams({
      action: 'query',
      format: 'json',
      titles: title,
      prop: 'extracts',
      exintro: '1',
      origin: '*',
    });

    try {
      const response = await fetch(`${this.baseUrl}?${params}`);
      if (!response.ok) throw new Error(`Wikipedia HTTP ${response.status}`);
      const data = await response.json();

      if (!data.query?.pages) return '';

      const page = Object.values(data.query.pages)[0];
      const html = page.extract || '';

      this.cache.set(cacheKey, html);
      return html;
    } catch (error) {
      console.error('Wikipedia getArticleHTML error:', error);
      return '';
    }
  }

  /**
   * Get a very short summary (2–3 sentences) for use in the map popup bubble.
   * Lighter than getArticleSummary — only 3 sentences, plain text.
   * @param {string} title
   * @returns {Promise<string>} Short plain-text excerpt, or empty string
   */
  async getShortSummary(title) {
    const cacheKey = `short_${this.lang}_${title}`;
    if (this.cache.has(cacheKey)) {
      return this.cache.get(cacheKey);
    }

    const params = new URLSearchParams({
      action: 'query',
      format: 'json',
      titles: title,
      prop: 'extracts',
      exintro: '1',
      explaintext: '1',
      exsentences: 3,
      origin: '*',
    });

    try {
      const response = await fetch(`${this.baseUrl}?${params}`);
      if (!response.ok) throw new Error(`Wikipedia HTTP ${response.status}`);
      const data = await response.json();

      if (!data.query?.pages) {
        // Try English fallback
        if (this.lang !== 'en') return this._fallbackShortSummary(title);
        return '';
      }

      const page = Object.values(data.query.pages)[0];
      if (!page || page.pageid === undefined || page.pageid < 0) {
        if (this.lang !== 'en') return this._fallbackShortSummary(title);
        return '';
      }

      const text = (page.extract || '').trim();
      this.cache.set(cacheKey, text);
      return text;
    } catch (error) {
      console.error('Wikipedia getShortSummary error:', error);
      return '';
    }
  }

  // --- Private: Fallback to English Wikipedia ---

  async _fallbackSearch(lat, lon, radius) {
    const fallback = new WikipediaAPI('en');
    return fallback.searchNearby(lat, lon, radius);
  }

  async _fallbackSummary(title) {
    const fallback = new WikipediaAPI('en');
    return fallback.getArticleSummary(title);
  }

  async _fallbackShortSummary(title) {
    const fallback = new WikipediaAPI('en');
    return fallback.getShortSummary(title);
  }
}

export default WikipediaAPI;
