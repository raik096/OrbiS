/**
 * OrbiS — Main Application
 * Orchestrates all modules: geolocation, POI loading, map, and UI panels.
 */

import Geolocation from './geolocation.js';
import POIManager from './poi-manager.js';
import MapView from './ui/map-view.js';
import SplashScreen from './ui/splash-screen.js';
import DetailPanel from './ui/detail-panel.js';
import POIList from './ui/poi-list.js';
import Icons from './icons.js';
import RadarManager from './radar-manager.js';
import RadarPanel from './ui/radar-panel.js';
import DevTestPanel from './dev/dev-test-panel.js';
import { clearRadarCache } from './api/wikidata-radar.js';
import profileManager from './profile-manager.js';
import achievementManager from './achievement-manager.js';
import deviceGate from './gate/device-gate.js';
import narrationEngine from './narration-engine.js';
import SettingsPanel from './ui/settings-panel.js';
import notificationManager from './notification-manager.js';
import TrophyToast from './ui/trophy-toast.js';
import TrophyRoom from './ui/trophy-room.js';
import DirectionRadar from './ui/direction-radar.js';

class OrbiSApp {
  constructor() {
    this.geo = new Geolocation();
    this.poiManager = new POIManager();
    this.mapView = new MapView();
    this.splash = new SplashScreen();
    this.detailPanel = new DetailPanel();
    this.poiList = new POIList();

    // Radar layer — additive, independent of POI system
    this.radarPanel = new RadarPanel();
    this.radarManager = new RadarManager({
      mapView: this.mapView,
      radarPanel: this.radarPanel,
    });

    // Developer Test Mode panel (auto-hides in production / non-localhost)
    this.devPanel = new DevTestPanel({ app: this });

    // Gamification UI — banner shown when achievement-manager fires an unlock
    this.trophyToast = new TrophyToast();

    this.currentPosition = null;
    this.searchRadius = 300; // Default radius in meters
    this.isLoading = false;
    this._radarActive = false;

    // Give MapView access to POIManager for async popup summaries
    this.mapView.setPoiManager(this.poiManager);
  }

