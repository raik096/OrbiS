/**
 * OrbiS — Detail Panel
 * Slide-in panel showing full details of a selected POI.
 */

import Icons from '../icons.js';
import { CATEGORY_LABELS, CATEGORY_COLORS } from '../poi-manager.js';
import Geolocation from '../geolocation.js';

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

    // Wikipedia link
    let wikiLinkHTML = '';
    if (poi.wikiUrl) {
      wikiLinkHTML = `
        <a href="${poi.wikiUrl}" target="_blank" rel="noopener noreferrer" class="detail-wiki-link">
          ${Icons.wikipedia}
          <span>Leggi su Wikipedia</span>
          <span class="arrow">${Icons.externalLink}</span>
        </a>
      `;
    }

    // Website link
    let websiteLinkHTML = '';
    if (poi.website) {
      websiteLinkHTML = `
        <a href="${poi.website}" target="_blank" rel="noopener noreferrer" class="detail-wiki-link" style="margin-top: 8px;">
          ${Icons.externalLink}
          <span>Sito web ufficiale</span>
          <span class="arrow">${Icons.arrowRight}</span>
        </a>
      `;
    }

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
        ${wikiLinkHTML}
        ${websiteLinkHTML}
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
