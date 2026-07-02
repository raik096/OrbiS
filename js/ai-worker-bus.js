/**
 * OrbiS — AI Worker Bus
 *
 * A singleton wrapper around ai-worker.js. Both POIManager and RadarManager
 * import THIS module — never instantiate Workers themselves — so the mt5-small
 * model is downloaded and compiled once, shared across both call sites.
 *
 * Android WebView resilience:
 *   If the WASM runtime emits 'model_oom' (OOM on low-end devices), the bus
 *   permanently enters FALLBACK MODE. In this mode all summarize() calls are
 *   resolved synchronously with a template-based Italian summary built from
 *   the raw text, rather than AI-generated prose. The user sees content —
 *   never a blank card or a crash.
 *
 * Capacitor / Vite path compatibility:
 *   `new URL('./workers/ai-worker.js', import.meta.url)` is the only Worker
 *   instantiation pattern that Vite correctly resolves to a bundled URL in
 *   both the dev server AND the Capacitor production build
 *   (capacitor://localhost/assets/ai-worker-<hash>.js).
 *   DO NOT use string literals like new Worker('/js/workers/ai-worker.js')
 *   — those will 404 inside the native WebView.
 */

let _worker = null;

/** Map of pending request id → { onResult, onError, onProgress } */
const _pending = new Map();

/** Monotonically increasing request counter */
let _seq = 0;

/**
 * OOM fallback flag.
 * Once set to true (on 'model_oom' event), all future summarize() calls
 * bypass the worker and return a template summary immediately.
 */
let _oomFallbackActive = false;

// ---------------------------------------------------------------------------
// Template fallback (activated on WebAssembly OOM)
// ---------------------------------------------------------------------------

/**
 * Extract a human-readable area name from the structured Italian prompt.
 * The prompt format is:
 *   "Sei una guida turistica italiana...\n\nLuogo: X, Anno: Y, Fatto: Z\n..."
 *
 * We pull the first "Luogo:" value as the anchor for the fallback sentence.
 *
 * @param {string} text - Raw prompt text
 * @returns {string} Fallback summary in Italian
 */
function _templateFallback(text) {
  // Try to extract first Luogo: value for a more specific message
  const luogoMatch = text.match(/Luogo:\s*([^,\n]+)/);
  const primoluogo = luogoMatch ? luogoMatch[1].trim() : null;

  // Try to count how many Luogo: entries we have
  const count = (text.match(/Luogo:/g) || []).length;

  if (primoluogo && count > 1) {
    return `Quest'area custodisce ${count} luoghi di interesse storico, tra cui ${primoluogo}. Esplora i dettagli per scoprire la ricca storia di questa zona.`;
  }
  if (primoluogo) {
    return `Quest'area include ${primoluogo}, un luogo di interesse storico e culturale. Esplora i dettagli per saperne di più.`;
  }
  return 'Quest\'area presenta luoghi di interesse storico. L\'AI non è disponibile su questo dispositivo, ma puoi esplorare i dettagli di ogni luogo individualmente.';
}

// ---------------------------------------------------------------------------
// Worker lifecycle
// ---------------------------------------------------------------------------

function _getWorker() {
  if (_worker) return _worker;

  // Vite bundled worker — ES module format (see vite.config.js worker.format:'es').
  // This URL is correctly rewritten by Vite for both dev (http://localhost) and
  // Capacitor production builds (capacitor://localhost/assets/ai-worker-*.js).
  _worker = new Worker(new URL('./workers/ai-worker.js', import.meta.url), {
    type: 'module',
  });

  _worker.addEventListener('message', (event) => {
    const { type, id, summary, message, status, progress, file, model } =
      event.data || {};

    // ---------- Progress / model lifecycle ----------
    if (type === 'progress' || type === 'model_ready' || type === 'model_error') {
      for (const handlers of _pending.values()) {
        handlers.onProgress?.({ type, status, progress, file, model, message });
      }
      return;
    }

    // ---------- Android OOM — activate template fallback permanently ----------
    if (type === 'model_oom') {
      console.warn('[AIWorkerBus] WebAssembly OOM detected. Activating template fallback for all pending and future requests.');
      _oomFallbackActive = true;

      // Resolve all currently pending requests with template summaries
      for (const [pendingId, handlers] of _pending) {
        // We don't have the original text here, so use the generic fallback
        const fallbackSummary = 'Quest\'area presenta luoghi di interesse storico. Esplora i dettagli per saperne di più.';
        handlers.onResult(fallbackSummary);
        _pending.delete(pendingId);
      }

      // Notify progress listeners so the UI can show a warning if desired
      for (const handlers of _pending.values()) {
        handlers.onProgress?.({ type: 'model_oom', message });
      }
      return;
    }

    // ---------- Per-request result / error ----------
    const handlers = _pending.get(id);
    if (!handlers) return;

    _pending.delete(id);

    if (type === 'result') {
      handlers.onResult(summary);
    } else if (type === 'error') {
      handlers.onError(new Error(message || 'AI worker error'));
    }
  });

  _worker.addEventListener('error', (err) => {
    console.error('[AIWorkerBus] Worker crashed:', err.message);
    // Broadcast fatal crash to all pending callers.
    for (const [pendingId, handlers] of _pending) {
      handlers.onError(new Error('AI worker crashed: ' + (err.message || 'unknown')));
      _pending.delete(pendingId);
    }
    // Allow recreation on next call.
    _worker = null;
  });

  return _worker;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

const aiWorkerBus = {
  /**
   * Send a summarize request to the worker.
   *
   * If the WebAssembly OOM fallback is active, the request is resolved
   * synchronously with a template summary — no worker communication needed.
   *
   * @param {string} text - Raw text to summarize
   * @param {Object} handlers
   * @param {(summary: string) => void} handlers.onResult
   * @param {(err: Error) => void}      handlers.onError
   * @param {(evt: Object) => void}     [handlers.onProgress]
   * @param {string}                    [handlers.idPrefix]  - Namespacing prefix
   * @returns {string} request id (pass to cancel())
   */
  summarize(text, { onResult, onError, onProgress, idPrefix = 'req' } = {}) {
    const id = `${idPrefix}-${++_seq}`;

    // Fast-path: OOM fallback mode — resolve immediately, skip worker
    if (_oomFallbackActive) {
      const fallback = _templateFallback(text || '');
      // Use queueMicrotask so callers always get an async response
      queueMicrotask(() => (onResult || (() => {}))(fallback));
      return id;
    }

    _pending.set(id, {
      onResult: onResult || (() => {}),
      onError: onError || console.error,
      onProgress,
      // Store text so OOM broadcast can generate per-request fallbacks in future
      _text: text,
    });

    _getWorker().postMessage({ type: 'summarize', id, text });
    return id;
  },

  /**
   * Cancel a pending request (removes handlers so result is silently dropped).
   * @param {string} id
   */
  cancel(id) {
    _pending.delete(id);
  },

  /**
   * Returns true if the worker has been instantiated at least once.
   */
  isActive() {
    return _worker !== null;
  },

  /**
   * Returns true if the WebAssembly OOM fallback is currently active.
   * Useful for showing a UI notice like "AI simplified mode".
   */
  isOOMFallbackActive() {
    return _oomFallbackActive;
  },
};

export default aiWorkerBus;