  /**
   * Boot the application.
   */
  async init() {
    // Local-first identity + trophy state. Awaited so the anonymous profile
    // exists before the first radar scan can record discoveries.
    await profileManager.init();
    await achievementManager.init();

    // Device capability gate — first launch runs the empirical probe screen;
    // later launches resolve instantly from the persisted verdict. FAIL is
    // never a dead end: degraded "Modalità Archivio" IS the current pack-based
    // narration flow, so every code path below works for every verdict.
    await deviceGate.ensureVerdict();

    // On-device narration engine (inert no-op for Archivio devices).
    narrationEngine.init();

    // PASS / accepted-WARN: welcome sequence over the REAL model download.
    // Skippable; on failure the app opens in Archivio (session-only degrade).
    if (narrationEngine.allowedByGate()) {
      const { default: WelcomeScreen } = await import('./ui/welcome-screen.js');
      const outcome = await new WelcomeScreen({ engine: narrationEngine }).run();
      console.log(`[App] Welcome outcome: ${outcome}`);
    }

    // User settings (⚙): predictive narration + low-power toggles.
    new SettingsPanel().init();

    // Trophy Room (🏆): collection album fed by achievement-manager.
    new TrophyRoom().init();

    // Directional radar — always points to the nearest historical event.
    this.directionRadar = new DirectionRadar({ geo: this.geo, mapView: this.mapView });
    this.directionRadar.init();

    // Trophy unlock notifications
    this.trophyToast.init();
    achievementManager.onUnlock((trophy) => this.trophyToast.show(trophy));

    // OS notification channel + permission (no-op on web). Not awaited:
    // the permission dialog must never block map boot.
    notificationManager.init();

    // Tap on a discovery notification → open the radar panel for that spot.
    // The Wikidata layer answers from cache, so this is instant offline.
    notificationManager.onTap(({ lat, lng }) => {
      if (Number.isFinite(lat) && Number.isFinite(lng)) {
        this.mapView.map?.flyTo([lat, lng], 15, { duration: 1 });
        this.radarManager.resumePendingReveal({ lat, lng });
      }
    });

    // Returning to foreground → narrate any discovery parked while locked.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        this.radarManager.resumePendingReveal();
      }
    });

    // Initialize map (hidden behind splash)
    this.mapView.init('map');

    // Initialize radar panel DOM
    this.radarPanel.init();

    // Initialize splash screen
    this.splash.init(() => this._onExplore());

    // Initialize detail panel
    this.detailPanel.init(() => {
      // On close: go back to map view
      this.mapView.invalidateSize();
    });

    // Initialize POI list
    const sheetContent = document.querySelector('.sheet-content');
    this.poiList.init(sheetContent, (poi) => this._onPOISelected(poi));

    // Setup global callback for popup "Scopri di più" buttons
    window.__orbis_openDetail = (poiId) => {
      const poi = this.poiManager.pois.find((p) => p.id === poiId);
      if (poi) this._onPOISelected(poi);
    };

    // Expose radar cache clear for dev panel (localhost only)
    window.__orbis_clearRadarCache = clearRadarCache;

    // Debug handles for the dev panel / manual console testing
    window.__orbis_debug = { profileManager, achievementManager, deviceGate };

    // Initialize Developer Test Mode panel (no-op on non-localhost)
    this.devPanel.init();

    // Setup UI controls
    this._setupControls();

    // Setup bottom sheet drag
    this._setupBottomSheet();

    // Setup radius slider
    this._setupRadiusSlider();

    // Register service worker
    this._registerServiceWorker();
  }

  // ==========================================
  // Event Handlers
  // ==========================================

  /**
   * Called when user clicks "Esplora" on the splash screen.
   */
  async _onExplore() {
    try {
      // Get user position
      const pos = await this._getInitialPosition();
      await this._enterMapWithPosition(pos);

      // Start watching position (feeds both POI system and Radar)
      this.geo.watchPosition(
        (newPos) => {
          this.currentPosition = newPos;
          this.mapView.setUserPosition(newPos.lat, newPos.lon, newPos.accuracy, false);
        },
        (error) => {
          console.warn('Watch position error:', error.message);
        }
      );

      // Start passive historical radar
      this._startRadar();

    } catch (error) {
      if (this._canUseLocalBrowserFallback()) {
        const fallbackPos = this._getLocalBrowserFallbackPosition();
        console.warn('Using local browser fallback position:', error.message);
        await this._enterMapWithPosition(fallbackPos);
        // Start radar even in fallback mode
        this._startRadar();
        return;
      }

      this.splash.showError(error.message);
    }
  }

  async _enterMapWithPosition(pos) {
    this.currentPosition = pos;

    this.splash.hide();
    this.mapView.setUserPosition(pos.lat, pos.lon, pos.accuracy);
    this.mapView.showRadiusCircle(pos.lat, pos.lon, this.searchRadius);
    this._updateRadiusDisplay();

    await this._loadPOIs(pos.lat, pos.lon);
  }

  _getInitialPosition() {
    const positionPromise = this.geo.getCurrentPosition();
    if (!this._canUseLocalBrowserFallback()) {
      return positionPromise;
    }

    return Promise.race([
      positionPromise,
      new Promise((_, reject) => {
        setTimeout(() => {
          reject(new Error('Local browser geolocation fallback'));
        }, 2500);
      }),
    ]);
  }

  _canUseLocalBrowserFallback() {
    const host = window.location.hostname;
    return host === 'localhost' || host === '127.0.0.1' || host === '::1';
  }

  _getLocalBrowserFallbackPosition() {
    return {
      lat: 41.9028,
      lon: 12.4964,
      accuracy: 150,
      timestamp: Date.now(),
    };
  }

  /**
   * Load POIs for the current position.
   */
  async _loadPOIs(lat, lon) {
    if (this.isLoading) return;
    this.isLoading = true;
    // Clear markers only after confirming we will actually perform a load,
    // so a guard-triggered no-op never leaves the map blank.
    this.mapView.clearPOIMarkers();
    this._showLoading(true);

    try {
      const pois = await this.poiManager.loadPOIs(lat, lon, this.searchRadius);

      // Update map markers
      this.mapView.setPOIMarkers(pois, (poi) => this._onPOISelected(poi));

      // Update list
      this.poiList.update(pois);

      // Expand bottom sheet to peek
      const sheet = document.getElementById('bottom-sheet');
      sheet.classList.remove('collapsed');
      sheet.classList.add('peek');
    } catch (error) {
      console.error('Failed to load POIs:', error);
    } finally {
      this.isLoading = false;
      this._showLoading(false);
    }
  }

  /**
   * Called when a POI is selected (from map or list).
   */
  async _onPOISelected(poi) {
    // Focus on map
    this.mapView.focusPOI(poi.id, poi);

    // Open detail panel with skeleton
    this.detailPanel.open(poi);

    // Load full details
    const enrichedPOI = await this.poiManager.getPOIDetails(poi.id);
    if (enrichedPOI && this.detailPanel.isOpen()) {
      this.detailPanel.update(enrichedPOI);
    }
  }

  // ==========================================
  // UI Setup
  // ==========================================

  _setupControls() {
    // Locate button
    const locateBtn = document.getElementById('btn-locate');
    if (locateBtn) {
      locateBtn.innerHTML = Icons.locate;
      locateBtn.addEventListener('click', () => {
        if (this.currentPosition) {
          this.mapView.recenterOnUser();
        }
      });
    }

    // List toggle button
    const listBtn = document.getElementById('btn-list');
    if (listBtn) {
      listBtn.innerHTML = Icons.list;
      listBtn.addEventListener('click', () => {
        const sheet = document.getElementById('bottom-sheet');
        if (sheet.classList.contains('expanded')) {
          sheet.classList.remove('expanded');
          sheet.classList.add('peek');
        } else {
          sheet.classList.remove('peek', 'collapsed');
          sheet.classList.add('expanded');
        }
      });
    }

    // Reload button (POI refresh)
    const reloadBtn = document.getElementById('btn-reload');
    if (reloadBtn) {
      reloadBtn.innerHTML = Icons.radar;
      reloadBtn.addEventListener('click', async () => {
        if (this.currentPosition) {
          this.mapView.showRadiusCircle(
            this.currentPosition.lat,
            this.currentPosition.lon,
            this.searchRadius
          );
          // clearPOIMarkers is called inside _loadPOIs after the isLoading guard.
          await this._loadPOIs(this.currentPosition.lat, this.currentPosition.lon);
        }
      });
    }

    // Radar toggle button
    const radarToggleBtn = document.getElementById('btn-radar-toggle');
    if (radarToggleBtn) {
      this._updateRadarToggleBtn(radarToggleBtn);
      radarToggleBtn.addEventListener('click', () => {
        if (this._radarActive) {
          this.radarManager.stop();
          this._radarActive = false;
        } else {
          this._startRadar();
        }
        this._updateRadarToggleBtn(radarToggleBtn);
      });
    }

    // Radar manual rescan button
    const radarRescanBtn = document.getElementById('btn-radar-rescan');
    if (radarRescanBtn) {
      radarRescanBtn.addEventListener('click', () => {
        if (this.currentPosition && this._radarActive) {
          this.radarManager.forceScan(this.currentPosition.lat, this.currentPosition.lon);
        }
      });
    }
  }

  /**
   * Start / resume the radar and update internal state.
   * @private
   */
  _startRadar() {
    this.radarManager.start(this.geo);
    this._radarActive = true;

    // Trigger an immediate scan at current position if we already have a fix
    if (this.currentPosition) {
      this.radarManager.forceScan(this.currentPosition.lat, this.currentPosition.lon);
    }

    const btn = document.getElementById('btn-radar-toggle');
    if (btn) this._updateRadarToggleBtn(btn);
  }

  /**
   * Update radar toggle button appearance.
   * @param {HTMLButtonElement} btn
   */
  _updateRadarToggleBtn(btn) {
    btn.title = this._radarActive ? 'Pausa radar storico' : 'Avvia radar storico';
    btn.setAttribute('aria-label', btn.title);
    btn.classList.toggle('radar-btn-active', this._radarActive);
    btn.innerHTML = `
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="20" height="20">
        <circle cx="12" cy="12" r="2"/>
        <path d="M16.24 7.76a6 6 0 0 1 0 8.49M7.76 7.76a6 6 0 0 0 0 8.49"/>
        <path d="M20.07 4.93a10 10 0 0 1 0 14.14M3.93 4.93a10 10 0 0 0 0 14.14"/>
      </svg>
    `;
  }

  _setupBottomSheet() {
    const sheet = document.getElementById('bottom-sheet');
    const handle = sheet?.querySelector('.sheet-handle');

    if (!sheet || !handle) return;

    let startY = 0;
    let startTranslate = 0;
    let isDragging = false;

    handle.addEventListener('touchstart', (e) => {
      isDragging = true;
      startY = e.touches[0].clientY;
      sheet.style.transition = 'none';

      const transform = window.getComputedStyle(sheet).transform;
      if (transform && transform !== 'none') {
        const matrix = new DOMMatrix(transform);
        startTranslate = matrix.m42;
      }
    }, { passive: true });

    handle.addEventListener('touchmove', (e) => {
      if (!isDragging) return;
      const deltaY = e.touches[0].clientY - startY;
      const newTranslate = Math.max(0, startTranslate + deltaY);
      sheet.style.transform = `translateY(${newTranslate}px)`;
    }, { passive: true });

    handle.addEventListener('touchend', (e) => {
      if (!isDragging) return;
      isDragging = false;
      sheet.style.transition = '';
      sheet.style.transform = '';

      const endY = e.changedTouches[0].clientY;
      const deltaY = endY - startY;

      if (deltaY < -50) {
        // Swipe up → expand
        sheet.classList.remove('peek', 'collapsed');
        sheet.classList.add('expanded');
      } else if (deltaY > 50) {
        // Swipe down → collapse or peek
        if (sheet.classList.contains('expanded')) {
          sheet.classList.remove('expanded');
          sheet.classList.add('peek');
        } else {
          sheet.classList.remove('peek');
          sheet.classList.add('collapsed');
        }
      }
    });

    // Click on handle to toggle
    handle.addEventListener('click', () => {
      if (sheet.classList.contains('expanded')) {
        sheet.classList.remove('expanded');
        sheet.classList.add('peek');
      } else {
        sheet.classList.remove('peek', 'collapsed');
        sheet.classList.add('expanded');
      }
    });
  }

  _setupRadiusSlider() {
    const slider = document.getElementById('radius-slider');
    const valueDisplay = document.getElementById('radius-value');

    if (!slider || !valueDisplay) return;

    slider.value = this.searchRadius;
    valueDisplay.textContent = `${this.searchRadius}m`;

    slider.addEventListener('input', () => {
      this.searchRadius = parseInt(slider.value);
      valueDisplay.textContent = `${this.searchRadius}m`;
    });

    slider.addEventListener('change', async () => {
      this.searchRadius = parseInt(slider.value);
      valueDisplay.textContent = `${this.searchRadius}m`;

      if (this.currentPosition) {
        this.mapView.showRadiusCircle(
          this.currentPosition.lat,
          this.currentPosition.lon,
          this.searchRadius
        );
        // clearPOIMarkers is now called inside _loadPOIs after the isLoading guard,
        // so clearing here would blank the map if a load is already in flight.
        await this._loadPOIs(this.currentPosition.lat, this.currentPosition.lon);
      }
    });
  }

  _updateRadiusDisplay() {
    const valueDisplay = document.getElementById('radius-value');
    if (valueDisplay) {
      valueDisplay.textContent = `${this.searchRadius}m`;
    }
  }

  _showLoading(visible) {
    const indicator = document.querySelector('.loading-indicator');
    if (indicator) {
      if (visible) {
        indicator.classList.add('visible');
      } else {
        indicator.classList.remove('visible');
      }
    }
  }

  _registerServiceWorker() {
    // NEVER register the cache-first service worker against the Vite dev
    // server: it would cache transformed modules and optimized deps, so code
    // changes (and bug fixes) keep being served stale. Statically replaced
    // at build time, so production still registers it.
    if (import.meta.env.DEV) {
      // Clean up any SW a previous dev session may have registered.
      navigator.serviceWorker?.getRegistrations?.().then((regs) => {
        regs.forEach((r) => r.unregister());
      });
      return;
    }

    if ('serviceWorker' in navigator) {
      window.addEventListener('load', () => {
        navigator.serviceWorker
          .register('/sw.js')
          .then((reg) => {
            console.log('Service Worker registered:', reg.scope);
          })
          .catch((err) => {
            console.log('Service Worker registration failed:', err);
          });
      });
    }
  }
}

// ==========================================
// Bootstrap
// ==========================================
document.addEventListener('DOMContentLoaded', () => {
  const app = new OrbiSApp();
  app.init().catch((err) => {
    console.error('[OrbiS] Fatal boot error:', err);
    // Best-effort: surface something to the user rather than a silent blank screen.
    const splashError = document.querySelector('.splash-error');
    if (splashError) splashError.textContent = 'Errore di avvio. Riavvia l\'app.';
  });
});
