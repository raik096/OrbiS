/**
 * OrbiS — Detail Panel
 * Slide-in panel showing full details of a selected POI.
 */

import Icons from '../icons.js';
import { CATEGORY_LABELS, CATEGORY_COLORS } from '../poi-manager.js';
import Geolocation from '../geolocation.js';

/**
 * Guard against javascript: and other unsafe protocols injected via OSM tags.
 * Only http: and https: are considered safe for external links.
 * @param {string} url
 * @returns {boolean}
 */
function _isSafeUrl(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch (_) {
    return false;
  }
}

class DetailPanel {
  constructor() {
    this.element = document.getElementById('detail-panel');
    this.currentPOI = null;
    this.onClose = null;
  }

  /**
   * Initialize the detail panel.
   * @param {Function} onClose - Callback when panel is closed
   */
  init(onClose) {
    this.onClose = onClose;
  }

  /**
   * Open the panel with a POI (show skeleton while loading).
   * @param {Object} poi - The POI object
   */
  open(poi) {
    this.currentPOI = poi;
    this._renderSkeleton(poi);
    this.element.classList.add('open');
    document.body.style.overflow = 'hidden';
  }

  /**
   * Update the panel with full POI details (after loading).
   * @param {Object} poi - The enriched POI object with full extract
   */
  update(poi) {
    this.currentPOI = poi;
    this._renderFull(poi);
  }

  /**
   * Close the panel.
   */
  close() {
    this.element.classList.remove('open');
    document.body.style.overflow = '';
    this.currentPOI = null;
    this.onClose?.();
  }

  /**
   * Check if the panel is open.
   */
  isOpen() {
    return this.element.classList.contains('open');
  }

  // --- Private rendering ---

  _renderSkeleton(poi) {
    const color = CATEGORY_COLORS[poi.category] || CATEGORY_COLORS.default;
    const categoryLabel = CATEGORY_LABELS[poi.category] || CATEGORY_LABELS.default;

    this.element.innerHTML = `
      <div class="detail-header">
        <button class="detail-back-btn" id="detail-close-btn" aria-label="Chiudi">
          ${Icons.back}
        </button>
        <div class="detail-header-info">
          <div class="detail-header-title">${this._escapeHtml(poi.name)}</div>
          <div class="detail-header-category" style="color: ${color}">${categoryLabel}</div>
        </div>
      </div>

      <div class="detail-image-container">
        ${poi.image
          ? `<img class="detail-image" src="${poi.image}" alt="${this._escapeHtml(poi.name)}" onerror="this.parentElement.innerHTML='<div class=\\'detail-image-placeholder\\'>${Icons.default}</div>'">`
          : `<div class="detail-image-placeholder">${Icons[poi.category] || Icons.default}</div>`
        }
        <div class="detail-image-gradient"></div>
      </div>

      <div class="detail-body">
        <h1 class="detail-title">${this._escapeHtml(poi.name)}</h1>

        <div class="detail-meta">
          <span class="detail-meta-chip accent" style="background: ${color}22; border-color: ${color}44; color: ${color}">
            ${Icons[poi.category] || Icons.default}
            ${categoryLabel}
          </span>
          <span class="detail-meta-chip">
            ${Icons.distance}
            ${Geolocation.formatDistance(poi.distance)}
          </span>
          ${poi.sources.length > 1 ? `
            <span class="detail-meta-chip">
              ${Icons.info}
              ${poi.sources.length} fonti
            </span>
          ` : ''}
        </div>

        <div class="detail-section">
          <div class="detail-section-title">
            ${Icons.history}
            <span>Descrizione</span>
          </div>
          <div class="detail-extract">
            <div class="skeleton skeleton-text" style="width: 100%"></div>
            <div class="skeleton skeleton-text" style="width: 95%"></div>
            <div class="skeleton skeleton-text" style="width: 88%"></div>
            <div class="skeleton skeleton-text" style="width: 92%"></div>
            <div class="skeleton skeleton-text" style="width: 60%"></div>
          </div>
        </div>
      </div>
    `;

    this._bindCloseButton();
  }

