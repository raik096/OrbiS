/**
 * OrbiS — Notification Manager (Pillar: locked-phone discovery)
 *
 * Bridges radar discoveries to the OS notification tray and the haptic motor.
 *
 * Rules enforced here, so call sites stay dumb:
 *   - Foreground → NO tray notification (the in-app card is the reveal);
 *     background/locked → tray notification. Never both.
 *   - Debounce: one notification per ~1.1 km grid cell per DEBOUNCE_MS, and
 *     a stable numeric id per cell so a re-fire REPLACES the old notification
 *     instead of stacking a spammy pile in the tray.
 *   - Haptics fire on BOTH paths (subject to the user's 'haptics' config
 *     toggle) — a pocket buzz is the whole "passive discovery" feel.
 *
 * Everything is a graceful no-op on the web platform.
 */

import { Capacitor } from '@capacitor/core';
import { LocalNotifications } from '@capacitor/local-notifications';
import { Haptics, ImpactStyle } from '@capacitor/haptics';
import profileManager from './profile-manager.js';

/** Android notification channel — importance 4 = heads-up banner. */
const CHANNEL_ID = 'orbis-discoveries';

/** Minimum interval between notifications for the SAME grid cell. */
const DEBOUNCE_MS = 10 * 60 * 1000;

import { genreLabel } from './genre-labels.js';

function isNative() {
  return Capacitor.isNativePlatform();
}

/**
 * The app counts as foregrounded when the WebView document is visible.
 * Capacitor pauses the WebView on background/lock, flipping visibilityState
 * to 'hidden' — no extra plugin needed for app-state detection.
 */
function isAppInForeground() {
  return document.visibilityState === 'visible';
}

/**
 * Stable 32-bit id from a grid key, so notifications for the same cell
 * replace each other (LocalNotifications ids must be Java ints).
 */
function notificationIdFor(gridKey) {
  let h = 0;
  for (let i = 0; i < gridKey.length; i++) {
    h = ((h << 5) - h + gridKey.charCodeAt(i)) | 0;
  }
  return Math.abs(h) % 2147483647;
}

class NotificationManager {
  constructor() {
    this._permissionGranted = false;
    /** gridKey → epoch ms of last notification (debounce state). */
    this._lastNotified = new Map();
    /** @type {Array<(payload: Object) => void>} */
    this._tapListeners = [];
  }

  /**
   * Request notification permission and set up the Android channel + tap
   * routing. Safe to call on web (no-op). Covers Android 13+
   * POST_NOTIFICATIONS: LocalNotifications.requestPermissions() surfaces the
   * runtime dialog on API 33+ and resolves 'granted' automatically below it.
   */
  async init() {
    if (!isNative()) return;

    try {
      const { display } = await LocalNotifications.requestPermissions();
      this._permissionGranted = display === 'granted';

      if (Capacitor.getPlatform() === 'android') {
        await LocalNotifications.createChannel({
          id: CHANNEL_ID,
          name: 'Scoperte storiche',
          description: 'Notifiche quando il radar trova storia intorno a te',
          importance: 4,        // heads-up banner, sound
          visibility: 1,        // shown on the lock screen — the core use case
          vibration: true,
        });
      }

      // Tap → payload back to app.js, which routes to the radar panel.
      await LocalNotifications.addListener('localNotificationActionPerformed', (event) => {
        const payload = event?.notification?.extra;
        if (!payload) return;
        for (const listener of this._tapListeners) {
          try { listener(payload); } catch (err) { console.error('[Notifications] Tap listener failed:', err); }
        }
      });
    } catch (err) {
      console.warn('[Notifications] init failed (non-fatal):', err?.message);
    }
  }

  /**
   * Subscribe to notification taps.
   * @param {(payload: {lat:number, lng:number, genre:string}) => void} listener
   * @returns {() => void} unsubscribe
   */
  onTap(listener) {
    this._tapListeners.push(listener);
    return () => {
      this._tapListeners = this._tapListeners.filter((l) => l !== listener);
    };
  }

  /**
   * Report a confirmed discovery. Decides internally between the tray
   * notification (backgrounded) and silence (foregrounded — the in-app
   * reveal is already happening). Fires the haptic on both paths.
   *
   * @param {Object} opts
   * @param {string} opts.areaName - headline place name (nearest fact)
   * @param {string} opts.genre    - dominant genre key
   * @param {number} opts.count    - how many sites were found
   * @param {number} opts.lat
   * @param {number} opts.lng
   * @param {string} opts.gridKey  - ~1.1 km cell key, debounce + replace anchor
   * @returns {Promise<boolean>} true if a tray notification was posted
   */
  async notifyDiscovery({ areaName, genre, count, lat, lng, gridKey }) {
    await this.hapticDiscovery();

    if (!isNative() || isAppInForeground() || !this._permissionGranted) return false;

    // Debounce per cell — a burst of GPS updates within the same area must
    // not machine-gun the tray.
    const last = this._lastNotified.get(gridKey) || 0;
    if (Date.now() - last < DEBOUNCE_MS) return false;
    this._lastNotified.set(gridKey, Date.now());

    // Lazy prune: when the debounce map grows large, evict entries that are
    // already past their debounce window and would never block a notification.
    if (this._lastNotified.size > 200) {
      const cutoff = Date.now() - DEBOUNCE_MS;
      for (const [k, t] of this._lastNotified) {
        if (t < cutoff) this._lastNotified.delete(k);
      }
    }

    const g = genreLabel(genre);
    const genreText = `${g.icon} ${g.label}`;
    const others = count > 1 ? ` e altri ${count - 1} luoghi` : '';

    try {
      await LocalNotifications.schedule({
        notifications: [{
          id: notificationIdFor(gridKey),
          channelId: CHANNEL_ID,
          title: `👻 ${areaName}`,
          body: `${genreText} — hai scoperto ${areaName}${others}. Tocca per rivelare la storia.`,
          extra: { lat, lng, genre, gridKey },   // consumed by onTap → radar panel
        }],
      });
      return true;
    } catch (err) {
      console.warn('[Notifications] schedule failed (non-fatal):', err?.message);
      return false;
    }
  }

  /**
   * Light impact haptic for a discovery. Honors the user's 'haptics' config
   * toggle (default ON). No-op on web and inside try/catch: a broken
   * vibration motor must never break a discovery.
   */
  async hapticDiscovery() {
    if (!isNative()) return;
    if (profileManager.getConfig('haptics', true) === false) return;
    try {
      await Haptics.impact({ style: ImpactStyle.Light });
    } catch (_) { /* no haptic hardware */ }
  }
}

/** App-wide singleton. */
const notificationManager = new NotificationManager();
export default notificationManager;
