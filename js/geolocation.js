/**
 * OrbiS — Geolocation Module
 * Handles GPS positioning with the Web Geolocation API.
 */

class Geolocation {
  constructor() {
    this.watchId = null;
    this.currentPosition = null;
    this.listeners = [];
  }

  /**
   * Check if geolocation is supported
   */
  isSupported() {
    return 'geolocation' in navigator;
  }

  /**
   * Get the current position (one-shot).
   * @returns {Promise<{lat: number, lon: number, accuracy: number}>}
   */
  getCurrentPosition() {
    return new Promise((resolve, reject) => {
      if (!this.isSupported()) {
        reject(new Error('Geolocalizzazione non supportata dal browser'));
        return;
      }

      navigator.geolocation.getCurrentPosition(
        (position) => {
          const pos = {
            lat: position.coords.latitude,
            lon: position.coords.longitude,
            accuracy: position.coords.accuracy,
            timestamp: position.timestamp,
          };
          this.currentPosition = pos;
          resolve(pos);
        },
        (error) => {
          reject(this._handleError(error));
        },
        {
          enableHighAccuracy: true,
          timeout: 15000,
          maximumAge: 30000,
        }
      );
    });
  }

  /**
   * Start watching position changes.
   * @param {Function} callback - Called with {lat, lon, accuracy} on each update
   * @param {Function} onError - Called on error
   */
  watchPosition(callback, onError) {
    if (!this.isSupported()) {
      onError?.(new Error('Geolocalizzazione non supportata dal browser'));
      return;
    }

    this.stopWatching();

    this.watchId = navigator.geolocation.watchPosition(
      (position) => {
        const pos = {
          lat: position.coords.latitude,
          lon: position.coords.longitude,
          accuracy: position.coords.accuracy,
          timestamp: position.timestamp,
        };
        this.currentPosition = pos;
        callback(pos);
        this._notifyListeners(pos);
      },
      (error) => {
        onError?.(this._handleError(error));
      },
      {
        enableHighAccuracy: true,
        timeout: 15000,
        maximumAge: 5000,
      }
    );
  }

  /**
   * Stop watching position.
   */
  stopWatching() {
    if (this.watchId !== null) {
      navigator.geolocation.clearWatch(this.watchId);
      this.watchId = null;
    }
  }

  /**
   * Subscribe to position updates.
   * @param {Function} listener
   * @returns {Function} unsubscribe function
   */
  onPositionUpdate(listener) {
    this.listeners.push(listener);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== listener);
    };
  }

  /**
   * Calculate distance between two points (Haversine formula).
   * @param {number} lat1
   * @param {number} lon1
   * @param {number} lat2
   * @param {number} lon2
   * @returns {number} Distance in meters
   */
  static calculateDistance(lat1, lon1, lat2, lon2) {
    const R = 6371000; // Earth's radius in meters
    const dLat = ((lat2 - lat1) * Math.PI) / 180;
    const dLon = ((lon2 - lon1) * Math.PI) / 180;
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos((lat1 * Math.PI) / 180) *
        Math.cos((lat2 * Math.PI) / 180) *
        Math.sin(dLon / 2) *
        Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c;
  }

  /**
   * Format distance for display.
   * @param {number} meters
   * @returns {string}
   */
  static formatDistance(meters) {
    if (meters < 1000) {
      return `${Math.round(meters)} m`;
    }
    return `${(meters / 1000).toFixed(1)} km`;
  }

  // --- Private ---

  _notifyListeners(pos) {
    this.listeners.forEach((l) => l(pos));
  }

  _handleError(error) {
    switch (error.code) {
      case error.PERMISSION_DENIED:
        return new Error('Permesso di geolocalizzazione negato. Attivalo nelle impostazioni del browser.');
      case error.POSITION_UNAVAILABLE:
        return new Error('Posizione non disponibile. Verifica che il GPS sia attivo.');
      case error.TIMEOUT:
        return new Error('Timeout nella localizzazione. Riprova in un luogo con migliore copertura.');
      default:
        return new Error('Errore di geolocalizzazione sconosciuto.');
    }
  }
}

export default Geolocation;
