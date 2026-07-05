/**
 * OrbiS — Directional Radar ("la bussola della storia")
 *
 * Persistent, glanceable widget on the map screen that ALWAYS gives the user
 * somewhere to walk: the nearest historical event with live distance and
 * compass direction — even when the scan radius is empty. Works for every
 * device, including Modalità Archivio (pure Wikidata data + geo-math).
 *
 * Battery contract:
 *   - Every GPS tick only runs PURE MATH (haversine + bearing against the
 *     cached nearest event) and a tiny DOM patch. No network.
 *   - The nearest event is re-FETCHED only after moving ≥ REFETCH_M from the
 *     last fetch point — and findNearestEvent() itself is answered from the
 *     per-cell durable cache when the user re-enters known territory, with
 *     staged 10→25→50 km queries when it does hit the network.
 *   - Hidden/backgrounded → no fetches, no DOM work (position tracking
 *     elsewhere is untouched).
 *
 * States (all styled, no dead ends):
 *   searching  — first fix pending → "Cerco il nord della storia…"
 *   no-fix     — no position after a grace period → location prompt
 *   pointing   — arrow + "Nome • 1,2 km • NE" + genre badge
 *   arrived    — nearest ≤ ARRIVED_M → "Sei arrivato" affordance
 *   void       — nothing within 50 km → honest message
 *   offline    — lookup failed with no cached answer → graceful notice
 *
 * The arrow is NORTH-REFERENCED (like the map): it points NE when the event
 * is northeast of the user. Device-compass rotation is a possible later
 * addition via DeviceOrientation, deliberately not used here (permission +
 * battery cost for marginal glanceability).
 *
 * Tap → flies the map to the event.
 */

import { findNearestEvent } from '../api/wikidata-radar.js';
import { haversineDistance, bearing, compassDirection } from '../geo-math.js';
import { genreLabel } from '../genre-labels.js';

/** Re-fetch the nearest event only after moving this far from the last fetch. */
const REFETCH_M = 300;

/** Within this range the destination counts as reached. */
const ARRIVED_M = 150;

/** Show the location prompt when no fix arrives within this window. */
const NO_FIX_PROMPT_MS = 12000;

/** Italian-formatted distance: "340 m" / "1,2 km". */
function formatDistanceIt(m) {
  if (m < 1000) return `${Math.round(m)} m`;
  return `${(m / 1000).toFixed(1).replace('.', ',')} km`;
}

class DirectionRadar {
  /**
   * @param {Object} opts
   * @param {import('../geolocation.js').default} opts.geo
   * @param {import('./map-view.js').default} opts.mapView
   */
  constructor({ geo, mapView }) {
    this._geo = geo;
    this._mapView = mapView;
    this._el = null;

    this._pos = null;            // latest fix {lat, lon}
    this._nearest = null;        // last findNearestEvent() result
    this._lastFetchPos = null;   // where the last fetch ran
    this._fetching = false;
    this._abort = null;
    this._state = 'searching';
  }

  /** Mount the widget and start listening. Call once at boot. */
  init() {
    if (document.getElementById('direction-radar')) return;

    this._el = document.createElement('div');
    this._el.id = 'direction-radar';
    this._el.setAttribute('role', 'status');
    this._el.setAttribute('aria-live', 'polite');
    this._render();
    document.getElementById('app')?.appendChild(this._el);

    this._el.addEventListener('click', () => this._onTap());

    this._geo.onPositionUpdate((pos) => this._onPosition(pos));

    this._noFixTimer = setTimeout(() => {
      if (!this._pos) { this._state = 'no-fix'; this._render(); }
    }, NO_FIX_PROMPT_MS);
  }

  // ---------------------------------------------------------------------------

