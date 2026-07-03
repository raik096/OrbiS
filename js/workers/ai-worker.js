/**
 * OrbiS AI summarization worker — @xenova/transformers v2.17.2
 *
 * Vite ES-module worker compatibility notes
 * ─────────────────────────────────────────
 * @xenova/transformers wraps onnxruntime-web (ORT) 1.14.0, which ships ONLY a
 * webpack-UMD browser build — no ESM. Two things must hold or this worker
 * dies at import time / first inference:
 *
 *   1. vite.config.js MUST pre-bundle the nested dep:
 *        optimizeDeps.include: ['@xenova/transformers > onnxruntime-web']
 *      Without it (parent excluded from optimization), the UMD is served raw
 *      in the ES-module worker, its internal require returns undefined, and
 *      module evaluation crashes with:
 *        TypeError: … 'registerBackend' … undefined
 *
 *   2. The ORT .wasm binaries are SELF-HOSTED under public/ort/ and
 *      env.backends.onnx.wasm.wasmPaths points there (set below, deferred).
 *      transformers' default is a jsdelivr CDN URL — blocked by CSP and
 *      unreachable offline in the WebView.
 *
 * The version pair is pinned: @xenova/transformers 2.17.2 declares
 * onnxruntime-web 1.14.0, enforced as a singleton via package.json
 * "overrides" so future installs can't introduce a second copy.
 */

import { env, pipeline } from '@xenova/transformers';

// ---------------------------------------------------------------------------
// Step 1 — Top-level env flags (SAFE at module evaluation time)
// ---------------------------------------------------------------------------

env.allowLocalModels    = false;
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

    // wasmPaths: SELF-HOSTED  ← critical for the Capacitor WebView.
    // transformers.js defaults this to https://cdn.jsdelivr.net/... which is
    // (a) not in our CSP connect-src and (b) unreachable offline / in flaky
    // 4G. The binaries live in public/ort/ (ort-wasm.wasm + ort-wasm-simd.wasm,
    // pinned to onnxruntime-web 1.14.0 via package.json overrides) and Vite
    // copies them to the app root, so this root-relative prefix resolves in
    // dev (http://localhost:*/ort/) and native (https://localhost/ort/) alike.
    wasm.wasmPaths  = '/ort/';

    // proxy: false — inside a worker ORT must not spawn its own
    // SharedArrayBuffer proxy worker; run inference on this thread.
    wasm.proxy      = false;

    // numThreads: 1  — single thread is both safer and equally fast for small
    // models on mobile. Multiple threads mean more WASM heap → higher OOM risk.
    wasm.numThreads = 1;

    // simd: false  — disables SIMD auto-detection. Some older Android WebViews
    // report SIMD support but crash when SIMD code actually executes. Disabling
    // it picks the scalar WASM path (ort-wasm.wasm) which is universally
    // supported; ort-wasm-simd.wasm is shipped too in case defaults ever apply.
    wasm.simd       = false;

  } catch (_) {
    // Non-fatal: if backends is still not ready, ORT will use its own defaults.
    // The wasmPaths/proxy settings are the important ones.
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

/**
 * Reject degenerate generations: sentinel tokens, too short, or mostly
 * non-letter noise. Anything failing this is worse than the template.
 * @param {string} summary
 * @returns {boolean}
 */
function _isUsableSummary(summary) {
  if (!summary || summary.length < 30) return false;
  if (summary.includes('<extra_id')) return false;
  const letters = (summary.match(/\p{L}/gu) || []).length;
  return letters / summary.length > 0.6;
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
    const summary = output?.[0]?.summary_text?.trim() || '';

    // Degenerate-output gate: raw mt5 checkpoints can emit span-corruption
    // sentinels ("<extra_id_0>") or near-empty strings instead of prose.
    // Treat that as a failure — the bus resolves it with the template
    // narrative, which is always better than model garbage on screen.
    if (!_isUsableSummary(summary)) {
      emit('error', { id, message: `Degenerate model output (${summary.slice(0, 40)}…)` });
      return;
    }

    emit('result', { id, summary });

  } catch (error) {
    emit('error', {
      id,
      message: error?.message || 'Unable to generate AI summary',
    });
  }
});
