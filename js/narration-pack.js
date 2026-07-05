/**
 * OrbiS — Narration Pack Reader
 *
 * The app's narrations are pre-generated OFFLINE (tools/generate-narrations/)
 * and shipped as static JSON under /narrations/. This module lazy-loads the
 * pack(s) covering the user's position and answers per-Q-id lookups.
 *
 * Zero generation happens at runtime: lookups are instant, work fully
 * offline (the packs are bundled app assets), and cost no memory beyond the
 * parsed JSON (~1 KB per place).
 *
 * Loading strategy:
 *   - /narrations/index.json (manifest) is fetched once per session.
 *   - A region's pack is fetched when the user is within its radius plus a
 *     generous margin (walking toward a covered city should pre-load it).
 *   - Missing manifest/packs degrade to "no narration" — the caller cascades
 *     to the Wikidata description / area template.
 */

import { haversineDistance } from './geo-math.js';

/** Load a region's pack when the user is within radius × this factor. */
const REGION_MARGIN_FACTOR = 3;

let _manifestPromise = null;

/** regionId → Promise<Object|null> — parsed pack keyed by Q-id. */
const _packs = new Map();

async function _loadManifest() {
  if (_manifestPromise) return _manifestPromise;
  _manifestPromise = fetch('/narrations/index.json')
    .then((r) => (r.ok ? r.json() : null))
    .then((m) => (Array.isArray(m?.regions) ? m.regions : []))
    .catch(() => {
      _manifestPromise = null; // allow retry next lookup
      return [];
    });
  return _manifestPromise;
}

function _loadPack(regionId) {
  if (_packs.has(regionId)) return _packs.get(regionId);
  const promise = fetch(`/narrations/pack-${regionId}.json`)
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => {
      _packs.delete(regionId); // failed fetch → retry on next lookup
      return null;
    });
  _packs.set(regionId, promise);
  return promise;
}

const narrationPack = {
  /**
   * Fetch the narrations covering a position, as a Q-id → entry map.
   * Merges all in-range regions (overlaps are fine — later wins).
   *
   * @param {number} lat
   * @param {number} lng
   * @returns {Promise<Object<string, {text:string, genre:string}>>}
   *          empty object when nothing covers the position
   */
  async getNarrationsFor(lat, lng) {
    const regions = await _loadManifest();
    const merged = {};

    for (const region of regions) {
      const distKm = haversineDistance(lat, lng, region.lat, region.lng) / 1000;
      if (distKm > region.radiusKm * REGION_MARGIN_FACTOR) continue;

      const pack = await _loadPack(region.id);
      if (pack) Object.assign(merged, pack);
    }
    return merged;
  },
};

export default narrationPack;
