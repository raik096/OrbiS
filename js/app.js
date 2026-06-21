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

class OrbiSApp {
  constructor() {
    this.geo = new Geolocation();
    this.poiManager = new POIManager();
    this.mapView = new MapView();
    this.splash = new SplashScreen();
    this.detailPanel = new DetailPanel();
    this.poiList = new POIList();

    this.currentPosition = null;
    this.searchRadius = 100; // Default radius in meters (user requested 50-150m)
    this.isLoading = false;
  }

  /**
   * Boot the application.
   */
  async init() {
    // Initialize map (hidden behind splash)
    this.mapView.init('map');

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
      const pos = await this.geo.getCurrentPosition();
      this.currentPosition = pos;

      // Hide splash
      this.splash.hide();

      // Show user on map
      this.mapView.setUserPosition(pos.lat, pos.lon, pos.accuracy);
      this.mapView.showRadiusCircle(pos.lat, pos.lon, this.searchRadius);

      // Update radius display
      this._updateRadiusDisplay();

      // Load POIs
      await this._loadPOIs(pos.lat, pos.lon);

      // Start watching position
      this.geo.watchPosition(
        (newPos) => {
          this.currentPosition = newPos;
          this.mapView.setUserPosition(newPos.lat, newPos.lon, newPos.accuracy, false);
        },
        (error) => {
          console.warn('Watch position error:', error.message);
        }
      );
    } catch (error) {
      this.splash.showError(error.message);
    }
  }

  /**
   * Load POIs for the current position.
   */
  async _loadPOIs(lat, lon) {
    if (this.isLoading) return;
    this.isLoading = true;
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

    // Reload button
    const reloadBtn = document.getElementById('btn-reload');
    if (reloadBtn) {
      reloadBtn.innerHTML = Icons.radar;
      reloadBtn.addEventListener('click', async () => {
        if (this.currentPosition) {
          // Clear existing
          this.mapView.clearPOIMarkers();
          this.mapView.showRadiusCircle(
            this.currentPosition.lat,
            this.currentPosition.lon,
            this.searchRadius
          );
          await this._loadPOIs(this.currentPosition.lat, this.currentPosition.lon);
        }
      });
    }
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
        this.mapView.clearPOIMarkers();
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
  app.init();
});
