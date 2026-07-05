/**
 * OrbiS — Developer Test Panel
 *
 * A floating debug overlay that appears only on localhost (auto-detected).
 * Allows stress-testing the Passive Historical Radar without physical movement:
 *   • Preset city coordinates (Rome, Bologna, Florence, Venice, Paris, Berlin)
 *   • Manual lat/lng input
 *   • Radar radius slider (50m – 10 km)
 *   • "Scan Now" button
 *   • Cache invalidation helper
 *
 * This module injects its own DOM and has zero impact on production builds
 * because it only activates on localhost/127.0.0.1.
 */

const DEV_PRESETS = [
  { label: '🏛 Roma',     lat: 41.8902,  lng: 12.4922  }, // Colosseo
  { label: '🏰 Bologna',  lat: 44.4938,  lng: 11.3430  }, // Piazza Maggiore
  { label: '⚜️ Firenze',  lat: 43.7696,  lng: 11.2558  }, // Duomo
  { label: '🌊 Venezia',  lat: 45.4341,  lng: 12.3388  }, // Piazza San Marco
  { label: '🗼 Parigi',   lat: 48.8530,  lng: 2.3499   }, // Île de la Cité
  { label: '🍺 Monaco',   lat: 48.1351,  lng: 11.5820  }, // Marienplatz
  { label: '🏟 Atene',    lat: 37.9715,  lng: 23.7257  }, // Acropoli
];

class DevTestPanel {
  /**
   * @param {{ app: OrbiSApp }} opts
   */
  constructor({ app }) {
    this.app = app;
    this._el = null;
    this._open = false;
    this._currentLat = null;
    this._currentLng = null;
  }

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  /** Initialize and mount the panel. Only activates on localhost. */
  init() {
    if (!this._isDevHost()) return;

    this._el = this._buildDOM();
    document.body.appendChild(this._el);
    this._bindEvents();
    console.log('[DevTestPanel] Developer Test Mode active');
  }

  // ---------------------------------------------------------------------------
  // Private — environment detection
  // ---------------------------------------------------------------------------

  _isDevHost() {
    const h = window.location.hostname;
    return h === 'localhost' || h === '127.0.0.1' || h.startsWith('192.168.');
  }

  // ---------------------------------------------------------------------------
  // Private — DOM construction
  // ---------------------------------------------------------------------------

  _buildDOM() {
    const el = document.createElement('div');
    el.id = 'dev-panel';
    el.innerHTML = `
      <button id="dev-toggle" title="Developer Test Mode" aria-label="Toggle developer panel">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="16" height="16">
          <polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/>
        </svg>
        <span>DEV</span>
      </button>

      <div id="dev-panel-body" hidden>
        <div class="dev-panel-header">
          <span class="dev-panel-title">⚡ Test Mode</span>
          <button class="dev-close-btn" id="dev-close" aria-label="Close">✕</button>
        </div>

        <div class="dev-section">
          <div class="dev-section-label">Posizioni preimpostate</div>
          <div class="dev-presets" id="dev-presets"></div>
        </div>

        <div class="dev-section">
          <div class="dev-section-label">Coordinate manuali</div>
          <div class="dev-coords-row">
            <input type="number" id="dev-lat" placeholder="Lat" step="0.0001" aria-label="Latitude">
            <input type="number" id="dev-lng" placeholder="Lng" step="0.0001" aria-label="Longitude">
          </div>
          <div class="dev-active-pos" id="dev-active-pos">Nessuna posizione mock</div>
        </div>

        <div class="dev-section">
          <div class="dev-section-label">
            Raggio radar
            <span class="dev-radius-val" id="dev-radius-val">1000 m</span>
          </div>
          <input type="range" id="dev-radius" min="50" max="10000" step="50" value="1000" aria-label="Radar radius">
        </div>

        <div class="dev-actions">
          <button class="dev-btn dev-btn--primary" id="dev-scan-btn">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="14" height="14">
              <circle cx="11" cy="11" r="8"/><path d="M21 21l-4.35-4.35"/>
            </svg>
            Scansiona ora
          </button>
          <button class="dev-btn dev-btn--ghost" id="dev-clear-cache">
            🗑 Svuota cache
          </button>
          <button class="dev-btn dev-btn--ghost" id="dev-ai-bench">
            🧪 AI Bench
          </button>
          <button class="dev-btn dev-btn--ghost" id="dev-gate-reset">
            🚪 Reset gate
          </button>
        </div>

        <div class="dev-status" id="dev-status">Pronto</div>
      </div>
    `;

    // Populate preset buttons
    const presetsContainer = el.querySelector('#dev-presets');
    for (const preset of DEV_PRESETS) {
      const btn = document.createElement('button');
      btn.className = 'dev-preset-btn';
      btn.dataset.lat = preset.lat;
      btn.dataset.lng = preset.lng;
      btn.textContent = preset.label;
      presetsContainer.appendChild(btn);
    }

    return el;
  }

  // ---------------------------------------------------------------------------
  // Private — event wiring
  // ---------------------------------------------------------------------------

