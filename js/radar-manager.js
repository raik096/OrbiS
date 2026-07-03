/**
 * OrbiS — Radar Manager
 *
 * Orchestrates the Passive Historical Radar loop:
 *   GPS update → distance gate → Wikidata SPARQL → AI summarization → UI callback
 *
 * Design goals:
 *   - Zero battery waste: only scans when the user moves ≥ MOVE_THRESHOLD_M metres
 *   - Zero API spam: AbortController cancels any in-flight SPARQL on new scan
 *   - Resilient: back-off is handled inside wikidata-radar.js; RadarManager only
 *     reacts to final success/failure
 *   - Stateless AI coupling: uses AIWorkerBus singleton, radar IDs are prefixed
 *     'radar-' to avoid collision with poi-manager request IDs
 */

import { fetchGhostsOfHistory } from './api/wikidata-radar.js';
import aiWorkerBus from './ai-worker-bus.js';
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

/** Minimum number of Wikidata results to bother calling the AI. */
const MIN_FACTS_FOR_AI = 2;

/**
 * Maximum characters for the formatted AI prompt.
 * mt5-small handles ~2048 tokens; this char cap gives us comfortable headroom.
 */
const AI_INPUT_MAX_CHARS = 1900;

/**
 * Narrative personas by dominant genre (Pillar B).
 *
 * The system instruction sent to the local model changes voice depending on
 * what kind of history dominates the scanned area. Each persona is one dense
 * Italian sentence: long premises eat into the fact budget of a small model
 * and dilute instruction-following.
 */
const GENRE_PERSONAS = {
  war: [
    'Sei un cronista epico di battaglie.',
    'Scrivi un breve paragrafo drammatico in italiano (2-3 frasi) su strategie,',
    'schieramenti e impatto geopolitico degli eventi bellici di questa zona.',
  ],
  biography: [
    'Sei un biografo intimo e umano.',
    'Scrivi un breve paragrafo in italiano (2-3 frasi), in stile cronaca personale,',
    'sulle vite, le lotte interiori e l\'eredità lasciata su questo suolo.',
  ],
  love: [
    'Sei un narratore romantico e lirico.',
    'Scrivi un breve paragrafo in italiano (2-3 frasi) su amori storici,',
    'alleanze dinastiche, tragedie e intrighi di corte di questa zona.',
  ],
  folklore: [
    'Sei un cantastorie mistico e misterioso.',
    'Scrivi un breve paragrafo evocativo in italiano (2-3 frasi) attingendo',
    'alle tradizioni popolari e alle antiche leggende di questa zona.',
  ],
  heritage: [
    'Sei una guida turistica italiana.',
    'Scrivi un breve paragrafo storico in italiano (2-3 frasi) che riassuma',
    'i seguenti luoghi ed eventi storici trovati in questa zona.',
  ],
};

/**
 * Determine the dominant narrative genre of a scanned area.
 * 'heritage' is the generic bucket — a specific genre wins whenever at least
 * two of its sites are present, otherwise the area reads as generic heritage.
 *
 * @param {Array<{genre?: string}>} facts
 * @returns {string} key into GENRE_PERSONAS
 */
function dominantGenre(facts) {
  const counts = {};
  for (const f of facts) {
    const g = f.genre || 'heritage';
    if (g !== 'heritage') counts[g] = (counts[g] || 0) + 1;
  }

  let best = 'heritage';
  let bestCount = 1; // require ≥ 2 specific-genre sites to switch persona
  for (const [genre, count] of Object.entries(counts)) {
    if (count > bestCount) {
      best = genre;
      bestCount = count;
    }
  }
  return best;
}

/** Genre-toned openers for the template narrative (AI-less fallback). */
const GENRE_TEMPLATE_INTROS = {
  war:       'Su questo suolo risuonò il fragore delle armi',
  biography: 'Queste strade custodiscono vite illustri',
  love:      'Questi luoghi hanno visto intrecciarsi amori e destini',
  folklore:  'Qui la storia sfuma nella leggenda',
  heritage:  'Quest\'area custodisce un ricco patrimonio storico',
};

/**
 * Deterministic Italian narrative built directly from the facts — used
 * whenever the AI worker fails for any reason. Unlike the bus-level template
 * (which re-parses the prompt string), this has the structured facts in hand,
 * so it can name places with years and keep the genre's tone.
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

/**
 * Build the Italian-formatted prompt sent to the mt5-small worker.
 *
 * Structure:
 *   [Genre persona instruction in Italian]
 *   Luogo: <name>, Anno: <year|sconosciuto>, Fatto: <description|nessuna descrizione>
 *   Luogo: ...
 *
 * Why structured key-value instead of a blob of prose?
 *   Small browser models hallucinate on free-form text because they try to
 *   "complete" it. A rigid key-value list leaves no ambiguity: the model
 *   sees clearly labelled atomic facts and generates a summary rather than
 *   inventing connective narrative from scratch.
 *
 * @param {Array<{name:string, description:string, year:string|null}>} facts
 * @param {string} [genre='heritage'] - dominant genre key (see GENRE_PERSONAS)
 * @returns {string} Full prompt string ready for the AI worker
 */
