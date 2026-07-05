/**
 * OrbiS — Radar Manager
 *
 * Orchestrates the Passive Historical Radar loop:
 *   GPS update → distance gate → Wikidata SPARQL → narration LOOKUP → UI
 *
 * Narrations are NOT generated on the device. They are pre-written offline
 * (tools/generate-narrations/) and shipped as static packs keyed by Wikidata
 * Q-id (public/narrations/). At runtime each discovered place cascades:
 *   pack narration → raw Wikidata description → generic area template.
 * The reveal is therefore instant and fully offline.
 *
 * Design goals:
 *   - Zero battery waste: only scans when the user moves ≥ MOVE_THRESHOLD_M metres
 *   - Zero API spam: AbortController cancels any in-flight SPARQL on new scan
 *   - Resilient: back-off is handled inside wikidata-radar.js; RadarManager only
 *     reacts to final success/failure
 */

import { fetchGhostsOfHistory } from './api/wikidata-radar.js';
import narrationPack from './narration-pack.js';
import narrationEngine from './narration-engine.js';
import Geolocation from './geolocation.js';
import achievementManager from './achievement-manager.js';
import profileManager from './profile-manager.js';
import notificationManager from './notification-manager.js';

/** Minimum distance (metres) the user must move to trigger a new scan. */
const MOVE_THRESHOLD_M = 100;

/**
 * Default radar search radius in kilometres.
 * Can be overridden at runtime via radarManager.setRadius(km) —
 * used by the Developer Test Mode panel.
 */
const DEFAULT_RADAR_RADIUS_KM = 1;

/** Minimum number of Wikidata results to count as a discovery. */
const MIN_FACTS_FOR_REVEAL = 2;

/**
 * Determine the dominant narrative genre of a scanned area (drives the panel
 * badge and the trophy notification copy). 'heritage' is the generic bucket —
 * a specific genre wins whenever at least two of its sites are present.
 *
 * @param {Array<{genre?: string}>} facts
 * @returns {string}
 */
function dominantGenre(facts) {
  const counts = {};
  for (const f of facts) {
    const g = f.genre || 'heritage';
    if (g !== 'heritage') counts[g] = (counts[g] || 0) + 1;
  }

  let best = 'heritage';
  let bestCount = 1; // require ≥ 2 specific-genre sites to switch genre
  for (const [genre, count] of Object.entries(counts)) {
    if (count > bestCount) {
      best = genre;
      bestCount = count;
    }
  }
  return best;
}

/** Genre-toned openers for the template narrative (last-resort fallback). */
const GENRE_TEMPLATE_INTROS = {
  war: 'Su questo suolo risuonò il fragore delle armi',
  biography: 'Queste strade custodiscono vite illustri',
  love: 'Questi luoghi hanno visto intrecciarsi amori e destini',
  folklore: 'Qui la storia sfuma nella leggenda',
  heritage: 'Quest\'area custodisce un ricco patrimonio storico',
};

/**
 * Deterministic Italian narrative built directly from the facts — the final
 * step of the narration cascade, used when neither the pack nor Wikidata
 * descriptions offer any text for the discovered places.
 *
 * @param {Array<{name:string, year:string|null}>} facts
 * @param {string} genre
 * @returns {string}
 */
function templateNarrative(facts, genre) {
  const intro = GENRE_TEMPLATE_INTROS[genre] || GENRE_TEMPLATE_INTROS.heritage;
  const named = facts
    .slice(0, 3)
    .map((f) => (f.year ? `${f.name} (${f.year})` : f.name))
    .join(', ');
  const more = facts.length > 3 ? ` e altri ${facts.length - 3} luoghi` : '';
  return `${intro}: ${named}${more}. Tocca un luogo per scoprirne la storia.`;
}

