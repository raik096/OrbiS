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

    // Add CartoDB Voyager tile layer (premium look)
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

      // Popup
      const distance = Geolocation.formatDistance(poi.distance);
      const categoryLabel = CATEGORY_LABELS[poi.category] || CATEGORY_LABELS.default;

      marker.bindPopup(
        `<div class="poi-popup-title">${poi.name}</div>
         <div class="poi-popup-category" style="color: ${color}">${categoryLabel}</div>
         <div class="poi-popup-distance">${distance}</div>
         <button class="poi-popup-action" onclick="window.__orbis_openDetail('${poi.id}')">Scopri di più</button>`,
        {
          className: 'poi-popup',
          closeButton: false,
          offset: L.point(0, -5),
        }
      );

      marker.on('click', () => {
        this._setActiveMarker(poi.id);
      });

      this.poiMarkers.set(poi.id, marker);
    }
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