  /** Every GPS tick: pure math + DOM patch; network only via the move gate. */
  _onPosition(pos) {
    this._pos = pos;
    clearTimeout(this._noFixTimer);
    if (document.visibilityState !== 'visible') return; // nothing to show

    // Live bearing/distance from the EXACT current position (cheap).
    if (this._nearest?.event?.lat != null) {
      const e = this._nearest.event;
      this._nearest.distanceM = Math.round(haversineDistance(pos.lat, pos.lon, e.lat, e.lng));
      this._nearest.bearingDeg = Math.round(bearing(pos.lat, pos.lon, e.lat, e.lng));
      this._nearest.direction = compassDirection(this._nearest.bearingDeg);
      this._state = this._nearest.distanceM <= ARRIVED_M ? 'arrived' : 'pointing';
      this._render();
    }

    // Distance-gated re-fetch (also covers the very first fix).
    const moved = this._lastFetchPos
      ? haversineDistance(this._lastFetchPos.lat, this._lastFetchPos.lon, pos.lat, pos.lon)
      : Infinity;
    if (moved >= REFETCH_M && !this._fetching) {
      this._refetch(pos);
    }
  }

  async _refetch(pos) {
    this._fetching = true;
    this._lastFetchPos = { lat: pos.lat, lon: pos.lon };
    this._abort?.abort();
    this._abort = new AbortController();

    try {
      const nearest = await findNearestEvent(pos.lat, pos.lon, this._abort.signal);
      if (nearest) {
        this._nearest = nearest;
        this._state = nearest.distanceM <= ARRIVED_M ? 'arrived' : 'pointing';
      } else if (!this._nearest) {
        // Distinguish the true void from an unreachable endpoint with no cache.
        this._state = navigator.onLine === false ? 'offline' : 'void';
      }
    } catch (err) {
      if (err?.name !== 'AbortError' && !this._nearest) this._state = 'offline';
    } finally {
      this._fetching = false;
      this._render();
    }
  }

  _onTap() {
    if (this._state === 'no-fix') {
      // Re-ask for a position — surfaces the OS prompt again where possible.
      this._geo.getCurrentPosition().then((pos) => this._onPosition(pos)).catch(() => {});
      return;
    }
    const e = this._nearest?.event;
    if (e?.lat != null && this._mapView?.map) {
      this._mapView.map.flyTo([e.lat, e.lng], 15, { duration: 1.2 });
    }
  }

  // ---------------------------------------------------------------------------

  _render() {
    if (!this._el) return;

    if (this._state === 'searching') {
      this._el.innerHTML = `
        <span class="dradar-arrow dradar-arrow--idle">✦</span>
        <span class="dradar-text"><em>Cerco il nord della storia…</em></span>`;
      return;
    }

    if (this._state === 'no-fix') {
      this._el.innerHTML = `
        <span class="dradar-arrow dradar-arrow--idle">⌖</span>
        <span class="dradar-text">Attiva la localizzazione per orientarti</span>`;
      return;
    }

    if (this._state === 'void') {
      this._el.innerHTML = `
        <span class="dradar-arrow dradar-arrow--idle">🕯</span>
        <span class="dradar-text">Qui la storia tace per 50 km — terra inesplorata</span>`;
      return;
    }

    if (this._state === 'offline') {
      this._el.innerHTML = `
        <span class="dradar-arrow dradar-arrow--idle">〰</span>
        <span class="dradar-text">Senza rete: la bussola tornerà appena possibile</span>`;
      return;
    }

    const { event, distanceM, bearingDeg, direction } = this._nearest;
    const g = genreLabel(event.genre);

    if (this._state === 'arrived') {
      this._el.innerHTML = `
        <span class="dradar-arrow dradar-arrow--arrived">✓</span>
        <span class="dradar-text">
          <strong>${this._esc(event.name)}</strong>
          <span class="dradar-meta">${g.icon} Sei arrivato — guarda il radar</span>
        </span>`;
      return;
    }

    // ➤ points EAST at rest → subtract 90° so bearing 0 (north) points up.
    this._el.innerHTML = `
      <span class="dradar-arrow" style="transform: rotate(${bearingDeg - 90}deg)">➤</span>
      <span class="dradar-text">
        <strong>${this._esc(event.name)}</strong>
        <span class="dradar-meta">${g.icon} ${g.label} • ${formatDistanceIt(distanceM)} • ${direction}</span>
      </span>`;
  }

  _esc(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
}

export default DirectionRadar;
