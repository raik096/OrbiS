/**
 * OrbiS — Geolocation Engine (background-capable)
 *
 * Platform-aware position engine with TRUE background tracking:
 *   - Native Android/iOS: @capacitor-community/background-geolocation.
 *     The watcher survives the app being backgrounded and the screen being
 *     locked (Android: a foreground service with a persistent notification;
 *     iOS: the `location` UIBackgroundMode).
 *   - Browser / Vite dev / PWA: navigator.geolocation (foreground-only —
 *     the web platform has no background tracking primitive).
 *
 * The public API is unchanged from the previous @capacitor/geolocation
 * implementation — getCurrentPosition / watchPosition / stopWatching /
 * onPositionUpdate — so app.js and radar-manager.js need zero changes.
 * The battery-saving distance gate stays where it was, in radar-manager.js,
 * layered on top of this engine: the native watcher's own distanceFilter is
 * set LOWER (50 m) than the scan gate (100 m) so the gate — not the OS —
 * remains the single source of truth for when a scan fires.
 */

import { registerPlugin } from '@capacitor/core';
import { haversineDistance, formatDistance } from './geo-math.js';

// The community plugin ships no TS wrapper import for web — it is registered
// by name against the native bridge. On web this proxy exists but its methods
// reject, which is why every call site is gated on isNativePlatform().
const BackgroundGeolocation = registerPlugin('BackgroundGeolocation');

function isNativePlatform() {
  return !!(window.Capacitor?.isNativePlatform?.());
}

/**
 * Foreground-service notification shown by Android while tracking in
 * background. Required by the plugin — without it the watcher silently
 * degrades to foreground-only.
 */
const BACKGROUND_NOTIFICATION = {
  backgroundTitle: 'OrbiS — radar storico attivo',
  backgroundMessage: 'La storia intorno a te viene scansionata mentre cammini.',
};

class Geolocation {
  constructor() {
    this.watchId = null;         // plugin watcher id (string) or web watchId (number)
    this.currentPosition = null;
    this.listeners = [];
  }

  /** Always true — platform errors are handled gracefully downstream. */
  isSupported() {
    return true;
  }

  /**
   * Request permissions then get a one-shot position fix.
   *
   * Native: the background plugin has no getCurrentPosition — we open a
   * temporary watcher and resolve on the first non-stale fix. This also
   * triggers the OS permission dialog on first launch.
   *
   * @returns {Promise<{lat, lon, accuracy, timestamp}>}
   */
  async getCurrentPosition() {
    if (isNativePlatform()) {
      return this._getNativePositionOnce();
    }
    return this._getBrowserPosition();
  }

  /**
   * Start watching position changes (background-persistent on native).
   * @param {Function} callback - Called with {lat, lon, accuracy} on each update
   * @param {Function} onError  - Called on error
   */
  async watchPosition(callback, onError) {
    await this.stopWatching();

    if (isNativePlatform()) {
      await this._watchNative(callback, onError);
    } else {
      this._watchBrowser(callback, onError);
    }
  }

  /** Stop watching position (removes the native foreground service too). */
  async stopWatching() {
    if (this.watchId === null) return;
    const id = this.watchId;
    this.watchId = null;

    if (isNativePlatform()) {
      try {
        await BackgroundGeolocation.removeWatcher({ id });
      } catch (_) { /* watcher already gone */ }
    } else if (navigator.geolocation && typeof id === 'number') {
      navigator.geolocation.clearWatch(id);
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

  // ==========================================
  // Static Utilities (delegated to geo-math.js pure functions)
  // ==========================================

  /**
   * Haversine distance between two points.
   * @returns {number} metres
   */
  static calculateDistance(lat1, lon1, lat2, lon2) {
    return haversineDistance(lat1, lon1, lat2, lon2);
  }

  /**
   * Format distance for display.
   * @param {number} meters
   * @returns {string}
   */
  static formatDistance(meters) {
    return formatDistance(meters);
  }

  // ==========================================
  // Private — Native (@capacitor-community/background-geolocation)
  // ==========================================

  /**
   * One-shot fix via a throwaway watcher: resolves on the first fresh
   * location, then tears the watcher down. 20 s upper bound so the splash
   * screen can fall back instead of hanging on a cold GPS start.
   */
  _getNativePositionOnce() {
    return new Promise((resolve, reject) => {
      let settled = false;
      let tempId = null;
      // Set to true when finish() fires before addWatcher's Promise resolves
      // with the watcher id. The .then() handler checks this flag and removes
      // the watcher once it has the id in hand.
      let pendingCleanup = false;

      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (tempId) {
          BackgroundGeolocation.removeWatcher({ id: tempId }).catch(() => {});
        } else {
          // tempId hasn't arrived yet — flag for removal once .then() fires
          pendingCleanup = true;
        }
        fn(value);
      };

      const timer = setTimeout(
        () => finish(reject, this._handleError({ code: 3, message: 'timeout' })),
        20000
      );

      BackgroundGeolocation.addWatcher(
        {
          ...BACKGROUND_NOTIFICATION,
          requestPermissions: true,
          // stale:true delivers the last known fix immediately — good enough
          // to enter the map fast; the live watcher refines it seconds later.
          stale: true,
        },
        (location, error) => {
          if (error) { finish(reject, this._handleError(error)); return; }
          if (!location) return;
          const pos = this._normalizeNativeLocation(location);
          this.currentPosition = pos;
          finish(resolve, pos);
        }
      ).then((id) => {
        tempId = id;
        // Remove the watcher if finish() already fired (settled=true) OR if
        // the callback ran before we had tempId (pendingCleanup=true).
        if (settled || pendingCleanup) BackgroundGeolocation.removeWatcher({ id }).catch(() => {});
      }).catch((err) => finish(reject, this._handleError(err)));
    });
  }

  async _watchNative(callback, onError) {
    try {
      this.watchId = await BackgroundGeolocation.addWatcher(
        {
          ...BACKGROUND_NOTIFICATION,
          requestPermissions: true,
          stale: false,
          // OS-level filter BELOW the 100 m scan gate in radar-manager.js:
          // keeps the wake-up rate low (battery) without ever starving the
          // gate of the update that would cross its threshold.
          distanceFilter: 50,
        },
        (location, error) => {
          if (error) {
            // NOT_AUTHORIZED = user denied "Allow all the time" — surface it
            // so the UI can deep-link to settings via openSettings().
            if (error.code === 'NOT_AUTHORIZED') {
              onError?.(new Error(
                'Per il radar in background serve il permesso "Consenti sempre" nelle impostazioni di localizzazione.'
              ));
              return;
            }
            onError?.(this._handleError(error));
            return;
          }
          if (!location) return;

          const pos = this._normalizeNativeLocation(location);
          this.currentPosition = pos;
          callback(pos);
          this._notifyListeners(pos);
        }
      );
    } catch (error) {
      onError?.(this._handleError(error));
    }
  }

  /** Open the OS location-settings screen (for the NOT_AUTHORIZED flow). */
  async openLocationSettings() {
    if (!isNativePlatform()) return;
    try { await BackgroundGeolocation.openSettings(); } catch (_) { /* best effort */ }
  }

  /**
   * The background plugin returns a flat location object
   * ({ latitude, longitude, accuracy, time, ... }), unlike the old
   * plugin's { coords, timestamp } shape.
   */
  _normalizeNativeLocation(location) {
    return {
      lat: location.latitude,
      lon: location.longitude,
      accuracy: location.accuracy,
      timestamp: location.time ?? Date.now(),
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

    if (code === 1 || code === 'NOT_AUTHORIZED' || msg.includes('denied') || msg.includes('permission')) {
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