class RadarManager {
  /**
   * @param {Object} opts
   * @param {import('./ui/map-view.js').default} opts.mapView
   * @param {import('./ui/radar-panel.js').default} opts.radarPanel
   */
  constructor({ mapView, radarPanel }) {
    this.mapView = mapView;
    this.radarPanel = radarPanel;

    /** Active radar radius in kilometres. Mutable via setRadius(). */
    this._radiusKm = DEFAULT_RADAR_RADIUS_KM;

    /** Last position that triggered a full scan. */
    this._lastScanPos = null;

    /** AbortController for the current in-flight SPARQL request. */
    this._abortController = null;

    /** Whether the radar is actively running. */
    this._active = false;

    /** Unsubscribe function from Geolocation.onPositionUpdate */
    this._unsubscribe = null;

    /** Whether we are currently mid-scan (debounce flag). */
    this._scanning = false;

    /** Discovery made while backgrounded, awaiting foreground reveal. */
    this._pendingReveal = null;

    /** Facts of the reveal currently on screen (for live narration swaps). */
    this._shownFacts = null;

    // When the engine finishes a validated generation, swap it into the
    // panel if that place is currently shown (description → narration).
    narrationEngine.onReady((qid, text) => {
      const fact = this._shownFacts?.find((f) => f.qid === qid);
      if (!fact) return;
      fact.narration = text;
      fact.narrationSource = 'generated';
      this.radarPanel.updateNarration?.(qid, text);
    });
  }

  // =========================================================================
  // Public API
  // =========================================================================

  /**
   * Start the radar. Attaches to the existing Geolocation watcher.
   * @param {import('./geolocation.js').default} geo
   */
  start(geo) {
    if (this._active) return;
    this._active = true;

    this._unsubscribe = geo.onPositionUpdate((pos) => this._onPosition(pos));

    console.log('[RadarManager] Radar started');
  }

  /**
   * Stop the radar and clean up all pending work.
   */
  stop() {
    this._active = false;

    if (this._unsubscribe) {
      this._unsubscribe();
      this._unsubscribe = null;
    }

    this._cancelInFlight();
    this.mapView.clearRadarRing();
    this.radarPanel.hide();

    console.log('[RadarManager] Radar stopped');
  }

  /**
   * Set the radar search radius.
   * @param {number} km - Radius in kilometres (0.05 – 10)
   */
  setRadius(km) {
    this._radiusKm = Math.min(10, Math.max(0.05, Number(km) || DEFAULT_RADAR_RADIUS_KM));
    console.log(`[RadarManager] Radius updated to ${this._radiusKm} km`);
  }

  /**
   * Force an immediate scan at the current position (bypasses distance gate).
   * Useful for the manual "rescan" button.
   * @param {number} lat
   * @param {number} lng
   */
  forceScan(lat, lng) {
    this._runScan(lat, lng);
  }

  /**
   * Re-run the scan pipeline for a discovery made while backgrounded
   * (or for the coordinates carried by a tapped notification). Both the
   * Wikidata layer and the narration pack answer from cache/bundle, so the
   * reveal is instant.
   *
   * @param {{lat:number, lng:number}} [target] - from a notification tap;
   *        falls back to the internally parked pending reveal.
   */
  resumePendingReveal(target = null) {
    const reveal = target || this._pendingReveal;
    if (!reveal) return;
    this._pendingReveal = null;
    this._runScan(reveal.lat, reveal.lng);
  }

  // =========================================================================
  // Private — GPS gate
  // =========================================================================

  /**
   * Called on every GPS position update from Geolocation.
   * @param {{ lat: number, lon: number, accuracy: number }} pos
   */
  _onPosition(pos) {
    if (!this._active) return;

    const { lat, lon } = pos;

    // Update the live radar ring on the map
    this.mapView.showRadarRing(lat, lon, this._radiusKm * 1000);

    // Predictive narration (PASS devices only; inert otherwise)
    narrationEngine.notifyPosition(pos);

    // Distance gate — only scan if user has moved enough
    if (this._lastScanPos) {
      const distance = Geolocation.calculateDistance(
        this._lastScanPos.lat,
        this._lastScanPos.lon,
        lat,
        lon
      );
      if (distance < MOVE_THRESHOLD_M) return;
    }

    this._runScan(lat, lon);
  }

  // =========================================================================
  // Private — Scan pipeline
  // =========================================================================

