/**
 * OrbiS — History Panel ("Fantasmi del Passato")
 *
 * Full-screen slide-in panel that displays the AI-generated historical
 * narrative for a scanned area, a timeline of events, and notable people.
 */

import Icons from '../icons.js';

class HistoryPanel {
  constructor() {
    this.element   = null;
    this.isVisible = false;
  }

  init() {
    this.element = document.getElementById('history-panel');
  }

  // =========================================================================
  // State management
  // =========================================================================

  /** Show the panel immediately with a skeleton loading state. */
  openLoading(locationLabel = 'Quest\'area') {
    this.isVisible = true;
    this.element.innerHTML = this._skeletonHTML(locationLabel);
    this.element.classList.add('open');
    this._bindClose();
  }

  /** Replace skeleton with the final AI narrative + data. */
  updateWithResult(narrative, sources, events, people) {
    if (!this.isVisible) return;
    this.element.innerHTML = this._fullHTML(narrative, sources, events, people);
    this._bindClose();
  }

  /** Show a "no data found" message. */
  updateEmpty() {
    if (!this.isVisible) return;
    this.element.innerHTML = this._emptyHTML();
    this._bindClose();
  }

  /** Show a generic error state. */
  updateError() {
    if (!this.isVisible) return;
    this.element.innerHTML = this._errorHTML();
    this._bindClose();
  }

  close() {
    this.isVisible = false;
    this.element.classList.remove('open');
  }

  isOpen() { return this.isVisible; }

  // =========================================================================
  // Private: HTML builders
  // =========================================================================

  _header(subtitle) {
    return `
      <div class="history-header">
        <div class="history-header-icon">${Icons.history}</div>
        <div class="history-header-text">
          <div class="history-header-eyebrow">Fantasmi del Passato</div>
          <div class="history-header-title">${this._esc(subtitle)}</div>
        </div>
        <button class="history-close-btn" id="history-close-btn" aria-label="Chiudi">
          ${Icons.close}
        </button>
      </div>`;
  }

  _skeletonHTML(locationLabel) {
    return `
      <div class="history-panel-inner">
        ${this._header(locationLabel)}
        <div class="history-body">
          <div class="history-ai-status">
            <div class="loading-spinner" style="width:13px;height:13px;border-width:1.5px;flex-shrink:0"></div>
            <span>Recupero dati storici e generazione narrativa…</span>
          </div>
          <div class="history-skeleton-block">
            <div class="skeleton skeleton-text" style="width:100%"></div>
            <div class="skeleton skeleton-text" style="width:96%"></div>
            <div class="skeleton skeleton-text" style="width:88%"></div>
            <div class="skeleton skeleton-text" style="width:93%"></div>
            <div class="skeleton skeleton-text" style="width:72%"></div>
          </div>
          <div class="history-skeleton-block" style="margin-top:24px">
            <div class="history-section-title">${Icons.history}<span>Recupero eventi…</span></div>
            <div class="skeleton skeleton-text" style="width:55%"></div>
            <div class="skeleton skeleton-text" style="width:40%"></div>
          </div>
        </div>
      </div>`;
  }

  _fullHTML(narrative, sources, events, people) {
    const eventsHTML = events.length > 0 ? `
      <div class="history-section">
        <div class="history-section-title">${Icons.radar}<span>Eventi Storici Rilevati</span></div>
        <ul class="history-timeline">
          ${events.map(e => `
            <li class="history-timeline-item">
              <div class="history-timeline-dot"></div>
              <div class="history-timeline-content">
                <div class="history-timeline-name">${this._esc(e.name)}</div>
                ${e.inception ? `<div class="history-timeline-year">${this._esc(e.inception)}</div>` : ''}
                ${e.description ? `<div class="history-timeline-desc">${this._esc(e.description)}</div>` : ''}
                ${e.wikidataUrl ? `<a class="history-timeline-link" href="${this._esc(e.wikidataUrl)}" target="_blank" rel="noopener">Wikidata ${Icons.externalLink}</a>` : ''}
              </div>
            </li>`).join('')}
        </ul>
      </div>` : '';

    const peopleHTML = people.length > 0 ? `
      <div class="history-section">
        <div class="history-section-title">${Icons.info}<span>Personaggi Storici</span></div>
        <div class="history-people">
          ${people.map(p => `
            <div class="history-person">
              <div class="history-person-name">${this._esc(p.name)}</div>
              ${p.description ? `<div class="history-person-desc">${this._esc(p.description)}</div>` : ''}
            </div>`).join('')}
        </div>
      </div>` : '';

    const sourcesHTML = sources.length > 0 ? `
      <div class="history-sources-row">
        ${sources.slice(0, 8).map(s => {
          const href = s.url ? `href="${this._esc(s.url)}" target="_blank" rel="noopener"` : '';
          const tag  = s.url ? 'a' : 'span';
          return `<${tag} ${href} class="history-source-chip history-source-${this._esc(s.type)}">${this._esc(s.label)}</${tag}>`;
        }).join('')}
      </div>` : '';

    return `
      <div class="history-panel-inner">
        ${this._header('Narrativa Storica')}
        <div class="history-body">
          <div class="history-section">
            <div class="history-ai-badge">
              ${Icons.compass}
              <span>Sintesi AI</span>
            </div>
            <blockquote class="history-narrative">${this._esc(narrative)}</blockquote>
          </div>
          ${eventsHTML}
          ${peopleHTML}
          ${sourcesHTML}
        </div>
      </div>`;
  }

  _emptyHTML() {
    return `
      <div class="history-panel-inner">
        ${this._header('Area inesplorata')}
        <div class="history-body">
          <div class="history-empty">
            <div class="history-empty-icon">${Icons.search}</div>
            <p>Nessun evento storico documentato trovato in questa area.</p>
            <p>Prova ad aumentare il raggio o a esplorare una zona diversa.</p>
          </div>
        </div>
      </div>`;
  }

  _errorHTML() {
    return `
      <div class="history-panel-inner">
        ${this._header('Errore di ricerca')}
        <div class="history-body">
          <div class="history-empty">
            <div class="history-empty-icon">${Icons.info}</div>
            <p>Si è verificato un errore durante la ricerca storica.</p>
            <p>Controlla la connessione e riprova.</p>
          </div>
        </div>
      </div>`;
  }

  _bindClose() {
    const btn = document.getElementById('history-close-btn');
    if (btn) btn.addEventListener('click', () => this.close());
  }

  _esc(str) {
    if (!str) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }
}

export default HistoryPanel;
