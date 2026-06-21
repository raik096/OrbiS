/**
 * OrbiS — POI List
 * Scrollable list of nearby POIs with category filters.
 */

import Icons from '../icons.js';
import { CATEGORY_LABELS, CATEGORY_COLORS } from '../poi-manager.js';
import Geolocation from '../geolocation.js';

class POIList {
  constructor() {
    this.container = null;
    this.pois = [];
    this.activeCategory = 'all';
    this.onPOISelect = null;
  }

  /**
   * Initialize the POI list.
   * @param {HTMLElement} container - The container element
   * @param {Function} onPOISelect - Callback when a POI is selected
   */
  init(container, onPOISelect) {
    this.container = container;
    this.onPOISelect = onPOISelect;
  }

  /**
   * Update the list with new POIs.
   * @param {Array} pois
   */
  update(pois) {
    this.pois = pois;
    this.render();
  }

  /**
   * Render the full list.
   */
  render() {
    if (!this.container) return;

    const filteredPOIs = this.activeCategory === 'all'
      ? this.pois
      : this.pois.filter((p) => p.category === this.activeCategory);

    // Get all categories present in the current POIs
    const categories = [...new Set(this.pois.map((p) => p.category))];

    this.container.innerHTML = `
      <div class="poi-list-header">
        <h3>Punti di Interesse</h3>
        <span class="poi-count">${filteredPOIs.length} ${filteredPOIs.length === 1 ? 'luogo' : 'luoghi'}</span>
      </div>

      ${categories.length > 1 ? `
        <div class="category-filters" id="category-filters">
          <button class="category-chip ${this.activeCategory === 'all' ? 'active' : ''}" data-category="all">
            ${Icons.filter}
            <span>Tutti</span>
          </button>
          ${categories.map((cat) => `
            <button class="category-chip ${this.activeCategory === cat ? 'active' : ''}" data-category="${cat}" style="${this.activeCategory === cat ? `background: ${CATEGORY_COLORS[cat]}22; border-color: ${CATEGORY_COLORS[cat]}44; color: ${CATEGORY_COLORS[cat]}` : ''}">
              ${Icons[cat] || Icons.default}
              <span>${CATEGORY_LABELS[cat] || cat}</span>
            </button>
          `).join('')}
        </div>
      ` : ''}

      <div class="poi-list-items" id="poi-list-items">
        ${filteredPOIs.length > 0
          ? filteredPOIs.map((poi) => this._renderCard(poi)).join('')
          : this._renderEmpty()
        }
      </div>
    `;

    this._bindEvents();
  }

  // --- Private ---

  _renderCard(poi) {
    const color = CATEGORY_COLORS[poi.category] || CATEGORY_COLORS.default;
    const categoryLabel = CATEGORY_LABELS[poi.category] || CATEGORY_LABELS.default;
    const icon = Icons[poi.category] || Icons.default;
    const distance = Geolocation.formatDistance(poi.distance);

    // Build preview text
    let preview = poi.description || '';
    if (preview.length > 100) {
      preview = preview.substring(0, 100) + '…';
    }

    return `
      <div class="poi-card" data-poi-id="${poi.id}" role="button" tabindex="0">
        <div class="poi-card-icon" style="background: ${color}15; color: ${color}">
          ${icon}
        </div>
        <div class="poi-card-content">
          <div class="poi-card-title">${this._escapeHtml(poi.name)}</div>
          <div class="poi-card-category" style="color: ${color}">${categoryLabel}</div>
          ${preview ? `<div class="poi-card-preview">${this._escapeHtml(preview)}</div>` : ''}
        </div>
        <div class="poi-card-distance">${distance}</div>
      </div>
    `;
  }

  _renderEmpty() {
    return `
      <div class="poi-list-empty">
        ${Icons.search}
        <h4>Nessun punto di interesse trovato</h4>
        <p>Prova ad allargare il raggio di ricerca o muoviti in una nuova posizione.</p>
      </div>
    `;
  }

  _bindEvents() {
    // Category filter clicks
    const filters = this.container.querySelectorAll('.category-chip');
    filters.forEach((chip) => {
      chip.addEventListener('click', () => {
        this.activeCategory = chip.dataset.category;
        this.render();
      });
    });

    // POI card clicks
    const cards = this.container.querySelectorAll('.poi-card');
    cards.forEach((card) => {
      const handler = () => {
        const poiId = card.dataset.poiId;
        const poi = this.pois.find((p) => p.id === poiId);
        if (poi) {
          this.onPOISelect?.(poi);
        }
      };
      card.addEventListener('click', handler);
      card.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          handler();
        }
      });
    });
  }

  _escapeHtml(str) {
    if (!str) return '';
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
  }
}

export default POIList;
