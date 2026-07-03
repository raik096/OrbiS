/**
 * OrbiS — AI Worker Bus
 *
 * A singleton wrapper around ai-worker.js. Both POIManager and RadarManager
 * import THIS module — never instantiate Workers themselves — so the mt5-small
 * model is downloaded and compiled once, shared across both call sites.
 *
 * Failure contract (the load-bearing part):
 *   A summarize() request NEVER surfaces a worker failure to the caller.
 *   On ANY fatal worker condition —
 *     - uncaught worker crash (module-eval / backend-registration failures
 *       arrive as the Worker 'error' event, e.g. the ONNX UMD interop bug),
 *     - 'model_error' (model download/compile failed),
 *     - 'model_oom'   (WebAssembly out-of-memory on low-end devices),
 *     - per-request 'error' from the worker,
 *   the request resolves with a TEMPLATE summary built from the request's own
 *   input text, and the bus enters permanent fallback mode for the session:
 *   future calls skip the worker entirely. The user always sees content —
 *   never a stack trace, never a blank card. onError is reserved for
 *   programming errors on the caller's side (nothing to summarize, etc.).
 *
 * Capacitor / Vite path compatibility:
 *   `new URL('./workers/ai-worker.js', import.meta.url)` is the only Worker
 *   instantiation pattern that Vite correctly resolves to a bundled URL in
 *   both the dev server AND the Capacitor production build.
 *   DO NOT use string literals like new Worker('/js/workers/ai-worker.js')
 *   — those will 404 inside the native WebView.
 */

let _worker = null;

/** Map of pending request id → { onResult, onError, onProgress, _text } */
const _pending = new Map();

/** Monotonically increasing request counter */
let _seq = 0;

/**
 * Permanent fallback flag — see "Failure contract" above.
 * Once true, all summarize() calls resolve synchronously with a template
 * summary and the worker is never touched again this session.
 */
let _fallbackActive = false;

// ---------------------------------------------------------------------------
// Template fallback
// ---------------------------------------------------------------------------

/**
 * Build a template summary from the ORIGINAL request text.
 *
 * Radar prompts are structured ("… Luogo: X, Anno: Y, Fatto: Z …"), so the
 * discovered places can be listed by name — the panel still shows what was
 * found. POI prompts are plain prose: return the prose itself, cleaned of
 * instruction prefixes, which is exactly the text the popup would show anyway.
 *
 * @param {string} text - Raw prompt text of the request
 * @returns {string} Fallback summary in Italian
 */
function _templateFallback(text) {
  const raw = String(text || '');

  // Radar-structured prompt → enumerate the discovered places.
  const luoghi = [...raw.matchAll(/Luogo:\s*([^,\n]+)/g)].map((m) => m[1].trim());
  if (luoghi.length > 1) {
    const listed = luoghi.slice(0, 3).join(', ');
    const more = luoghi.length > 3 ? ` e altri ${luoghi.length - 3} luoghi` : '';
    return `Quest'area custodisce ${luoghi.length} luoghi storici: ${listed}${more}. Tocca i dettagli per scoprire la storia di ognuno.`;
  }
  if (luoghi.length === 1) {
    return `Quest'area include ${luoghi[0]}, un luogo di interesse storico e culturale. Esplora i dettagli per saperne di più.`;
  }

  // Plain-prose prompt (POI popup) → the cleaned prose is the best fallback.
  const cleaned = raw
    .replace(/^summarize:\s*/i, '')
    .replace(/^Sei un[^.]*\.\s*/g, '')
    .trim();
  if (cleaned) {
    return cleaned.length > 300
      ? cleaned.slice(0, cleaned.lastIndexOf(' ', 300)) + '…'
      : cleaned;
  }

  return "Quest'area presenta luoghi di interesse storico. Esplora i dettagli di ogni luogo individualmente.";
}

/**
 * Enter permanent fallback mode and resolve every pending request with a
 * template summary built from its own stored input text.
 * @param {string} reason - logged once for diagnosis
 */