  _renderFull(poi) {
    const color = CATEGORY_COLORS[poi.category] || CATEGORY_COLORS.default;
    const categoryLabel = CATEGORY_LABELS[poi.category] || CATEGORY_LABELS.default;

    // Build metadata grid
    let metadataHTML = '';
    const metaItems = [];
    if (poi.inception) {
      metaItems.push({ label: 'Anno', value: poi.inception });
    }
    if (poi.architect) {
      metaItems.push({ label: 'Architetto', value: poi.architect });
    }
    if (poi.style) {
      metaItems.push({ label: 'Stile', value: poi.style });
    }
    if (poi.address) {
      metaItems.push({ label: 'Indirizzo', value: poi.address });
    }

    if (metaItems.length > 0) {
      metadataHTML = `
        <div class="detail-section">
          <div class="detail-section-title">
            ${Icons.info}
            <span>Informazioni</span>
          </div>
          <div class="detail-metadata-grid">
            ${metaItems.map(item => `
              <div class="detail-metadata-item">
                <div class="detail-metadata-label">${item.label}</div>
                <div class="detail-metadata-value">${this._escapeHtml(item.value)}</div>
              </div>
            `).join('')}
          </div>
        </div>
      `;
    }

    // Build description section
    let descriptionHTML = '';
    const extract = poi.fullExtract || poi.htmlExtract || poi.description || '';

    if (extract) {
      // Use HTML extract if available, otherwise plain text
      const content = poi.htmlExtract
        ? poi.htmlExtract
        : `<p>${this._escapeHtml(extract)}</p>`;

      descriptionHTML = `
        <div class="detail-section">
          <div class="detail-section-title">
            ${Icons.history}
            <span>Storia e Descrizione</span>
          </div>
          <div class="detail-extract">${content}</div>
        </div>
      `;
    } else {
      descriptionHTML = `
        <div class="detail-section">
          <div class="detail-section-title">
            ${Icons.history}
            <span>Descrizione</span>
          </div>
          <div class="detail-extract">
            <p style="color: var(--color-text-tertiary); font-style: italic;">
              Nessuna descrizione disponibile per questo luogo.
            </p>
          </div>
        </div>
      `;
    }

    // Fonti (Sources)
    let sourcesHTML = `
      <div class="detail-section" style="margin-top: 32px; border-top: 1px solid rgba(255, 255, 255, 0.06); padding-top: 24px;">
        <div class="detail-section-title">
          ${Icons.info}
          <span>Fonti dei Dati</span>
        </div>
        <div style="display: flex; flex-direction: column; gap: 8px;">
    `;

    if (poi.wikiUrl) {
      sourcesHTML += `
        <a href="${poi.wikiUrl}" target="_blank" rel="noopener noreferrer" class="detail-wiki-link" style="margin-top: 8px;">
          ${Icons.wikipedia}
          <span>Articolo Wikipedia</span>
          <span class="arrow">${Icons.externalLink}</span>
        </a>
      `;
    }

    if (poi.wikidataId) {
      sourcesHTML += `
        <a href="https://www.wikidata.org/wiki/${poi.wikidataId}" target="_blank" rel="noopener noreferrer" class="detail-wiki-link" style="margin-top: 8px;">
          <svg viewBox="0 0 24 24" fill="currentColor" width="20" height="20">
            <path d="M11 2h2v20h-2zM5 6h2v16H5zM17 6h2v16h-2zM1 10h2v12H1zM21 10h2v12h-2z"/>
          </svg>
          <span>Dati Wikidata</span>
          <span class="arrow">${Icons.externalLink}</span>
        </a>
      `;
    }

    if (poi.osmUrl) {
      sourcesHTML += `
        <a href="${poi.osmUrl}" target="_blank" rel="noopener noreferrer" class="detail-wiki-link" style="margin-top: 8px;">
          <svg viewBox="0 0 24 24" fill="currentColor" width="20" height="20">
            <circle cx="12" cy="12" r="10" fill="none" stroke="currentColor" stroke-width="2"/>
            <path d="M8 8l8 8M16 8l-8 8" stroke="currentColor" stroke-width="2"/>
          </svg>
          <span>Mappa OpenStreetMap</span>
          <span class="arrow">${Icons.externalLink}</span>
        </a>
      `;
    }

    if (poi.website && _isSafeUrl(poi.website)) {
      sourcesHTML += `
        <a href="${poi.website}" target="_blank" rel="noopener noreferrer" class="detail-wiki-link" style="margin-top: 8px; border-color: var(--color-accent); background: var(--color-accent-subtle);">
          ${Icons.externalLink}
          <span>Sito Web Ufficiale</span>
          <span class="arrow">${Icons.arrowRight}</span>
        </a>
      `;
    }

    // Aggiungo il link per la ricerca libera sul web
    const searchQuery = encodeURIComponent(`${poi.name} storia turismo`);
    sourcesHTML += `
      <a href="https://www.google.com/search?q=${searchQuery}" target="_blank" rel="noopener noreferrer" class="detail-wiki-link" style="margin-top: 8px; border-color: #4285f4; background: rgba(66, 133, 244, 0.1);">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="20" height="20">
          <circle cx="11" cy="11" r="8"></circle>
          <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
        </svg>
        <span>Cerca articoli sul Web</span>
        <span class="arrow">${Icons.externalLink}</span>
      </a>
    `;

    sourcesHTML += `</div></div>`;

    this.element.innerHTML = `
      <div class="detail-header">
        <button class="detail-back-btn" id="detail-close-btn" aria-label="Chiudi">
          ${Icons.back}
        </button>
        <div class="detail-header-info">
          <div class="detail-header-title">${this._escapeHtml(poi.name)}</div>
          <div class="detail-header-category" style="color: ${color}">${categoryLabel}</div>
        </div>
      </div>

      <div class="detail-image-container">
        ${poi.image
          ? `<img class="detail-image" src="${poi.image}" alt="${this._escapeHtml(poi.name)}" onerror="this.parentElement.innerHTML='<div class=\\'detail-image-placeholder\\'>${Icons.default}</div><div class=\\'detail-image-gradient\\'></div>'">`
          : `<div class="detail-image-placeholder">${Icons[poi.category] || Icons.default}</div>`
        }
        <div class="detail-image-gradient"></div>
      </div>

      <div class="detail-body">
        <h1 class="detail-title">${this._escapeHtml(poi.name)}</h1>

        <div class="detail-meta">
          <span class="detail-meta-chip accent" style="background: ${color}22; border-color: ${color}44; color: ${color}">
            ${Icons[poi.category] || Icons.default}
            ${categoryLabel}
          </span>
          <span class="detail-meta-chip">
            ${Icons.distance}
            ${Geolocation.formatDistance(poi.distance)}
          </span>
          ${poi.sources.length > 1 ? `
            <span class="detail-meta-chip">
              ${Icons.info}
              ${poi.sources.length} fonti
            </span>
          ` : ''}
        </div>

        ${metadataHTML}
        ${descriptionHTML}
        ${sourcesHTML}
      </div>
    `;

    this._bindCloseButton();
  }

  _bindCloseButton() {
    const closeBtn = document.getElementById('detail-close-btn');
    if (closeBtn) {
      closeBtn.addEventListener('click', () => this.close());
    }
  }

  _escapeHtml(str) {
    if (!str) return '';
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
  }
}

export default DetailPanel;
