/**
 * OrbiS — Device Capability Gate
 *
 * First-run "Controllo del dispositivo": an EMPIRICAL probe (real canary
 * inference — see gate-config.js) decides whether this phone can run the
 * historical AI on-device.
 *
 * Verdicts (thresholds in gate-config.js, the ONLY tuning point):
 *   pass — estimated full-model warm narration ≤ PASS_MAX_FULL_S, no crash
 *   warn — between PASS and WARN limits; user may proceed knowingly
 *   fail — slower than WARN limit, OOM, or worker crash → Modalità Archivio
 *          (degraded: pre-generated packs + Wikidata descriptions only —
 *          which is exactly today's default narration flow, so the app is
 *          fully functional, never a dead end)
 *
 * Persistence rules (storage.js):
 *   - DECISIVE outcomes persist: completed probe, OOM, worker crash.
 *   - INDECISIVE ones don't: network failure / timeout before any generation
 *     completed says nothing about the DEVICE — the app runs this session in
 *     degraded mode and the gate re-runs on next launch.
 *
 * Dev trigger: __orbis_debug.deviceGate.reset() (also in the DEV panel).
 */

import storage from '../storage.js';
import profileManager from '../profile-manager.js';
import { GATE_CONFIG, GATE_STORAGE_KEY } from './gate-config.js';

const SCHEMA_VERSION = 1;

function _isValidRecord(r) {
  return r && typeof r === 'object' && r.version === SCHEMA_VERSION &&
    ['pass', 'warn', 'fail'].includes(r.verdict);
}

/**
 * Map probe output to a verdict + human-readable metrics.
 * @param {{loadMs:number, cold:Object, warm:Object}} probe
 */
function computeVerdict(probe) {
  const estimatedFullS = +((probe.warm.ms / 1000) * GATE_CONFIG.CANARY_TO_FULL_SCALE).toFixed(1);
  let verdict = 'fail';
  if (estimatedFullS <= GATE_CONFIG.PASS_MAX_FULL_S) verdict = 'pass';
  else if (estimatedFullS <= GATE_CONFIG.WARN_MAX_FULL_S) verdict = 'warn';

  return {
    verdict,
    metrics: {
      canaryWarmS: +(probe.warm.ms / 1000).toFixed(1),
      canaryTokensPerSec: probe.warm.tokensPerSec,
      estimatedFullS,
      loadS: +(probe.loadMs / 1000).toFixed(1),
      deviceMemoryGB: navigator.deviceMemory ?? null,
      hardwareConcurrency: navigator.hardwareConcurrency ?? null,
    },
  };
}

class DeviceGate {
  constructor() {
    this._record = null;
    this._worker = null;
  }

  /** Current verdict ('pass'|'warn'|'fail') or null before ensureVerdict(). */
  getVerdict() {
    return this._record?.verdict ?? null;
  }

  /** True when the app must not attempt on-device generation. */
  isDegraded() {
    return !this._record || this._record.verdict === 'fail' ||
      (this._record.verdict === 'warn' && !this._record.acceptedWarn);
  }

  /**
   * Resolve the gate: load a persisted verdict, or run the probe UI.
   * Resolves when the user may enter the app. Never rejects.
   * @returns {Promise<{verdict:string, fromCache:boolean}>}
   */
  async ensureVerdict() {
    const stored = await storage.get(GATE_STORAGE_KEY, { validate: _isValidRecord });
    if (stored) {
      this._record = stored;
      await this._applyToProfile();
      return { verdict: stored.verdict, fromCache: true };
    }

    // First launch (or reset): interactive gate screen drives the probe.
    const { default: GateScreen } = await import('../ui/gate-screen.js');
    const screen = new GateScreen({
      config: GATE_CONFIG,
      runProbe: (onProgress) => this._runProbe(onProgress),
    });

    const outcome = await screen.run(); // {verdict, metrics, decisive, acceptedWarn}

    this._record = {
      version: SCHEMA_VERSION,
      verdict: outcome.verdict,
      acceptedWarn: !!outcome.acceptedWarn,
      metrics: outcome.metrics || null,
      decidedAt: new Date().toISOString(),
    };

    if (outcome.decisive) {
      await storage.set(GATE_STORAGE_KEY, this._record);
    } // indecisive (network/timeout) → session-only; re-probe next launch

    await this._applyToProfile();
    return { verdict: this._record.verdict, fromCache: false };
  }

  /** Dev helper: forget the verdict so the gate runs again next launch. */
  async reset() {
    await storage.remove(GATE_STORAGE_KEY);
    this._record = null;
    console.log('[DeviceGate] Verdict cleared — gate will re-run on reload');
  }

  async _applyToProfile() {
    // Recorded for future flows (model download consent, predictive
    // generation). NOTE: nothing consumes 'pass' yet — narration ships from
    // pre-generated packs for every verdict until the download flow lands.
    await profileManager.setConfig('aiMode', this.isDegraded() ? 'degraded' : 'full');
    await profileManager.setConfig('gateVerdict', this._record?.verdict ?? null);
  }

  /**
   * Drive probe-worker.js once, with the hard timeout from config.
   * Resolves {ok, probe} or {ok:false, kind, message, decisive}.
   * Never rejects; never leaks a raw error.
   */
  _runProbe(onProgress) {
    return new Promise((resolve) => {
      let anyGeneration = false;
      let settled = false;

      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { this._worker?.terminate(); } catch (_) { /* gone */ }
        this._worker = null;
        resolve(result);
      };

      const timer = setTimeout(() => {
        // Timeout before any generation ⇒ says nothing about the device
        // (slow network, huge cold download) ⇒ indecisive.
        finish({ ok: false, kind: 'TIMEOUT', decisive: anyGeneration,
                 message: 'Probe timeout' });
      }, GATE_CONFIG.PROBE_TIMEOUT_MS);

      try {
        this._worker = new Worker(
          new URL('../workers/probe-worker.js', import.meta.url),
          { type: 'module' },
        );
      } catch (err) {
        finish({ ok: false, kind: 'ERROR', decisive: true, message: err?.message });
        return;
      }

      this._worker.addEventListener('message', (e) => {
        const msg = e.data || {};
        if (msg.type === 'progress' || msg.type === 'stage') {
          if (msg.stage === 'gen-cold') anyGeneration = true;
          onProgress?.(msg);
          return;
        }
        if (msg.type === 'done') finish({ ok: true, probe: msg });
        if (msg.type === 'fail') {
          finish({
            ok: false,
            kind: msg.kind,
            message: msg.message,
            // OOM / runtime errors ARE facts about the device; pure network
            // problems are not.
            decisive: msg.kind !== 'NETWORK',
          });
        }
      });

      // Uncaught worker crash (module eval, wasm init, …) = decisive FAIL.
      this._worker.addEventListener('error', (e) => {
        e.preventDefault?.();
        finish({ ok: false, kind: 'CRASH', decisive: true,
                 message: e.message || 'worker crash' });
      });

      this._worker.postMessage({
        cmd: 'probe',
        model: GATE_CONFIG.CANARY_MODEL,
        dtype: GATE_CONFIG.CANARY_DTYPE,
        maxNewTokens: GATE_CONFIG.PROBE_MAX_NEW_TOKENS,
      });
    });
  }
}

export { computeVerdict };

/** App-wide singleton. */
const deviceGate = new DeviceGate();
export default deviceGate;
