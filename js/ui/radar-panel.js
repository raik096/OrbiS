/**
 * OrbiS — Radar Panel
 *
 * "Fantasmi della Storia" — the Discovery Event UI.
 *
 * A glass-morphic card that slides up from the bottom of the map when a new
 * historical narrative is ready. It is completely independent of DetailPanel
 * and POIList (additive layer — those modules are untouched).
 *
 * States:
 *   hidden    — default, card is off-screen
 *   scanning  — pulsing skeleton while Wikidata + AI are working
 *   ai-load   — AI model is downloading (shows progress bar)
 *   result    — narrative text + entity chips
 *   no-data   — friendly "nothing found" message
 *   error     — unexpected failure
 */

import { GENRE_LABELS } from '../genre-labels.js';

class RadarPanel {
  constructor() {
    this.element = null;
    this._dismissTimeout = null;
  }

  /**
   * Create and mount the panel DOM into #app.
   */
  init() {
    // Avoid double-init
    if (document.getElementById('radar-panel')) {
      this.element = document.getElementById('radar-panel');
      return;
    }

    this.element = document.createElement('div');
    this.element.id = 'radar-panel';
    this.element.setAttribute('role', 'status');
    this.element.setAttribute('aria-live', 'polite');
    this.element.setAttribute('aria-label', 'Fantasmi della Storia — storico dell\'area');

    this.element.innerHTML = this._buildShellHTML();
    document.getElementById('app').appendChild(this.element);

    this._bindEvents();
  }

  // =========================================================================
  // State transitions
  // =========================================================================

  /** Slide panel off-screen. */
  hide() {
    this._clearDismissTimer();
    this.element.classList.remove('is-visible');
    this.element.classList.add('is-hidden');
  }

  /**
   * Show the scanning / loading skeleton.
   */
  showScanning() {
    this._clearDismissTimer();
    this._setBody(this._buildScanningHTML());
    this._show();
  }

  /**
   * Update the body to reflect AI model download progress.
   * Called while the worker emits progress events before model_ready.
   * @param {Object} evt - progress event from ai-worker-bus
   */
  onAIProgress(evt) {
    if (!this.element.classList.contains('is-visible')) return;

    const { type, progress, file } = evt;

    if (type === 'model_ready') {
      // Switch back to the generic "generating" skeleton
      this._setBody(this._buildScanningHTML(true));
      return;
    }

    if (type === 'model_error' || type === 'model_oom') {
      // Not an error state for the user: the worker bus resolves the request
      // with a template narrative right after this event. Keep the skeleton
      // up until that result lands instead of flashing an error card.
      this._setBody(this._buildScanningHTML(true));
      return;
    }

    // progress event
    const isIndeterminate = progress === null || !Number.isFinite(progress);
    const pct = isIndeterminate ? null : Math.round(progress);
    const label = isIndeterminate
      ? 'Caricamento modello AI…'
      : `Download modello AI… ${file ? file.split('/').pop() : ''}`;

    this._setBody(this._buildProgressHTML(pct, label));
  }

  /**
   * Show the AI narrative result.
   * @param {Object} opts
   * @param {string}  opts.summary  - AI-generated narrative
   * @param {Array}   opts.facts    - Raw Wikidata facts array
   * @param {string}  [opts.genre]  - Dominant narrative genre of the area
   * @param {number}  opts.lat
   * @param {number}  opts.lng
   */
  showResult({ summary, facts, genre }) {
    this._clearDismissTimer();
    const entityCount = facts.length;
    const genreInfo = GENRE_LABELS[genre] || GENRE_LABELS.heritage;
    // Remember whose text the headline is, so live swaps only upgrade the
    // same place (or claim the headline when it was a bare description).
    const headlineFact = facts.find((f) => f.narration === summary);
    this._headlineQid = headlineFact && headlineFact.narrationSource !== 'wikidata'
      ? headlineFact.qid
      : null;

    const chipsHTML = facts
      .slice(0, 6) // show max 6 chips to avoid overflow
      .map(
        (f) =>
          `<span class="radar-entity-chip" title="${this._esc(f.description)}">${this._esc(f.name)}${f.year ? ` <em>${this._esc(f.year)}</em>` : ''}</span>`
      )
      .join('');

    const moreCount = facts.length > 6 ? facts.length - 6 : 0;

    this._setBody(`
      <div class="radar-genre-badge" data-genre="${this._esc(genre || 'heritage')}">
        <span class="radar-genre-icon">${genreInfo.icon}</span>
        <span class="radar-genre-label">${genreInfo.label}</span>
      </div>
      <div class="radar-result-narrative">
        <p>${this._esc(summary)}</p>
      </div>
      <div class="radar-entity-list" aria-label="Luoghi trovati">
        ${chipsHTML}
        ${moreCount > 0 ? `<span class="radar-entity-chip radar-entity-chip--more">+${moreCount} altri</span>` : ''}
      </div>
    `);

    // Update header entity count
    const countEl = this.element.querySelector('.radar-entity-count');
    if (countEl) countEl.textContent = `${entityCount} ${entityCount === 1 ? 'luogo trovato' : 'luoghi trovati'}`;

    // Update status badge
    const badge = this.element.querySelector('.radar-status-badge');
    if (badge) {
      badge.classList.remove('is-scanning');
      badge.classList.add('is-live');
      badge.textContent = '● LIVE';
    }

    this._show();
  }

