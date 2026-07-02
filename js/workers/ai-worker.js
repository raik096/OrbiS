/**
 * OrbiS AI summarization worker — @xenova/transformers v2.17.2
 *
 * Vite ES-module worker compatibility notes
 * ─────────────────────────────────────────
 * @xenova/transformers wraps onnxruntime-web (ORT). Inside a Vite-bundled
 * ES-module Worker the ORT backend registry is NOT fully populated at module
 * evaluation time. Any attempt to read or write env.backends.onnx.wasm at the
 * module top-level fires before ORT's own initializer has run, resulting in:
 *
 *   TypeError: can't access property 'registerBackend', o is undefined
 *
 * The three-part fix:
 *   1. env.allowLocalWasmCheck = false   — top-level, SAFE. Prevents a
 *      synchronous URL probe that also fires before ORT is ready.
 *   2. env.backends.onnx.wasm.proxy = false  — deferred, inside a function
 *      called right before pipeline(). This is the CRITICAL flag. Without it
 *      ORT attempts to create a SharedArrayBuffer multi-thread proxy inside the
 *      worker, which calls registerBackend() on the still-empty registry.
 *   3. env.backends.onnx.wasm.numThreads = 1 + simd = false — also deferred,
 *      reduces memory pressure and avoids SIMD feature-detection crashes on
 *      older Android WebViews.
 */

import { env, pipeline } from '@xenova/transformers';

// ---------------------------------------------------------------------------
// Step 1 — Top-level env flags (SAFE at module evaluation time)
// ---------------------------------------------------------------------------

env.allowLocalModels    = false;
env.allowLocalWasmCheck = false;   // Stop the WASM URL probe that fires too early
env.useBrowserCache     = true;    // Uses Cache API, not localStorage → Android safe

// ---------------------------------------------------------------------------
// Step 2 — Lazy backend configuration (deferred until right before pipeline())
//
// Called synchronously at the START of getSummarizer(), before any await.
// By that point ORT's module initializer has run and env.backends is populated.
// ---------------------------------------------------------------------------

function _configureOrtBackends() {
  try {
    const wasm = env.backends?.onnx?.wasm;
    if (!wasm) return; // ORT not yet ready — will be called again next attempt

    // proxy: false  ← THE KEY FIX
    // When proxy is true (ORT's default inside workers), it creates a
    // SharedArrayBuffer-based multi-thread coordinator and calls registerBackend()
    // on the registry before it's fully built → crash. Disabling the proxy
    // forces ORT to run single-threaded in the worker itself, which is correct.
    wasm.proxy      = false;

    // numThreads: 1  — single thread is both safer and equally fast for small
    // models on mobile. Multiple threads mean more WASM heap → higher OOM risk.
    wasm.numThreads = 1;

    // simd: false  — disables SIMD auto-detection. Some older Android WebViews
    // report SIMD support but crash when SIMD code actually executes. Disabling
    // it picks the scalar WASM path which is universally supported.
    wasm.simd       = false;

  } catch (_) {
    // Non-fatal: if backends is still not ready, ORT will use its own defaults.
    // The proxy:false setting is the important one; the others are optional.
  }
}

// ---------------------------------------------------------------------------
// Model configuration
// ---------------------------------------------------------------------------

const TASK     = 'summarization';
const MODEL_ID = 'Xenova/mt5-small';

/**
 * quantized: true  → loads the int8-quantized ONNX model variant.
 * Peak RAM: ~75 MB vs ~290 MB for the default fp32 model.
 * This is the correct v2.x quantization API (v3 uses dtype:'q8').
 */
const PIPELINE_OPTIONS = {
  quantized: true,
};

/**
 * Generation options tuned for mt5-small Italian output.
 *
 * max_new_tokens: 80    — enough for 2-3 Italian sentences
 * min_new_tokens: 20    — avoids degenerate one-word outputs
 * no_repeat_ngram_size: 4  — mt5 is prone to phrase repetition; 4-gram penalty fixes it
 * early_stopping: true  — stop at first EOS; prevents padding artifacts
 * num_beams: 2          — light beam search for coherence without killing mobile perf
 */
const SUMMARY_OPTIONS = {
  max_new_tokens       : 80,
  min_new_tokens       : 20,
  no_repeat_ngram_size : 4,
  early_stopping       : true,
  num_beams            : 2,
};

// ---------------------------------------------------------------------------
// Pipeline singleton
// ---------------------------------------------------------------------------

let summarizerPromise = null;

function emit(type, payload = {}) {
  self.postMessage({ type, ...payload });
}

function getSummarizer() {
  if (summarizerPromise) return summarizerPromise;

  // Step 2 fires here — synchronously, before any await / pipeline() call.
  // ORT's module initializer has had time to run by now.
  _configureOrtBackends();

  summarizerPromise = pipeline(TASK, MODEL_ID, {
    ...PIPELINE_OPTIONS,
    progress_callback: (event) => {
      emit('progress', {
        status  : event.status,
        progress: Number.isFinite(event.progress) ? event.progress : null,
        file    : event.file || event.name || '',
        model   : MODEL_ID,
      });
    },
  })
    .then((summarizer) => {
      emit('model_ready', { model: MODEL_ID });
      return summarizer;
    })
    .catch((error) => {
      summarizerPromise = null; // allow retry on next request

      const msg   = error?.message || '';
      const isOOM =
        msg.toLowerCase().includes('out of memory') ||
        msg.toLowerCase().includes('webassembly')   ||
        msg.toLowerCase().includes('memory')        ||
        error instanceof RangeError;

      if (isOOM) {
        emit('model_oom', {
          message: 'Memoria insufficiente per il modello AI. Modalità semplificata attiva.',
          model  : MODEL_ID,
        });
      } else {
        emit('model_error', {
          message: error?.message || 'Unable to load AI model',
          model  : MODEL_ID,
        });
      }
      throw error;
    });

  return summarizerPromise;
}

// ---------------------------------------------------------------------------
// Message handler
// ---------------------------------------------------------------------------

function normalizeText(text) {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 2048); // mt5-small practical token cap
}

self.addEventListener('message', async (event) => {
  const { id, text, type } = event.data || {};

  if (type !== 'summarize') return;

  const rawText = normalizeText(text);
  if (!rawText) {
    emit('error', { id, message: 'No text provided for summarization' });
    return;
  }

  try {
    const summarizer = await getSummarizer();

    // Radar-manager.js already prepends an Italian persona instruction
    // ("Sei una guida…", "Sei un cronista…", "Sei un cantastorie…", etc.).
    // Legacy POI popup calls send plain text → add the generic prefix.
    const input = /^Sei un/.test(rawText) || rawText.startsWith('summarize:')
      ? rawText
      : `summarize: ${rawText}`;

    const output  = await summarizer(input, SUMMARY_OPTIONS);
    const summary = output?.[0]?.summary_text?.trim() || rawText;

    emit('result', { id, summary });

  } catch (error) {
    emit('error', {
      id,
      message: error?.message || 'Unable to generate AI summary',
    });
  }
});