  /**
   * Execute the full scan pipeline: SPARQL → narration lookup → UI.
   * Cancels any previously in-flight scan first.
   * @param {number} lat
   * @param {number} lng
   */
  async _runScan(lat, lng) {
    if (this._scanning) {
      // Cancel previous in-flight work before starting new scan
      this._cancelInFlight();
    }

    this._scanning = true;
    this._lastScanPos = { lat, lon: lng };

    // Show scanning state immediately
    this.radarPanel.showScanning();

    console.log(`[RadarManager] Scanning ${lat.toFixed(4)}, ${lng.toFixed(4)} r=${this._radiusKm}km`);

    // Create a fresh AbortController for this scan cycle
    this._abortController = new AbortController();
    const { signal } = this._abortController;

    try {
      // --- Step 1: Wikidata SPARQL ---
      const facts = await fetchGhostsOfHistory(lat, lng, this._radiusKm, signal);

      if (signal.aborted) return;

      if (!facts || facts.length < MIN_FACTS_FOR_REVEAL) {
        console.log(`[RadarManager] Not enough facts (${facts?.length ?? 0}) for a reveal`);
        this.radarPanel.showNoData();
        return;
      }

      console.log(`[RadarManager] Got ${facts.length} facts — discovery confirmed`);

      const genre = dominantGenre(facts);
      const gridKey = `${lat.toFixed(2)}_${lng.toFixed(2)}`;

      // --- Step 2: gamification + haptic/notification ---
      // The discovery is CONFIRMED here (facts in hand): trophies and the
      // pocket buzz never depend on what text ends up on the card.
      achievementManager.recordDiscoveries(facts).catch((err) => {
        console.warn('[RadarManager] Achievement update failed:', err);
      });
      profileManager.addDiscoveredArea(gridKey).catch((err) => {
        console.warn('[RadarManager] Area persistence failed:', err);
      });
      notificationManager.notifyDiscovery({
        areaName: facts[0].name, // proximity-sorted → nearest site headlines
        genre,
        count: facts.length,
        lat, lng, gridKey,
      }).catch(() => { });

      // --- Step 3: background short-circuit ---
      // No point sliding a panel up under a locked screen. Park the reveal;
      // app.js calls resumePendingReveal() on foreground/notification tap.
      if (document.visibilityState !== 'visible') {
        console.log('[RadarManager] App backgrounded — reveal deferred');
        this._pendingReveal = { lat, lng };
        return;
      }

      // --- Step 4: narration lookup — pre-generated pack, per-place cascade ---
      // ZERO generation at runtime. For EACH place, by Q-id:
      //   pack narration → raw Wikidata description → nothing.
      const packEntries = await narrationPack.getNarrationsFor(lat, lng);
      if (signal.aborted) return;

      let curatedCount = 0;
      const covered = new Set();
      for (const f of facts) {
        const entry = packEntries[f.qid];
        const generated = entry?.text ? null : await narrationEngine.getCached(f.qid);
        if (entry?.text) {
          f.narration = entry.text;
          f.narrationSource = 'pack';
          covered.add(f.qid);
          curatedCount++;
        } else if (generated) {
          f.narration = generated;
          f.narrationSource = 'generated';
          covered.add(f.qid);
          curatedCount++;
        } else if (f.description) {
          f.narration = f.description;
          f.narrationSource = 'wikidata';
        } else {
          f.narration = null;
          f.narrationSource = null;
        }
      }
      if (signal.aborted) return;

      // Headline for the card: nearest place with a curated narration, else
      // nearest with any text, else the generic area template. NEVER blocked
      // on generation — descriptions show instantly, narrations swap in.
      const headline =
        facts.find((f) => f.narrationSource === 'pack' || f.narrationSource === 'generated')?.narration ||
        facts.find((f) => f.narration)?.narration ||
        templateNarrative(facts, genre);

      console.log(`[RadarManager] Reveal: ${curatedCount}/${facts.length} curated narration(s), instant`);
      this._shownFacts = facts;
      this._onReveal(headline, facts, genre, lat, lng);

      // On-device generation for uncovered places, closest-first (inert for
      // Archivio devices; cancelable; validated; cached per Q-id).
      narrationEngine.queueForFacts(facts, { lat, lng }, { skipQids: covered });

    } catch (err) {
      if (err.name === 'AbortError') {
        console.log('[RadarManager] Scan cancelled');
        return; // Clean cancellation — don't update UI
      }
      console.error('[RadarManager] Scan error:', err);
      this.radarPanel.showError(err.message);
    } finally {
      this._scanning = false;
    }
  }

  /**
   * Deliver the reveal to the panel.
   * @param {string} summary - headline narration text
   * @param {Array}  facts   - enriched with .narration / .narrationSource
   * @param {string} genre   - dominant narrative genre of the area
   * @param {number} lat
   * @param {number} lng
   */
  _onReveal(summary, facts, genre, lat, lng) {
    this.radarPanel.showResult({ summary, facts, genre, lat, lng });
  }

  // =========================================================================
  // Private — Cancellation
  // =========================================================================

  _cancelInFlight() {
    if (this._abortController) {
      this._abortController.abort();
      this._abortController = null;
    }
    this._scanning = false;
  }
}

export default RadarManager;