  /**
   * Live-swap the narrative when a generated narration becomes ready for a
   * place in the current reveal (description-first rule: the panel never
   * waited for this — it upgrades in place).
   * @param {string} qid
   * @param {string} text
   */
  updateNarration(qid, text) {
    if (!this.element?.classList.contains('is-visible')) return;
    const narrative = this.element.querySelector('.radar-result-narrative p');
    if (!narrative) return;
    // Upgrade the headline only if the panel is showing this place's text
    // implicitly (first render tracked via data attribute) — otherwise leave
    // the current curated headline alone; chips tooltips update regardless.
    if (this._headlineQid && this._headlineQid !== qid) return;
    narrative.classList.add('radar-narrative-swap');
    narrative.textContent = text;
    this._headlineQid = qid;
  }

  /**
   * Show "no historical data" for this area.
   */
  showNoData() {
    this._setBody(`
      <div class="radar-empty-state">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" width="32" height="32">
          <circle cx="12" cy="12" r="10"/>
          <path d="M12 8v4M12 16h.01"/>
        </svg>
        <p>Nessun dato storico trovato in quest'area.</p>
        <p class="radar-empty-hint">Prova a muoverti — la storia è dietro ogni angolo.</p>
      </div>
    `);

    const badge = this.element.querySelector('.radar-status-badge');
    if (badge) {
      badge.classList.remove('is-scanning', 'is-live');
      badge.textContent = '○ IN ASCOLTO';
    }

    const countEl = this.element.querySelector('.radar-entity-count');
    if (countEl) countEl.textContent = '';

    this._show();

    // Auto-dismiss after 6 seconds if no data
    this._dismissTimeout = setTimeout(() => this.hide(), 6000);
  }

  /**
   * Show error state.
   * @param {string} [message]
   */
  showError(message) {
    this._setBody(`
      <div class="radar-empty-state">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" width="32" height="32">
          <path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/>
          <line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>
        </svg>
        <p>Errore nella scansione storica.</p>
        <p class="radar-empty-hint">${this._esc(message || 'Riprova tra qualche momento.')}</p>
      </div>
    `);

    this._show();
  }

  // =========================================================================
  // Private — rendering helpers
  // =========================================================================

  _buildShellHTML() {
    return `
      <div class="radar-panel-drag-handle" id="radar-panel-handle">
        <div class="radar-panel-handle-bar"></div>
      </div>

      <div class="radar-panel-header">
        <div class="radar-header-left">
          <span class="radar-status-badge is-scanning">◌ SCANSIONE</span>
          <span class="radar-entity-count"></span>
        </div>
        <h2 class="radar-panel-title">Fantasmi della Storia</h2>
        <button class="radar-close-btn" id="radar-close-btn" aria-label="Chiudi pannello radar">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" width="16" height="16">
            <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
          </svg>
        </button>
      </div>

      <div class="radar-panel-body" id="radar-panel-body">
        ${this._buildScanningHTML()}
      </div>
    `;
  }

  _buildScanningHTML(generating = false) {
    return `
      <div class="radar-scanning-state">
        <div class="radar-scan-label">
          <span class="radar-scan-dot"></span>
          ${generating ? 'Generazione narrazione storica…' : 'Analisi del suolo storico…'}
        </div>
        <div class="radar-skeleton">
          <div class="radar-skeleton-line" style="width:92%"></div>
          <div class="radar-skeleton-line" style="width:80%"></div>
          <div class="radar-skeleton-line" style="width:87%"></div>
          <div class="radar-skeleton-line" style="width:65%"></div>
        </div>
      </div>
    `;
  }

  _buildProgressHTML(pct, label) {
    const isIndeterminate = pct === null;
    const barClass = isIndeterminate
      ? 'radar-progress-bar radar-progress-bar--indeterminate'
      : 'radar-progress-bar';
    const barStyle = isIndeterminate ? '' : `width:${pct}%`;
    const pctText = isIndeterminate ? '…' : `${pct}%`;

    return `
      <div class="radar-progress-container" role="status" aria-live="polite">
        <div class="radar-progress-label">
          <span>${this._esc(label)}</span>
          <strong>${pctText}</strong>
        </div>
        <div class="radar-progress-track">
          <div class="${barClass}" style="${barStyle}"></div>
        </div>
      </div>
    `;
  }

  _setBody(html) {
    const body = this.element.querySelector('#radar-panel-body');
    if (body) body.innerHTML = html;
  }

  _show() {
    this.element.classList.remove('is-hidden');
    this.element.classList.add('is-visible');
  }

  _clearDismissTimer() {
    if (this._dismissTimeout) {
      clearTimeout(this._dismissTimeout);
      this._dismissTimeout = null;
    }
  }

  _bindEvents() {
    const closeBtn = this.element.querySelector('#radar-close-btn');
    if (closeBtn) {
      closeBtn.addEventListener('click', () => this.hide());
    }

    // Swipe-down to dismiss
    let startY = 0;
    const handle = this.element.querySelector('#radar-panel-handle');
    if (handle) {
      handle.addEventListener('touchstart', (e) => {
        startY = e.touches[0].clientY;
      }, { passive: true });

      handle.addEventListener('touchend', (e) => {
        const delta = e.changedTouches[0].clientY - startY;
        if (delta > 50) this.hide();
      }, { passive: true });
    }
  }

  _esc(str) {
    if (!str) return '';
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }
}

export default RadarPanel;
