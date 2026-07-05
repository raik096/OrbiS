/**
 * OrbiS — AI Worker Bus
 *
 * Gate-driven: OFF until narration-engine.js calls setEnabled(true), which
 * happens ONLY for devices whose capability-gate verdict is PASS (or WARN
 * accepted by the user). FAIL / Modalità Archivio devices never enable the
 * bus: every summarize() resolves instantly with a template summary and the
 * worker (and its 750 MB model download) is never touched.
 * Dev override for the dev server: `localStorage['orbis:dev-ai'] = '1'`.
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

/** Gate-controlled switch — set by narration-engine after the device gate. */
let _enabled = false;

/** Dev-server override, independent of the gate. */
function _devAIEnabled() {
  try {
    return import.meta.env.DEV && localStorage.getItem('orbis:dev-ai') === '1';
  } catch (_) {
    return false;
  }
}

function _aiAllowed() {
  return _enabled || _devAIEnabled();
}

/** Listeners for model lifecycle events (preload progress/ready/error). */
const _modelListeners = new Set();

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
      handlers.onResult(_templateFallback(handlers._text), { template: true });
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

async function _getWorker() {
  if (_worker) return _worker;
  if (!_aiAllowed()) return null;

  // Static specifier: the worker chunk ships in every build now — devices
  // that PASS the gate run it in production. Runtime access stays behind
  // _aiAllowed(), so Archivio devices never instantiate it.
  const { createAIWorker } = await import('./ai-worker-host.js');
  if (_worker) return _worker; // race: another call resolved first
  _worker = createAIWorker();

  _worker.addEventListener('message', (event) => {
    const { type, id, summary, message, status, progress, file, model } =
      event.data || {};

    // ---------- Progress / lifecycle broadcast ----------
    if (type === 'progress' || type === 'model_ready') {
      for (const l of _modelListeners) {
        try { l({ type, status, progress, file, model, message }); } catch (_) { /* listener bug */ }
      }
      for (const handlers of _pending.values()) {
        handlers.onProgress?.({ type, status, progress, file, model, message });
      }
      return;
    }

    // ---------- Cooperative abort acknowledged: drop silently ----------
    if (type === 'aborted') {
      _pending.delete(id);
      return;
    }

    // ---------- Fatal model conditions → permanent template fallback ----------
    if (type === 'model_error' || type === 'model_oom') {
      // Let listeners know (e.g. to show an "AI semplificata" notice) BEFORE
      // resolving them with templates.
      for (const l of _modelListeners) {
        try { l({ type, message }); } catch (_) { /* listener bug */ }
      }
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
      if (event.data.perf) {
        console.log(`[AIWorkerBus] Generation: ${event.data.perf.generationMs} ms, heap ${event.data.perf.peakHeapMB ?? '?'} MB`);
      }
      handlers.onResult(summary, { template: false, perf: event.data.perf });
    } else if (type === 'error') {
      // A worker-side failure for this request: honour the failure contract —
      // template, not error. (Model-level causes will also have flipped the
      // fallback flag via model_error/model_oom above.)
      console.warn('[AIWorkerBus] Worker request failed, using template:', message);
      handlers.onResult(_templateFallback(handlers._text), { template: true });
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
   * @param {(summary: string, meta?: {template: boolean, perf?: Object}) => void} handlers.onResult
   *        meta.template is true when the summary is a fallback template, not model prose
   * @param {(err: Error) => void}      handlers.onError - caller-side errors only
   * @param {(evt: Object) => void}     [handlers.onProgress]
   * @param {string}                    [handlers.idPrefix]  - Namespacing prefix
   * @returns {string} request id (pass to cancel())
   */
  summarize(text, { onResult, onError, onProgress, system, idPrefix = 'req' } = {}) {
    const id = `${idPrefix}-${++_seq}`;

    // Fast-path: template resolution — the path for Archivio devices and
    // after a fatal worker condition. queueMicrotask keeps responses async.
    if (!_aiAllowed() || _fallbackActive) {
      queueMicrotask(() => (onResult || (() => {}))(_templateFallback(text || ''), { template: true }));
      return id;
    }

    _pending.set(id, {
      onResult: onResult || (() => {}),
      onError: onError || console.error,
      onProgress,
      // Original text, kept so any fallback can build a per-request template.
      _text: text,
    });

    // `system` carries the genre persona for the chat template (Qwen2.5);
    // omitted for plain-text callers → worker uses its default persona.
    _getWorker().then((worker) => {
      if (worker && _pending.has(id)) worker.postMessage({ type: 'summarize', id, text, system });
    });
    return id;
  },

  /**
   * Enable/disable on-device generation. Called by narration-engine.js after
   * the device gate resolves — NEVER call with true for Archivio devices.
   */
  setEnabled(value) {
    _enabled = !!value;
  },

  /** True when generation is currently permitted (gate or dev override). */
  isEnabled() {
    return _aiAllowed() && !_fallbackActive;
  },

  /**
   * Load the model without generating (drives the welcome-screen download).
   * Resolves on model_ready; rejects on model_error/OOM/crash (fallback mode
   * activates internally, so callers can simply degrade).
   * @param {(evt: Object) => void} [onProgress]
   */
  preloadModel(onProgress) {
    return new Promise((resolve, reject) => {
      if (!_aiAllowed()) { reject(new Error('AI disabled')); return; }
      if (_fallbackActive) { reject(new Error('AI in fallback mode')); return; }

      const listener = (evt) => {
        onProgress?.(evt);
        if (evt.type === 'model_ready') { _modelListeners.delete(listener); resolve(); }
        if (evt.type === 'model_error' || evt.type === 'model_oom') {
          _modelListeners.delete(listener);
          reject(new Error(evt.message || evt.type));
        }
      };
      _modelListeners.add(listener);

      _getWorker().then((worker) => {
        if (!worker) { _modelListeners.delete(listener); reject(new Error('AI disabled')); return; }
        worker.postMessage({ type: 'preload' });
      });
    });
  },

  /**
   * Cancel a pending request. Also interrupts it inside the worker if it is
   * the one currently generating (cooperative, next-token boundary).
   * @param {string} id
   */
  cancel(id) {
    _pending.delete(id);
    try { _worker?.postMessage({ type: 'abort', id }); } catch (_) { /* dead worker */ }
  },

  /** Returns true if the worker has been instantiated at least once. */
  isActive() {
    return _worker !== null;
  },

  /**
   * DEV/TEST ONLY: ask the live worker to throw an uncaught error, exercising
   * the crash → template-fallback path end-to-end (see '__dev_crash' in
   * ai-worker.js). No-op when no worker is running. Never call in app code.
   */
  _devCrash() {
    _worker?.postMessage({ type: '__dev_crash' });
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
