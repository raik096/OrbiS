/**
 * OrbiS — Narration Engine (on-device generation orchestrator)
 *
 * Runs ONLY on devices whose capability-gate verdict is PASS (or WARN the
 * user accepted). For everyone else — Modalità Archivio — every method here
 * is an inert no-op: no model download, no worker, no battery cost.
 *
 * Responsibilities:
 *   PHASE 1  model preload with real progress; per-place generation queue,
 *            closest-first; results validated, cached by Q-id (durable,
 *            forever — a place is generated once per device), and pushed to
 *            subscribers so the UI swaps description → narration live.
 *   PHASE 2  predictive generation around the user's PREDICTED position
 *            (heading + speed from recent fixes), strictly bounded, with
 *            direction-abandon cancellation and per-Q-id dedupe.
 *   PHASE 3  every generation passes narration-validator.js before being
 *            shown or cached; rejects fall back silently (no cache → retry
 *            possible later).
 *   PHASE 4  power policy: generation halts when hidden/screen-off (the
 *            background geolocation keeps tracking position, but the model
 *            NEVER runs in background), pauses on low battery, respects the
 *            user's "Narrazione AI in anticipo" and "Risparmio energetico"
 *            settings, and only bursts on significant movement (the existing
 *            100 m gate is upstream in radar-manager).
 */

import aiWorkerBus from './ai-worker-bus.js';
import storage from './storage.js';
import profileManager from './profile-manager.js';
import deviceGate from './gate/device-gate.js';
import { fetchGhostsOfHistory } from './api/wikidata-radar.js';
import { systemPromptFor, userPromptFor } from './narration-prompts.js';
import { validateNarration } from './narration-validator.js';
import { haversineDistance, bearing } from './geo-math.js';

/** Durable per-Q-id cache for on-device generations (no TTL — history is static). */
const GEN_CACHE_PREFIX = 'gennarr_';

/** Hard bound on queued generations (both reactive and predictive). */
const MAX_QUEUE = 8;

/** Predictive scan: ring radius around the predicted point. */
const PREDICT_RADIUS_KM = 0.5;

/** Project this many seconds of travel ahead (clamped below). */
const PREDICT_HORIZON_S = 120;
const PREDICT_MIN_M = 120;
const PREDICT_MAX_M = 500;

/** Re-trigger predictive work only after moving this far. */
const PREDICT_RETRIGGER_M = 100;

/** Abandon the predictive queue when heading changes more than this. */
const HEADING_ABANDON_DEG = 90;

/** Pause generation below this battery level unless charging. */
const BATTERY_FLOOR = 0.2;

class NarrationEngine {
  constructor() {
    this._initialized = false;
    this._sessionDisabled = false;   // model download failed this session
    this._modelReady = false;

    /** FIFO of {fact, predictive, headingDeg} waiting for the worker. */
    this._queue = [];
    this._queuedQids = new Set();
    this._pumping = false;
    /** Current in-flight request: {id, qid, predictive} or null. */
    this._inflight = null;

    /** @type {Set<(qid: string, text: string) => void>} */
    this._readyListeners = new Set();

    // Power state
    this._battery = null;
    this._hidden = typeof document !== 'undefined' && document.visibilityState !== 'visible';

    // Movement prediction state
    this._fixes = [];                // recent {lat, lon, t}
    this._lastPredictTrigger = null; // {lat, lon}
    this._queueHeading = null;       // heading the predictive queue was built for
    this._predictAbort = null;       // AbortController for predictive wikidata fetch
  }

  // ==========================================================================
  // Lifecycle & policy
  // ==========================================================================

  /** Wire power listeners and the bus switch. Safe to call once at boot. */
  init() {
    if (this._initialized) return;
    this._initialized = true;

    if (this.allowedByGate()) {
      aiWorkerBus.setEnabled(true);
    }

    document.addEventListener('visibilitychange', () => {
      this._hidden = document.visibilityState !== 'visible';
      if (this._hidden) {
        // PHASE 4.1 — screen off / backgrounded: stop EVERYTHING now.
        // Position tracking continues elsewhere; the model must not.
        this._abortInflight('hidden');
        console.log('[NarrationEngine] Hidden — generation halted');
      } else {
        this._pump(); // resume queued work when visible again
      }
    });

    // Battery signal (Chromium WebView exposes it; degrade silently if not).
    navigator.getBattery?.().then((b) => {
      this._battery = b;
      const recheck = () => { if (this._powerOK()) this._pump(); };
      b.addEventListener('levelchange', recheck);
      b.addEventListener('chargingchange', recheck);
    }).catch(() => { /* API absent — no battery policy possible */ });
  }

  /** Gate + session verdict: may this device EVER generate? */
  allowedByGate() {
    return !deviceGate.isDegraded() && !this._sessionDisabled;
  }