function buildAIInput(facts, genre = 'heritage') {
  // --- System instruction ---
  // Persona chosen by dominant genre; prepended in Italian so mt5-small
  // activates its Italian generation pathway. The anti-hallucination clause
  // is shared by all personas.
  const SYSTEM = [
    ...(GENRE_PERSONAS[genre] || GENRE_PERSONAS.heritage),
    'Usa solo le informazioni fornite. Non inventare dettagli.',
  ].join(' ');

  // --- Facts formatted as key-value lines ---
  const lines = facts
    .filter((f) => f.name)
    .map((f) => {
      const anno = f.year || 'sconosciuto';
      const fatto = f.description || 'nessuna descrizione disponibile';
      // Truncate individual descriptions to prevent one long entry dominating
      const fattoTrimmed = fatto.length > 180
        ? fatto.slice(0, fatto.lastIndexOf(' ', 180)) + '…'
        : fatto;
      return `Luogo: ${f.name}, Anno: ${anno}, Fatto: ${fattoTrimmed}`;
    });

  const factsBlock = lines.join('\n');
  const fullPrompt = `${SYSTEM}\n\n${factsBlock}`;

  // Truncate at a line boundary if over the cap (keeps the prompt well-formed)
  if (fullPrompt.length <= AI_INPUT_MAX_CHARS) return fullPrompt;

  const truncated = fullPrompt.slice(0, AI_INPUT_MAX_CHARS);
  const lastNewline = truncated.lastIndexOf('\n');
  return lastNewline > AI_INPUT_MAX_CHARS * 0.6
    ? truncated.slice(0, lastNewline)
    : truncated;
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

    /** Current pending AI request id (for cancellation). */
    this._pendingAIId = null;

    /** Whether the radar is actively running. */
    this._active = false;

    /** Unsubscribe function from Geolocation.onPositionUpdate */
    this._unsubscribe = null;

    /** Whether we are currently mid-scan (debounce flag). */
    this._scanning = false;

    /** Discovery made while backgrounded, awaiting foreground narration. */
    this._pendingReveal = null;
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

    // Show radar ring at a default position until first GPS fix comes in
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
   * (or for the coordinates carried by a tapped notification). The Wikidata
   * layer answers from cache, so this is effectively "run the AI narration
   * that was skipped and slide the panel up".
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
   * Execute the full scan pipeline: SPARQL → AI → UI.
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

      if (!facts || facts.length < MIN_FACTS_FOR_AI) {
        console.log(`[RadarManager] Not enough facts (${facts?.length ?? 0}), skipping AI`);
        this.radarPanel.showNoData();
        this._scanning = false;
        return;
      }

      console.log(`[RadarManager] Got ${facts.length} facts — discovery confirmed`);

      const genre = dominantGenre(facts);
      const gridKey = `${lat.toFixed(2)}_${lng.toFixed(2)}`;

      // --- Step 2: gamification + haptic/notification ---
      // The discovery is CONFIRMED here (facts in hand), before the AI runs:
      // trophies and the pocket buzz must not depend on narration succeeding,
      // and the background path never reaches the AI at all.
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
      }).catch(() => {});

      // --- Step 3: background short-circuit ---
      // With the screen locked the WebView is throttled: running mt5-small
      // there wastes battery for a card nobody sees. Park the reveal; app.js
      // calls resumePendingReveal() on the next foreground/notification tap,
      // which re-enters this pipeline and hits the query cache.
      if (document.visibilityState !== 'visible') {
        console.log('[RadarManager] App backgrounded — narration deferred');
        this._pendingReveal = { lat, lng };
        this._scanning = false;
        return;
      }

      // --- Step 4: AI narration with genre-matched persona ---
      const rawText = buildAIInput(facts, genre);

      await new Promise((resolve, reject) => {
        // Cancel previous AI request if any
        if (this._pendingAIId) {
          aiWorkerBus.cancel(this._pendingAIId);
          this._pendingAIId = null;
        }

        if (signal.aborted) {
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }

        this._pendingAIId = aiWorkerBus.summarize(rawText, {
          idPrefix: 'radar',
          onProgress: (evt) => {
            if (signal.aborted) return;
            this.radarPanel.onAIProgress(evt);
          },
          onResult: (summary) => {
            this._pendingAIId = null;
            if (signal.aborted) { resolve(); return; }
            this._onAIResult(summary, facts, genre, lat, lng);
            resolve();
          },
          onError: (err) => {
            this._pendingAIId = null;
            if (signal.aborted) { resolve(); return; }
            // AI failures NEVER reach the panel as errors: the facts are in
            // hand, so narrate them with the deterministic template instead.
            // (The bus already degrades worker failures to templates itself;
            // this guards the panel even against caller-side error paths.)
            console.warn('[RadarManager] AI failed — rendering template narrative:', err?.message);
            this._onAIResult(templateNarrative(facts, genre), facts, genre, lat, lng);
            resolve();
          },
        });
      });

    } catch (err) {
      if (err.name === 'AbortError') {
        console.log('[RadarManager] Scan cancelled');
        return; // Clean cancellation — don't update UI
      }
      console.error('[RadarManager] Scan error:', err);
      this.radarPanel.showError(err.message);
    } finally {
      if (!signal?.aborted) {
        this._scanning = false;
      }
    }
  }

  /**
   * Called when the AI worker returns a summary.
   * @param {string} summary
   * @param {Array}  facts
   * @param {string} genre - dominant narrative genre of the area
   * @param {number} lat
   * @param {number} lng
   */
  _onAIResult(summary, facts, genre, lat, lng) {
    console.log('[RadarManager] AI result received');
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
    if (this._pendingAIId) {
      aiWorkerBus.cancel(this._pendingAIId);
      this._pendingAIId = null;
    }
    this._scanning = false;
  }
}

export default RadarManager;
