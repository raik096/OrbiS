/**
 * OrbiS — Geo-math helpers
 *
 * Pure, dependency-free functions (unit-testable in isolation): great-circle
 * distance, initial bearing, compass direction, and a coarse geohash used as
 * the cache key for the Wikidata layer.
 *
 * All angles are degrees in, degrees out; distances are metres.
 */

const EARTH_RADIUS_M = 6371000;

const toRad = (deg) => (deg * Math.PI) / 180;
const toDeg = (rad) => (rad * 180) / Math.PI;

/**
 * Great-circle distance between two WGS84 points (Haversine).
 * Accurate to ~0.5% — more than enough for a 100 m distance gate.
 *
 * @param {number} lat1
 * @param {number} lon1
 * @param {number} lat2
 * @param {number} lon2
 * @returns {number} metres
 */
export function haversineDistance(lat1, lon1, lat2, lon2) {
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return EARTH_RADIUS_M * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * Initial bearing (forward azimuth) from point 1 to point 2.
 *
 * @returns {number} degrees clockwise from true north, normalized to [0, 360)
 */
export function bearing(lat1, lon1, lat2, lon2) {
  const φ1 = toRad(lat1);
  const φ2 = toRad(lat2);
  const Δλ = toRad(lon2 - lon1);

  const y = Math.sin(Δλ) * Math.cos(φ2);
  const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ);

  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

/** Italian compass points, clockwise from north. 8 sectors of 45°. */
const COMPASS_POINTS = ['N', 'NE', 'E', 'SE', 'S', 'SO', 'O', 'NO'];

/**
 * Convert a bearing to a compass direction label.
 * Each sector is centred on its cardinal: N covers [337.5°, 22.5°).
 *
 * @param {number} deg - bearing in degrees
 * @returns {string} one of N, NE, E, SE, S, SO, O, NO
 */
export function compassDirection(deg) {
  return COMPASS_POINTS[Math.round(((deg % 360) + 360) % 360 / 45) % 8];
}

/**
 * Coarse geohash for cache keying.
 *
 * Standard base-32 geohash; precision 6 ≈ 1.2 km × 0.6 km cell, which matches
 * the radar's 100 m movement gate: walking within a cell reuses the cached
 * Wikidata result, crossing a cell boundary refreshes it.
 *
 * @param {number} lat
 * @param {number} lon
 * @param {number} [precision=6] - geohash length in characters
 * @returns {string}
 */
export function geohash(lat, lon, precision = 6) {
  const BASE32 = '0123456789bcdefghjkmnpqrstuvwxyz';
  let latRange = [-90, 90];
  let lonRange = [-180, 180];
  let hash = '';
  let bit = 0;
  let ch = 0;
  let evenBit = true; // longitude first, per the geohash spec

  while (hash.length < precision) {
    const range = evenBit ? lonRange : latRange;
    const value = evenBit ? lon : lat;
    const mid = (range[0] + range[1]) / 2;

    if (value >= mid) {
      ch = (ch << 1) | 1;
      range[0] = mid;
    } else {
      ch = ch << 1;
      range[1] = mid;
    }
    evenBit = !evenBit;

    if (++bit === 5) {
      hash += BASE32[ch];
      bit = 0;
      ch = 0;
    }
  }
  return hash;
}

/**
 * Format a distance for display.
 * @param {number} meters
 * @returns {string} e.g. "340 m" or "2.4 km"
 */
export function formatDistance(meters) {
  if (meters < 1000) return `${Math.round(meters)} m`;
  return `${(meters / 1000).toFixed(1)} km`;
}