  /** Momentary power/settings policy: may we generate RIGHT NOW? */
  _powerOK() {
    if (this._hidden) return false;                                   // 4.1
    if (profileManager.getConfig('lowPower', false)) return false;    // 4.4
    if (this._battery && !this._battery.charging &&
        this._battery.level < BATTERY_FLOOR) return false;            // 4.2
    return true;
  }

  _predictiveEnabled() {
    return profileManager.getConfig('aiPreload', true) !== false;     // 4.4
  }

  /** Full check used before touching the worker. */
  canGenerate() {
    return this.allowedByGate() && this._powerOK() && !aiWorkerBus.isFallbackActive?.();
  }

  // ==========================================================================
  // PHASE 1 — model preload
  // ==========================================================================

  /**
   * Ensure the full model is available, reporting REAL progress events.
   * Resolves true when ready; false when unavailable (failure flips the
   * session into Archivio — the gate verdict itself is NOT changed).
   * @param {(evt: {type, file?, progress?}) => void} [onProgress]
   */
  async ensureModel(onProgress) {
    if (!this.allowedByGate()) return false;
    if (this._modelReady) return true;

    aiWorkerBus.setEnabled(true);
    try {
      await aiWorkerBus.preloadModel(onProgress);
      this._modelReady = true;
      return true;
    } catch (err) {
      console.warn('[NarrationEngine] Model unavailable — session degrades to Archivio:', err?.message);
      this._sessionDisabled = true; // session-only; gate verdict untouched
      return false;
    }
  }

  /** Retry after a failed download (welcome screen "Riprova"). */
  retryModel(onProgress) {
    this._sessionDisabled = false;
    return this.ensureModel(onProgress);
  }

  // ==========================================================================
  // Cache & subscriptions
  // ==========================================================================

  /** Durable per-Q-id lookup for the radar cascade. Null on miss. */
  async getCached(qid) {
    if (!qid) return null;
    const entry = await storage.get(GEN_CACHE_PREFIX + qid, {
      validate: (e) => e && typeof e.text === 'string',
    });
    return entry?.text ?? null;
  }

  /** Subscribe to freshly generated (validated) narrations. */
  onReady(listener) {
    this._readyListeners.add(listener);
    return () => this._readyListeners.delete(listener);
  }

  // ==========================================================================
  // PHASE 1/2 — the generation queue
  // ==========================================================================

  /**
   * Queue narration generation for a set of discovered places,
   * closest-first from `center`. Dedupes against the shipped pack (caller
   * passes covered Q-ids), the durable per-Q-id cache, and the queue itself.
   *
   * @param {Array}  facts - radar facts ({qid, name, description, year, genre, lat, lng})
   * @param {{lat:number, lng:number}} center
   * @param {Object} [opts]
   * @param {Set<string>} [opts.skipQids] - Q-ids already covered (e.g. by the pack)
   * @param {boolean} [opts.predictive=false]
   * @param {number}  [opts.headingDeg] - heading the predictive batch targets
   */
  async queueForFacts(facts, center, { skipQids = new Set(), predictive = false, headingDeg = null } = {}) {
    if (!this.allowedByGate()) return 0;
    if (predictive && !this._predictiveEnabled()) return 0;

    const candidates = [...facts]
      .filter((f) => f?.qid && f?.name && !skipQids.has(f.qid) && !this._queuedQids.has(f.qid)
        && this._inflight?.qid !== f.qid)
      .sort((a, b) => {
        const da = (a.lat != null) ? haversineDistance(center.lat, center.lng, a.lat, a.lng) : Infinity;
        const db = (b.lat != null) ? haversineDistance(center.lat, center.lng, b.lat, b.lng) : Infinity;
        return da - db;
      });

    let queued = 0;
    for (const fact of candidates) {
      if (this._queue.length >= MAX_QUEUE) break;
      if (await this.getCached(fact.qid)) continue; // generated once per device, ever
      this._queue.push({ fact, predictive, headingDeg });
      this._queuedQids.add(fact.qid);
      queued++;
    }

    if (predictive && headingDeg != null) this._queueHeading = headingDeg;
    if (queued) {
      console.log(`[NarrationEngine] Queued ${queued} generation(s)${predictive ? ' (predictive)' : ''}`);
      this._pump();
    }
    return queued;
  }

  /** Drop all predictive work (direction abandoned / settings change). */
  cancelPredictive(reason = 'cancelled') {
    const before = this._queue.length;
    this._queue = this._queue.filter((item) => {
      if (!item.predictive) return true;
      this._queuedQids.delete(item.fact.qid);
      return false;
    });
    if (this._inflight?.predictive) this._abortInflight(reason);
    this._predictAbort?.abort();
    this._queueHeading = null;
    if (before !== this._queue.length) {
      console.log(`[NarrationEngine] Predictive queue cancelled (${reason})`);
    }
  }