  _bindEvents() {
    const $ = (id) => this._el.querySelector(`#${id}`);

    // Toggle open/close
    $('dev-toggle').addEventListener('click', () => this._toggle());
    $('dev-close').addEventListener('click', () => this._toggle(false));

    // Preset city buttons
    this._el.querySelectorAll('.dev-preset-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const lat = parseFloat(btn.dataset.lat);
        const lng = parseFloat(btn.dataset.lng);
        this._applyMockPosition(lat, lng);
        // Sync manual inputs
        $('dev-lat').value = lat;
        $('dev-lng').value = lng;
        // Highlight active preset
        this._el.querySelectorAll('.dev-preset-btn').forEach((b) => b.classList.remove('is-active'));
        btn.classList.add('is-active');
      });
    });

    // Radius slider
    const radiusSlider = $('dev-radius');
    radiusSlider.addEventListener('input', () => {
      const m = parseInt(radiusSlider.value, 10);
      $('dev-radius-val').textContent = m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${m} m`;
      this.app.radarManager.setRadius(m / 1000);
    });

    // Manual scan button
    $('dev-scan-btn').addEventListener('click', () => {
      const lat = parseFloat($('dev-lat').value);
      const lng = parseFloat($('dev-lng').value);
      if (!isNaN(lat) && !isNaN(lng)) {
        this._applyMockPosition(lat, lng);
      } else if (this._currentLat !== null) {
        this._applyMockPosition(this._currentLat, this._currentLng);
      } else {
        this._setStatus('⚠️ Inserisci coordinate prima di scansionare', 'warn');
      }
    });

    // AI benchmark screen (measurement harness). 'virtual:bench-panel' is
    // aliased in vite.config.js: the real panel in dev / VITE_AI_BENCH=1
    // builds, a stub in lean production builds.
    $('dev-ai-bench').addEventListener('click', async () => {
      const { default: BenchPanel } = await import('virtual:bench-panel');
      (this._benchPanel ||= new BenchPanel()).open();
    });

    // Device-gate reset (probe re-runs on next reload)
    $('dev-gate-reset').addEventListener('click', async () => {
      await window.__orbis_debug?.deviceGate?.reset();
      this._setStatus('🚪 Gate azzerato — ricarica per rieseguire il collaudo', 'ok');
    });

    // Clear cache button
    $('dev-clear-cache').addEventListener('click', () => {
      // We can't import the cache directly, but we can force a page reload
      // which drops all module-level Maps. Alternatively, expose via a global.
      if (window.__orbis_clearRadarCache) {
        window.__orbis_clearRadarCache();
        this._setStatus('✅ Cache svuotata', 'ok');
      } else {
        this._setStatus('ℹ️ Ricarica la pagina per azzerare la cache', 'info');
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Private — actions
  // ---------------------------------------------------------------------------

  _toggle(forceState) {
    this._open = forceState !== undefined ? forceState : !this._open;
    const body = this._el.querySelector('#dev-panel-body');
    const toggle = this._el.querySelector('#dev-toggle');

    if (this._open) {
      body.removeAttribute('hidden');
      toggle.classList.add('is-open');
    } else {
      body.setAttribute('hidden', '');
      toggle.classList.remove('is-open');
    }
  }

  /**
   * Apply a mock GPS position:
   *   1. Fly map to coordinates
   *   2. Trigger radar scan with the current radius
   *   3. Update status display
   */
  _applyMockPosition(lat, lng) {
    this._currentLat = lat;
    this._currentLng = lng;

    // Update status
    const activePos = this._el.querySelector('#dev-active-pos');
    activePos.textContent = `📍 ${lat.toFixed(4)}, ${lng.toFixed(4)}`;
    this._setStatus('🔄 Scansione in corso...', 'scanning');

    // 1. Fly map to mock position
    if (this.app.mapView?.map) {
      const radius = this.app.radarManager._radiusKm;
      const zoom = radius >= 5 ? 12 : radius >= 2 ? 13 : radius >= 1 ? 14 : 15;
      this.app.mapView.map.flyTo([lat, lng], zoom, { duration: 1 });
    }

    // 2. Update the radar ring
    if (this.app.radarManager) {
      this.app.mapView.showRadarRing(lat, lng, this.app.radarManager._radiusKm * 1000);
    }

    // 3. Force radar scan (bypasses distance gate)
    if (this.app.radarManager?._active) {
      this.app.radarManager.forceScan(lat, lng);
    } else {
      // Radar not yet started (user hasn't clicked Esplora): start it silently
      this.app.radarManager.start(this.app.geo);
      this.app.radarManager._active = true;
      this.app.radarManager.forceScan(lat, lng);
    }

    // Clear "scanning" status after a reasonable wait
    setTimeout(() => {
      if (this._el.querySelector('#dev-status').textContent.includes('Scansione')) {
        this._setStatus('✅ Scansione completata (verifica il pannello radar)', 'ok');
      }
    }, 8000);
  }

  _setStatus(msg, type = 'info') {
    const el = this._el.querySelector('#dev-status');
    if (!el) return;
    el.textContent = msg;
    el.className = `dev-status dev-status--${type}`;
  }
}

export default DevTestPanel;
