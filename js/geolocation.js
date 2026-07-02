/**
 * OrbiS — Geolocation Module
 *
 * Platform-aware geolocation that works in both environments:
 *   - Native Android/iOS (Capacitor WebView):  uses @capacitor/geolocation
 *   - Browser / Vite dev server / PWA:          uses navigator.geolocation
 *
 * The public API is identical in both modes — app.js needs zero changes.
 */

// ---------------------------------------------------------------------------
// Platform detection
// We only use the Capacitor plugin when the Capacitor bridge is actually
// available (i.e., running inside a real native WebView).
// In a regular browser window.Capacitor is undefined or isNativePlatform()
// returns false, so we fall through to navigator.geolocation.
// ---------------------------------------------------------------------------
function isNativePlatform() {
  return !!(window.Capacitor?.isNativePlatform?.());
}

// Lazy-load Capacitor plugin only on native to avoid bridge errors in browser.
async function getCapacitorGeo() {
  const { Geolocation } = await import('@capacitor/geolocation');
  return Geolocation;
}

class Geolocation {
  constructor() {
    this.watchId = null;    // Capacitor CallbackID (string) or Web watchId (number)
    this.currentPosition = null;
    this.listeners = [];
  }

  /**
   * Always true — we handle all platform errors gracefully.
   */
  isSupported() {
    return true;
  }

  /**
   * Request permissions then get a one-shot position fix.
   * @returns {Promise<{lat, lon, accuracy, timestamp}>}
   */
  async getCurrentPosition() {
    if (isNativePlatform()) {
      return this._getNativePosition();
    }
    return this._getBrowserPosition();
  }

  /**
   * Start watching position changes.
   * @param {Function} callback - Called with {lat, lon, accuracy} on each update
   * @param {Function} onError  - Called on error
   */
  async watchPosition(callback, onError) {
    this.stopWatching();

    if (isNativePlatform()) {
      await this._watchNative(callback, onError);
    } else {
      this._watchBrowser(callback, onError);
    }
  }

  /**
   * Stop watching position.
   */
  stopWatching() {
    if (this.watchId === null) return;

    if (isNativePlatform()) {
      // Capacitor clearWatch is async but we don't need to await it.
      getCapacitorGeo().then((CapGeo) => {
        CapGeo.clearWatch({ id: this.watchId }).catch(() => {});
      });
    } else {
      // Standard Web API
      if (navigator.geolocation) {
        navigator.geolocation.clearWatch(this.watchId);
      }
    }

    this.watchId = null;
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

  // ==========================================
  // Static Utilities
  // ==========================================

  /**
   * Calculate distance between two points (Haversine formula).
   * @returns {number} Distance in meters
   */
  static calculateDistance(lat1, lon1, lat2, lon2) {
    const R = 6371000;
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

  // ==========================================
  // Private — Native (Capacitor)
  // ==========================================

  async _getNativePosition() {
    const CapGeo = await getCapacitorGeo();

    // Request permissions (no-op if already granted)
    try {
      await CapGeo.requestPermissions({ permissions: ['location'] });
    } catch (_) {
      // Already granted or not applicable — continue
    }

    try {
      const position = await CapGeo.getCurrentPosition({
        enableHighAccuracy: true,
        timeout: 15000,
        maximumAge: 30000,
      });

      const pos = this._normalizeNativePosition(position);
      this.currentPosition = pos;
      return pos;
    } catch (error) {
      throw this._handleError(error);
    }
  }

  async _watchNative(callback, onError) {
    const CapGeo = await getCapacitorGeo();

    try {
      this.watchId = await CapGeo.watchPosition(
        {
          enableHighAccuracy: true,
          timeout: 15000,
          maximumAge: 5000,
        },
        (position, err) => {
          if (err) {
            onError?.(this._handleError(err));
            return;
          }
          if (!position) return;

          const pos = this._normalizeNativePosition(position);
          this.currentPosition = pos;
          callback(pos);
          this._notifyListeners(pos);
        }
      );
    } catch (error) {
      onError?.(this._handleError(error));
    }
  }

  _normalizeNativePosition(position) {
    return {
      lat: position.coords.latitude,
      lon: position.coords.longitude,
      accuracy: position.coords.accuracy,
      timestamp: position.timestamp,
    };
  }

  // ==========================================
  // Private — Browser (navigator.geolocation)
  // ==========================================

  _getBrowserPosition() {
    return new Promise((resolve, reject) => {
      if (!navigator.geolocation) {
        reject(new Error('Geolocalizzazione non supportata da questo browser.'));
        return;
      }

      navigator.geolocation.getCurrentPosition(
        (position) => {
          const pos = this._normalizeBrowserPosition(position);
          this.currentPosition = pos;
          resolve(pos);
        },
        (error) => reject(this._handleError(error)),
        {
          enableHighAccuracy: true,
          timeout: 15000,
          maximumAge: 30000,
        }
      );
    });
  }

  _watchBrowser(callback, onError) {
    if (!navigator.geolocation) {
      onError?.(new Error('Geolocalizzazione non supportata da questo browser.'));
      return;
    }

    this.watchId = navigator.geolocation.watchPosition(
      (position) => {
        const pos = this._normalizeBrowserPosition(position);
        this.currentPosition = pos;
        callback(pos);
        this._notifyListeners(pos);
      },
      (error) => onError?.(this._handleError(error)),
      {
        enableHighAccuracy: true,
        timeout: 15000,
        maximumAge: 5000,
      }
    );
  }

  _normalizeBrowserPosition(position) {
    return {
      lat: position.coords.latitude,
      lon: position.coords.longitude,
      accuracy: position.coords.accuracy,
      timestamp: position.timestamp,
    };
  }

  // ==========================================
  // Private — Shared Utilities
  // ==========================================

  _notifyListeners(pos) {
    this.listeners.forEach((l) => l(pos));
  }

  _handleError(error) {
    const msg = error?.message || '';
    const code = error?.code;

    if (code === 1 || msg.includes('denied') || msg.includes('permission')) {
      return new Error(
        'Permesso di geolocalizzazione negato. Attivalo nelle impostazioni.'
      );
    }
    if (code === 2 || msg.includes('unavailable')) {
      return new Error(
        'Posizione non disponibile. Verifica che il GPS sia attivo.'
      );
    }
    if (code === 3 || msg.includes('timeout')) {
      return new Error(
        'Timeout nella localizzazione. Riprova in un luogo con migliore copertura.'
      );
    }
    return new Error('Errore di geolocalizzazione: ' + (msg || 'sconosciuto'));
  }
}

export default Geolocation;