  _abortInflight(reason) {
    if (!this._inflight) return;
    aiWorkerBus.cancel(this._inflight.id); // cooperative interrupt in-worker
    this._queuedQids.delete(this._inflight.qid);
    console.log(`[NarrationEngine] In-flight generation aborted (${reason})`);
    this._inflight = null;
    this._pumping = false;
  }

  /** Sequential pump: one generation at a time, policy-checked per burst. */
  async _pump() {
    if (this._pumping || this._inflight) return;
    if (!this.canGenerate()) return;
    const item = this._queue.shift();
    if (!item) return;

    this._pumping = true;
    const { fact } = item;

    const id = aiWorkerBus.summarize(userPromptFor(fact), {
      system: systemPromptFor(fact.genre || 'heritage'),
      idPrefix: 'engine',
      onResult: async (text, meta) => {
        this._inflight = null;
        this._pumping = false;
        this._queuedQids.delete(fact.qid);

        // Bus templates are fallbacks, not narrations: don't cache, don't emit.
        if (!meta || meta.template !== false) { this._pump(); return; }

        // PHASE 3 — the automatic reviewer.
        const verdict = validateNarration(text, fact);
        if (!verdict.ok) {
          console.warn(`[NarrationEngine] Validator REJECTED ${fact.qid} (${verdict.reasons.join(', ')}) — not cached`);
          this._pump();
          return;
        }

        await storage.set(GEN_CACHE_PREFIX + fact.qid, {
          text, genre: fact.genre, generatedAt: new Date().toISOString(),
        });
        for (const l of this._readyListeners) {
          try { l(fact.qid, text); } catch (err) { console.error('[NarrationEngine] listener failed:', err); }
        }
        this._pump();
      },
      onError: () => {
        this._inflight = null;
        this._pumping = false;
        this._queuedQids.delete(fact.qid);
        this._pump();
      },
    });

    this._inflight = { id, qid: fact.qid, predictive: item.predictive };
  }

  // ==========================================================================
  // PHASE 2 — movement prediction
  // ==========================================================================

  /**
   * Feed every GPS fix here (radar-manager forwards them). Estimates heading
   * and speed from the recent track; when the user commits to a direction,
   * fetches the Wikidata ring around the PREDICTED point and queues
   * narrations closest-to-prediction-first. Turning around (> 90°) cancels
   * the now-useless queue.
   * @param {{lat:number, lon:number}} pos
   */
  async notifyPosition(pos) {
    if (!this.allowedByGate() || !this._predictiveEnabled()) return;

    const now = Date.now();
    this._fixes.push({ lat: pos.lat, lon: pos.lon, t: now });
    if (this._fixes.length > 4) this._fixes.shift();
    if (this._fixes.length < 2) return;

    const a = this._fixes[0];
    const b = this._fixes[this._fixes.length - 1];
    const dtS = (b.t - a.t) / 1000;
    if (dtS < 5) return;

    const distM = haversineDistance(a.lat, a.lon, b.lat, b.lon);
    const speedMS = distM / dtS;
    if (speedMS < 0.5) return; // standing still — nothing to predict

    const headingDeg = bearing(a.lat, a.lon, b.lat, b.lon);

    // Direction abandoned → drop the stale queue (PHASE 2.2).
    if (this._queueHeading != null) {
      const delta = Math.abs(((headingDeg - this._queueHeading + 540) % 360) - 180);
      if (delta > HEADING_ABANDON_DEG) this.cancelPredictive('heading changed');
    }

    // Re-trigger only after meaningful further movement.
    if (this._lastPredictTrigger &&
        haversineDistance(this._lastPredictTrigger.lat, this._lastPredictTrigger.lon, b.lat, b.lon) < PREDICT_RETRIGGER_M) {
      return;
    }
    this._lastPredictTrigger = { lat: b.lat, lon: b.lon };

    // Project the point the walker is heading toward.
    const aheadM = Math.min(PREDICT_MAX_M, Math.max(PREDICT_MIN_M, speedMS * PREDICT_HORIZON_S));
    const rad = (headingDeg * Math.PI) / 180;
    const dLat = (aheadM * Math.cos(rad)) / 111320;
    const dLon = (aheadM * Math.sin(rad)) / (111320 * Math.cos((b.lat * Math.PI) / 180));
    const target = { lat: b.lat + dLat, lng: b.lon + dLon };

    console.log(`[NarrationEngine] Predicting ${Math.round(aheadM)} m ahead (heading ${Math.round(headingDeg)}°)`);

    this._predictAbort?.abort();
    this._predictAbort = new AbortController();
    try {
      const facts = await fetchGhostsOfHistory(target.lat, target.lng, PREDICT_RADIUS_KM, this._predictAbort.signal);
      await this.queueForFacts(facts, target, { predictive: true, headingDeg });
    } catch (err) {
      if (err?.name !== 'AbortError') console.warn('[NarrationEngine] Predictive fetch failed:', err?.message);
    }
  }
}

/** App-wide singleton. */
const narrationEngine = new NarrationEngine();
export default narrationEngine;