function _activateFallback(reason) {
  if (!_fallbackActive) {
    console.warn(`[AIWorkerBus] AI unavailable (${reason}). Template fallback active for this session.`);
    _fallbackActive = true;
  }

  for (const [pendingId, handlers] of _pending) {
    _pending.delete(pendingId);
    try {
      handlers.onResult(_templateFallback(handlers._text));
    } catch (err) {
      console.error('[AIWorkerBus] Fallback handler failed:', err);
    }
  }

  // The worker is unusable — release it. No retry loop: repeated re-inits of
  // a broken runtime just burn battery.
  if (_worker) {
    try { _worker.terminate(); } catch (_) { /* already dead */ }
    _worker = null;
  }
}

// ---------------------------------------------------------------------------
// Worker lifecycle
// ---------------------------------------------------------------------------

function _getWorker() {
  if (_worker) return _worker;

  // Vite bundled worker — ES module format (see vite.config.js worker.format:'es').
  _worker = new Worker(new URL('./workers/ai-worker.js', import.meta.url), {
    type: 'module',
  });

  _worker.addEventListener('message', (event) => {
    const { type, id, summary, message, status, progress, file, model } =
      event.data || {};

    // ---------- Progress / lifecycle broadcast ----------
    if (type === 'progress' || type === 'model_ready') {
      for (const handlers of _pending.values()) {
        handlers.onProgress?.({ type, status, progress, file, model, message });
      }
      return;
    }

    // ---------- Fatal model conditions → permanent template fallback ----------
    if (type === 'model_error' || type === 'model_oom') {
      // Let listeners know (e.g. to show an "AI semplificata" notice) BEFORE
      // resolving them with templates.
      for (const handlers of _pending.values()) {
        handlers.onProgress?.({ type, message });
      }
      _activateFallback(type === 'model_oom' ? 'WebAssembly OOM' : `model load failed: ${message}`);
      return;
    }

    // ---------- Per-request result / error ----------
    const handlers = _pending.get(id);
    if (!handlers) return;

    _pending.delete(id);

    if (type === 'result') {
      handlers.onResult(summary);
    } else if (type === 'error') {
      // A worker-side failure for this request: honour the failure contract —
      // template, not error. (Model-level causes will also have flipped the
      // fallback flag via model_error/model_oom above.)
      console.warn('[AIWorkerBus] Worker request failed, using template:', message);
      handlers.onResult(_templateFallback(handlers._text));
    }
  });

  // Uncaught exceptions in the worker — INCLUDING module-evaluation failures
  // like the onnxruntime backend-registration crash — land here, not in any
  // try/catch inside the worker. This is the path the raw TypeError used to
  // leak through; now it degrades to templates like every other failure.
  _worker.addEventListener('error', (err) => {
    err.preventDefault?.(); // suppress the default console spam where supported
    _activateFallback(`worker crashed: ${err.message || 'unknown'}`);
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
   * Resolution is guaranteed: AI prose on success, template summary on any
   * worker failure (see the failure contract in the module header).
   *
   * @param {string} text - Raw text to summarize
   * @param {Object} handlers
   * @param {(summary: string) => void} handlers.onResult
   * @param {(err: Error) => void}      handlers.onError - caller-side errors only
   * @param {(evt: Object) => void}     [handlers.onProgress]
   * @param {string}                    [handlers.idPrefix]  - Namespacing prefix
   * @returns {string} request id (pass to cancel())
   */
  summarize(text, { onResult, onError, onProgress, idPrefix = 'req' } = {}) {
    const id = `${idPrefix}-${++_seq}`;

    // Fast-path: fallback mode — resolve immediately, skip worker.
    // queueMicrotask so callers always get an async response.
    if (_fallbackActive) {
      queueMicrotask(() => (onResult || (() => {}))(_templateFallback(text || '')));
      return id;
    }

    _pending.set(id, {
      onResult: onResult || (() => {}),
      onError: onError || console.error,
      onProgress,
      // Original text, kept so any fallback can build a per-request template.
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

  /** Returns true if the worker has been instantiated at least once. */
  isActive() {
    return _worker !== null;
  },

  /**
   * Returns true when the permanent template fallback is active (any fatal
   * worker condition, not just OOM). Useful for an "AI semplificata" notice.
   */
  isFallbackActive() {
    return _fallbackActive;
  },

  /** @deprecated legacy name — use isFallbackActive() */
  isOOMFallbackActive() {
    return _fallbackActive;
  },
};

export default aiWorkerBus;
