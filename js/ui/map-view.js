/**
 * OrbiS — Map View
 * Manages the Leaflet map, user position marker, and POI markers.
 */

import Icons from '../icons.js';
import { CATEGORY_LABELS, CATEGORY_COLORS } from '../poi-manager.js';
import Geolocation from '../geolocation.js';

class MapView {
  constructor() {
    this.map = null;
    this.userMarker = null;
    this.userAccuracyCircle = null;
    this.poiMarkers = new Map();
    this.radiusCircle = null;
    this.activeMarkerId = null;
    this.onPOIClick = null;
    this.poiManager = null; // set via setPoiManager()
    this.popupRequestTokens = new Map();
  }

  /**
   * Provide a reference to POIManager so the popup can fetch async summaries.
   * @param {Object} poiManager
   */
  setPoiManager(poiManager) {
    this.poiManager = poiManager;
  }

  /**
   * Initialize the Leaflet map.
   * @param {string} containerId - Map container element ID
   */
  init(containerId = 'map') {
    // Initialize Leaflet map
    this.map = L.map(containerId, {
      zoomControl: false,
      attributionControl: true,
    }).setView([41.9028, 12.4964], 5); // Default: Italy

    // Add CartoDB dark tile layer (premium look)
    L.tileLayer('https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png', {
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> &copy; <a href="https://carto.com/">CARTO</a>',
      subdomains: 'abcd',
      maxZoom: 20,
    }).addTo(this.map);

    // Add zoom control (top right)
    L.control.zoom({ position: 'topright' }).addTo(this.map);

    // Handle map clicks (deselect POI)
    this.map.on('click', () => {
      this.deselectAll();
    });

    // -------------------------------------------------------------------
    // Leaflet layout hardening for Android WebView
    //
    // Problem: Leaflet reads the container size at init time. On Android,
    // the Chrome address bar is still visible, then auto-hides — changing
    // the visual viewport height AFTER Leaflet has already measured it.
    // Result: map tiles are offset, or the container appears 0px tall.
    //
    // Fix 1: Double-RAF ensures we call invalidateSize after BOTH the
    //   browser layout pass AND the Capacitor webview render pass complete.
    //
    // Fix 2: visualViewport 'resize' listener (debounced) fires whenever
    //   the address bar retracts/expands or the soft keyboard appears.
    //   This is the correct event for "visual viewport changes" on mobile —
    //   window 'resize' only fires on orientation changes.
    // -------------------------------------------------------------------

    // Double-RAF: layout → paint → Capacitor webview composite
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (this.map) this.map.invalidateSize({ animate: false });
      });
    });

    // visualViewport resize: debounced, fires on address bar show/hide and keyboard
    if (window.visualViewport) {
      // Remove any previous listener first to prevent duplicates on re-init
      if (this._vpResizeHandler) {
        window.visualViewport.removeEventListener('resize', this._vpResizeHandler);
      }
      let _vpResizeTimer = null;
      this._vpResizeHandler = () => {
        clearTimeout(_vpResizeTimer);
        _vpResizeTimer = setTimeout(() => {
          if (this.map) this.map.invalidateSize({ animate: false });
        }, 150);
      };
      window.visualViewport.addEventListener('resize', this._vpResizeHandler);
    }
  }

  /**
   * Set the user's position on the map.
   * @param {number} lat
   * @param {number} lon
   * @param {number} accuracy - Accuracy in meters
   * @param {boolean} flyTo - Whether to animate the map to the position
   */
  setUserPosition(lat, lon, accuracy = 50, flyTo = true) {
    const latlng = L.latLng(lat, lon);

    // Create or update user marker
    if (!this.userMarker) {
      const userIcon = L.divIcon({
        className: 'user-marker',
        html: `
          <div class="user-marker-pulse"></div>
          <div class="user-marker-dot"></div>
        `,
        iconSize: [40, 40],
        iconAnchor: [20, 20],
      });

      this.userMarker = L.marker(latlng, {
        icon: userIcon,
        zIndexOffset: 1000,
        interactive: false,
      }).addTo(this.map);

      // Accuracy circle
      this.userAccuracyCircle = L.circle(latlng, {
        radius: accuracy,
        color: '#4285f4',
        fillColor: '#4285f4',
        fillOpacity: 0.1,
        weight: 1,
        opacity: 0.3,
      }).addTo(this.map);
    } else {
      this.userMarker.setLatLng(latlng);
      this.userAccuracyCircle.setLatLng(latlng);
      this.userAccuracyCircle.setRadius(accuracy);
    }

    // Fly to position
    if (flyTo) {
      this.map.flyTo(latlng, 16, {
        duration: 1.5,
        easeLinearity: 0.25,
      });
    }
  }

  /**
   * Show the search radius circle.
   * @param {number} lat
   * @param {number} lon
   * @param {number} radius - Radius in meters
   */
  showRadiusCircle(lat, lon, radius) {
    if (this.radiusCircle) {
      this.map.removeLayer(this.radiusCircle);
    }

    this.radiusCircle = L.circle([lat, lon], {
      radius: radius,
      color: '#f5a623',
      fillColor: '#f5a623',
      fillOpacity: 0.04,
      weight: 1,
      opacity: 0.2,
      dashArray: '6, 8',
    }).addTo(this.map);
  }

  /**
   * Display POI markers on the map.
   * @param {Array} pois - Array of POI objects
   * @param {Function} onClick - Callback when a POI marker is clicked
   */
  setPOIMarkers(pois, onClick) {
    this.onPOIClick = onClick;

    // Remove existing markers
    this.clearPOIMarkers();

    for (const poi of pois) {
      if (!poi.lat || !poi.lon) continue;

      const color = CATEGORY_COLORS[poi.category] || CATEGORY_COLORS.default;
      const icon = Icons[poi.category] || Icons.default;

      const markerIcon = L.divIcon({
        className: '',
        html: `<div class="poi-marker" data-id="${poi.id}" style="border-color: ${color}; color: ${color}">${icon}</div>`,
        iconSize: [36, 36],
        iconAnchor: [18, 18],
        popupAnchor: [0, -22],
      });

      const marker = L.marker([poi.lat, poi.lon], {
        icon: markerIcon,
      }).addTo(this.map);

      // Build the initial popup HTML with dynamic AI state placeholders.
      const distance = Geolocation.formatDistance(poi.distance);
      const categoryLabel = CATEGORY_LABELS[poi.category] || CATEGORY_LABELS.default;
      const snippetId = `popup-snippet-${poi.id}`;
      const sourcesId = `popup-sources-${poi.id}`;

      const popupHTML = this._buildPopupHTML({
        poi, color, icon, categoryLabel, distance, snippetId, sourcesId,
      });

      const popup = L.popup({
        className: 'poi-popup',
        closeButton: false,
        offset: L.point(0, -5),
        maxWidth: 290,
        autoPan: true,
      }).setContent(popupHTML);

      marker.bindPopup(popup);

      marker.on('click', () => {
        this._setActiveMarker(poi.id);
        this._loadPopupSummary(poi, snippetId, sourcesId, color);
      });

      // Store poi & ids on marker for programmatic open (e.g. from list)
      marker._orbisPoi = poi;
      marker._orbisSnippetId = snippetId;
      marker._orbisSourcesId = sourcesId;
      marker._orbisColor = color;

      this.poiMarkers.set(poi.id, marker);
    }
  }

  /**
   * Build the full popup HTML with placeholders for the async AI summary.
   * @private
   */
  _buildPopupHTML({ poi, color, icon, categoryLabel, distance, snippetId, sourcesId }) {
    const escName = this._escapeHtml(poi.name);

    return `
      <div class="poi-popup-inner">
        <div class="poi-popup-header" style="--chip-color: ${color}">
          <span class="poi-popup-cat-icon" style="color:${color}">${icon}</span>
          <div>
            <div class="poi-popup-title">${escName}</div>
            <div class="poi-popup-category" style="color:${color}">${categoryLabel}</div>
          </div>
          <span class="poi-popup-dist">${distance}</span>
        </div>

        <div class="poi-popup-body">
          <div id="${snippetId}">${this._buildGeneratingState()}</div>
          <div class="poi-popup-sources" id="${sourcesId}"></div>
        </div>

        <div class="poi-popup-footer">
          <button class="poi-popup-cta" onclick="window.__orbis_openDetail('${poi.id}')">
            Leggi tutto
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" width="14" height="14"><polyline points="9 18 15 12 9 6"/></svg>
          </button>
        </div>
      </div>`;
  }

  /**
   * Fetch popup summary asynchronously and update the open popup's DOM in place.
   * @private
   */
  async _loadPopupSummary(poi, snippetId, sourcesId, color) {
    if (!this.poiManager) return;

    const requestToken = `${poi.id}-${Date.now()}`;
    this.popupRequestTokens.set(poi.id, requestToken);

    if (this.poiManager.isAIModelReady?.()) {
      this._renderGeneratingState(snippetId);
    } else {
      // Pass null so _renderDownloadState shows the pulsing indeterminate bar,
      // not a frozen invisible 0%-wide bar.
      this._renderDownloadState(snippetId, null, 'Preparazione modello AI...');
    }

    try {
      const { snippet, sources } = await this.poiManager.getAIPopupSummary(poi, {
        onProgress: (progress) => {
          if (this.popupRequestTokens.get(poi.id) !== requestToken) return;
          // Pass progress.progress raw (may be null when model is queued).
          // _renderDownloadState handles null → indeterminate pulsing bar.
          const rawPct = Number.isFinite(progress.progress) ? progress.progress : null;
          const file = progress.file ? ` ${progress.file}` : '';
          const label = rawPct !== null ? `Download modello AI...${file}` : 'Preparazione modello AI...';
          this._renderDownloadState(snippetId, rawPct, label);
        },
      });

      if (this.popupRequestTokens.get(poi.id) !== requestToken) return;

      const snippetEl = document.getElementById(snippetId);
      if (snippetEl) {
        snippetEl.innerHTML = `<p class="poi-popup-snippet">${this._escapeHtml(snippet)}</p>`;
      }

      const sourcesEl = document.getElementById(sourcesId);
      if (sourcesEl && sources.length > 0) {
        sourcesEl.innerHTML = this._buildSourcesHTML(sources);
      }
    } catch (e) {
      console.warn('Failed to load popup summary for', poi.name, e);
      this._renderPopupError(snippetId);
    }
  }

  _buildGeneratingState() {
    return `
      <div class="poi-popup-status">Generazione riassunto...</div>
      <div class="poi-popup-skeleton" aria-hidden="true">
        <div class="poi-popup-skeleton-line" style="width:95%"></div>
        <div class="poi-popup-skeleton-line" style="width:85%"></div>
        <div class="poi-popup-skeleton-line" style="width:70%"></div>
      </div>`;
  }

  _renderGeneratingState(snippetId) {
    const snippetEl = document.getElementById(snippetId);
    if (snippetEl) snippetEl.innerHTML = this._buildGeneratingState();
  }

  _renderDownloadState(snippetId, progress = null, label = 'Download modello AI...') {
    const snippetEl = document.getElementById(snippetId);
    if (!snippetEl) return;

    // When progress is null the model is still queued / initialising.
    // Show a sweeping indeterminate bar (CSS class) instead of a 0%-wide invisible bar.
    const isIndeterminate = progress === null || !Number.isFinite(progress);
    const displayPct = isIndeterminate ? 0 : Math.max(0, Math.min(100, Math.round(progress)));
    const barClass = isIndeterminate ? 'poi-popup-progress-bar poi-popup-progress-bar--indeterminate' : 'poi-popup-progress-bar';
    const barStyle = isIndeterminate ? '' : `width:${displayPct}%`;
    const pctLabel = isIndeterminate ? '…' : `${displayPct}%`;

    snippetEl.innerHTML = `
      <div class="poi-popup-progress" role="status" aria-live="polite">
        <div class="poi-popup-progress-label">
          <span>${this._escapeHtml(label)}</span>
          <strong>${pctLabel}</strong>
        </div>
        <div class="poi-popup-progress-track">
          <div class="${barClass}" style="${barStyle}"></div>
        </div>
      </div>`;
  }

  _renderPopupError(snippetId) {
    const snippetEl = document.getElementById(snippetId);
    if (snippetEl) {
      snippetEl.innerHTML = '<p class="poi-popup-snippet">Riassunto AI non disponibile al momento.</p>';
    }
  }

  _buildSourcesHTML(sources) {
    return sources.map((source) => `
      <a href="${source.url}" target="_blank" rel="noopener noreferrer"
         class="poi-popup-source-chip poi-popup-source-${source.type}"
         title="${source.label}">
        ${this._sourceIcon(source.type)}
        <span>${source.label}</span>
      </a>`).join('');
  }

  /**
   * Return an SVG icon string for a given source type.
   * @private
   */
  _sourceIcon(type) {
    if (type === 'wikipedia') {
      return `<svg viewBox="0 0 24 24" fill="currentColor" width="12" height="12"><path d="M12 2C6.477 2 2 6.477 2 12s4.477 10 10 10 10-4.477 10-10S17.523 2 12 2zm0 18c-4.411 0-8-3.589-8-8s3.589-8 8-8 8 3.589 8 8-3.589 8-8 8zm-1-5h2v2h-2zm0-8h2v6h-2z"/></svg>`;
    }
    if (type === 'wikidata') {
      return `<svg viewBox="0 0 24 24" fill="currentColor" width="12" height="12"><path d="M11 2h2v20h-2zM5 6h2v16H5zM17 6h2v16h-2zM1 10h2v12H1zM21 10h2v12h-2z"/></svg>`;
    }
    // osm
    return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="12" height="12"><circle cx="12" cy="12" r="10"/><path d="M2 12h20M12 2a15.3 15.3 0 010 20M12 2a15.3 15.3 0 000 20"/></svg>`;
  }

  /**
   * Escape HTML special characters to prevent XSS.
   * @private
   */
  _escapeHtml(str) {
    if (!str) return '';
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /**
   * Clear all POI markers from the map.
   */
  clearPOIMarkers() {
    for (const [, marker] of this.poiMarkers) {
      this.map.removeLayer(marker);
    }
    this.poiMarkers.clear();
  }

  /**
   * Center the map on a specific POI.
   * @param {string} poiId
   * @param {Object} poi
   */
  focusPOI(poiId, poi) {
    const marker = this.poiMarkers.get(poiId);
    if (marker) {
      this.map.flyTo(marker.getLatLng(), 18, {
        duration: 0.8,
      });
      marker.openPopup();
      this._setActiveMarker(poiId);
      // Also trigger async snippet load (same as marker click)
      if (marker._orbisPoi) {
        this._loadPopupSummary(
          marker._orbisPoi,
          marker._orbisSnippetId,
          marker._orbisSourcesId,
          marker._orbisColor
        );
      }
    } else if (poi) {
      this.map.flyTo([poi.lat, poi.lon], 18, {
        duration: 0.8,
      });
    }
  }

  /**
   * Deselect all markers.
   */
  deselectAll() {
    if (this.activeMarkerId) {
      const el = document.querySelector(`.poi-marker[data-id="${this.activeMarkerId}"]`);
      if (el) el.classList.remove('active');
      this.activeMarkerId = null;
    }
    this.map.closePopup();
  }

  /**
   * Re-center the map on the user's position.
   */
  recenterOnUser() {
    if (this.userMarker) {
      this.map.flyTo(this.userMarker.getLatLng(), 16, {
        duration: 1,
      });
    }
  }

  /**
   * Invalidate map size (call when container changes).
   */
  invalidateSize() {
    if (this.map) {
      this.map.invalidateSize();
    }
  }

  // =========================================================================
  // Area Scan Mode — "Fantasmi del Passato"
  // =========================================================================

  /**
   * Enter scan mode: the next map click fires onMapClick(lat, lon).
   * Cursor becomes a crosshair until the click is consumed.
   *
   * @param {(lat: number, lon: number) => void} onMapClick
   */
  enableScanMode(onMapClick) {
    // Disable any previous handler cleanly.
    this.disableScanMode();

    this._scanActive = true;
    this.map.getContainer().style.cursor = 'crosshair';

    this._scanClickHandler = (e) => {
      this.disableScanMode();
      onMapClick(e.latlng.lat, e.latlng.lng);
    };

    // use once() so a single click cancels the mode automatically.
    this.map.once('click', this._scanClickHandler);
  }

  /**
   * Exit scan mode without consuming a click.
   */
  disableScanMode() {
    if (this._scanClickHandler) {
      this.map.off('click', this._scanClickHandler);
      this._scanClickHandler = null;
    }
    this._scanActive = false;
    if (this.map) this.map.getContainer().style.cursor = '';
  }

  isScanModeActive() { return !!this._scanActive; }

  /**
   * Draw a pulsing amber circle + origin dot on the map to show the scan area.
   *
   * @param {number} lat
   * @param {number} lon
   * @param {number} radiusKm
   */
  showHistoryScanCircle(lat, lon, radiusKm) {
    this.clearHistoryScanCircle();

    // Dashed perimeter ring.
    this._scanCircle = L.circle([lat, lon], {
      radius: radiusKm * 1000,
      color: '#f5a623',
      fillColor: '#f5a623',
      fillOpacity: 0.05,
      weight: 2,
      opacity: 0.65,
      dashArray: '10 7',
      className: 'history-scan-circle',
    }).addTo(this.map);

    // Pulsing origin marker.
    this._scanOrigin = L.marker([lat, lon], {
      icon: L.divIcon({
        className: '',
        html: '<div class="history-scan-origin"><div class="history-scan-pulse"></div><div class="history-scan-dot"></div></div>',
        iconSize: [24, 24],
        iconAnchor: [12, 12],
      }),
      interactive: false,
      zIndexOffset: 1000,
    }).addTo(this.map);

    // Animate map to show the full circle.
    this.map.flyToBounds(this._scanCircle.getBounds(), { duration: 0.9, padding: [40, 40] });
  }

  /** Remove the scan circle and origin marker. */
  clearHistoryScanCircle() {
    if (this._scanCircle) { this.map.removeLayer(this._scanCircle); this._scanCircle = null; }
    if (this._scanOrigin) { this.map.removeLayer(this._scanOrigin); this._scanOrigin = null; }
  }

  // =========================================================================
  // Passive Radar Ring — live GPS scanning indicator
  // =========================================================================

  /**
   * Draw (or move) the live radar ring around the user's current GPS position.
   * The ring is visually distinct from the search-radius circle:
   *   - Teal/cyan color vs amber
   *   - Animated pulsing via CSS class 'radar-ring'
   *   - No fill, just a glowing perimeter
   *
   * @param {number} lat
   * @param {number} lng
   * @param {number} radiusM - Radius in metres
   */
  showRadarRing(lat, lng, radiusM) {
    if (this._radarRing) {
      // Simply reposition — avoids recreating the DOM element and losing CSS animation phase
      this._radarRing.setLatLng([lat, lng]);
      this._radarRing.setRadius(radiusM);
      return;
    }

    this._radarRing = L.circle([lat, lng], {
      radius: radiusM,
      color: '#00e5cc',
      fillColor: '#00e5cc',
      fillOpacity: 0.03,
      weight: 1.5,
      opacity: 0.5,
      className: 'radar-ring',
    }).addTo(this.map);
  }

  /** Remove the radar ring from the map. */
  clearRadarRing() {
    if (this._radarRing) {
      this.map.removeLayer(this._radarRing);
      this._radarRing = null;
    }
  }

  // --- Private ---

  _setActiveMarker(poiId) {
    // Deactivate previous
    if (this.activeMarkerId) {
      const prevEl = document.querySelector(`.poi-marker[data-id="${this.activeMarkerId}"]`);
      if (prevEl) prevEl.classList.remove('active');
    }

    // Activate new
    this.activeMarkerId = poiId;
    const el = document.querySelector(`.poi-marker[data-id="${poiId}"]`);
    if (el) el.classList.add('active');
  }
}

export default MapView;
