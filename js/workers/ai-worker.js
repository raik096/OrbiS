/**
 * OrbiS AI narration worker — @huggingface/transformers v4 + Qwen2.5-0.5B-Instruct
 *
 * Runtime contract (all verified, do not regress):
 *   - transformers v4 imports `onnxruntime-web/webgpu` as real ESM — the v2-era
 *     UMD-interop crash ("registerBackend … undefined") cannot recur, but the
 *     worker MUST still be a `type: 'module'` worker bundled by Vite.
 *   - WASM stays SELF-HOSTED: transformers v4 defaults wasmPaths to a jsdelivr
 *     CDN (blocked by CSP, unreachable offline). We override with the asyncify
 *     pair in /ort/, served by the ortAssetsPlugin in vite.config.js straight
 *     from the installed onnxruntime-web — the binaries can't drift from the JS.
 *   - device: 'wasm' is forced. WebGPU inside an Android WebView is
 *     unreliable; deterministic WASM-SIMD beats a flaky maybe-GPU. All 1.26
 *     builds are SIMD — there is no scalar fallback to accidentally land on
 *     (the old `simd: false` flag no longer exists and must not be recreated).
 *   - numThreads: multi-threading requires crossOriginIsolated (COOP/COEP),
 *     which the Capacitor WebView doesn't provide → explicit 1, no warnings.
 *
 * Message protocol:
 *   in : { type: 'summarize', id, text, system? }
 *   out: { type: 'progress'|'model_ready'|'model_oom'|'model_error'|'result'|'error', ... }
 *   'result' carries perf: { generationMs, peakHeapMB } for telemetry.
 */

import { env, pipeline, InterruptableStoppingCriteria } from '@huggingface/transformers';
import { NARRATION_MODEL } from '../narration-prompts.js';

// ---------------------------------------------------------------------------
// Environment — configured at module top level, BEFORE any pipeline() call.
// ---------------------------------------------------------------------------

env.allowLocalModels = false;
env.useBrowserCache  = true;   // Cache API → model downloads once per device

{
  const wasm = env.backends?.onnx?.wasm;
  if (wasm) {
    // Self-hosted runtime (see header). Object form pins BOTH the .mjs loader
    // and the .wasm binary — a string prefix would let ort pick a variant we
    // don't ship.
    wasm.wasmPaths = {
      mjs:  '/ort/ort-wasm-simd-threaded.asyncify.mjs',
      wasm: '/ort/ort-wasm-simd-threaded.asyncify.wasm',
    };
    wasm.numThreads = 1;     // no SharedArrayBuffer without crossOriginIsolated
    wasm.proxy      = false; // we already ARE a worker
  }
}

// ---------------------------------------------------------------------------
// Model configuration
// ---------------------------------------------------------------------------

// Model id, dtype and generation envelope come from THE seam
// (js/narration-prompts.js) — a fine-tuned narrator drops in there.
const TASK     = 'text-generation';
const MODEL_ID = NARRATION_MODEL.id;
const PIPELINE_OPTIONS   = { dtype: NARRATION_MODEL.dtype, device: NARRATION_MODEL.device };
const GENERATION_OPTIONS = NARRATION_MODEL.generation;

/** Default persona when the caller sends plain text (POI popups). */
const DEFAULT_SYSTEM =
  'Sei una guida turistica italiana. Riassumi in italiano, in 2-3 frasi, il testo fornito. ' +
  'Usa solo le informazioni fornite. Non inventare dettagli.';

// ---------------------------------------------------------------------------
// Pipeline singleton
// ---------------------------------------------------------------------------

let generatorPromise = null;

function emit(type, payload = {}) {
  self.postMessage({ type, ...payload });
}

function getGenerator() {
  if (generatorPromise) return generatorPromise;

  generatorPromise = pipeline(TASK, MODEL_ID, {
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
    .then((generator) => {
      emit('model_ready', { model: MODEL_ID });
      return generator;
    })
    .catch((error) => {
      generatorPromise = null; // allow retry on next request

      const msg = (error?.message || '').toLowerCase();
      const isOOM =
        msg.includes('out of memory') ||
        msg.includes('allocation failed') ||
        msg.includes('memory') ||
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

  return generatorPromise;
}

// ---------------------------------------------------------------------------
// Output quality gate
// ---------------------------------------------------------------------------

/**
 * Reject degenerate generations: chat-control tokens, too short, or mostly
 * non-letter noise. Anything failing this is worse than the template.
 * @param {string} summary
 * @returns {boolean}
 */
function _isUsableSummary(summary) {
  if (!summary || summary.length < 30) return false;
  if (/<\|.*?\|>|<extra_id|<think>/.test(summary)) return false;
  const letters = (summary.match(/\p{L}/gu) || []).length;
  return letters / summary.length > 0.6;
}

function normalizeText(text) {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 4000); // well inside Qwen2.5's context; keeps prompts cheap
}

// ---------------------------------------------------------------------------
// Message handler
// ---------------------------------------------------------------------------

/** In-flight request state for cooperative aborts. */
let _current = { id: null, criteria: null, aborted: false };

self.addEventListener('message', async (event) => {
  const { id, text, system, type } = event.data || {};

  // Cooperative abort: interrupts the CURRENT generation between tokens.
  // (ORT can't be killed mid-op; InterruptableStoppingCriteria stops at the
  // next token boundary — good enough, tokens are ~1s on mobile.)
  if (type === 'abort') {
    if (_current.id === id && _current.criteria) {
      _current.aborted = true;
      _current.criteria.interrupt();
    }
    return;
  }

  // Model preload without a generation — drives the welcome-screen download.
  if (type === 'preload') {
    try { await getGenerator(); } catch (_) { /* model_error already emitted */ }
    return;
  }

  // Dev-only hook: lets tests exercise the uncaught-crash → template-fallback
  // path on demand (an async throw escapes this handler and fires the Worker
  // 'error' event, exactly like a real module/runtime crash). Inert in
  // production: nothing ever sends this message.
  if (type === '__dev_crash') {
    setTimeout(() => { throw new Error('Simulated worker crash (dev hook)'); });
    return;
  }

  if (type !== 'summarize') return;

  const rawText = normalizeText(text);
  if (!rawText) {
    emit('error', { id, message: 'No text provided for summarization' });
    return;
  }

  try {
    const generator = await getGenerator();

    const messages = [
      { role: 'system', content: system || DEFAULT_SYSTEM },
      { role: 'user',   content: rawText },
    ];

    _current = { id, criteria: new InterruptableStoppingCriteria(), aborted: false };

    const t0 = performance.now();
    const output = await generator(messages, {
      ...GENERATION_OPTIONS,
      stopping_criteria: _current.criteria,
    });
    const generationMs = Math.round(performance.now() - t0);

    if (_current.aborted) {
      emit('aborted', { id });
      return;
    }

    // With return_full_text:false the pipeline returns just the assistant
    // turn; depending on version it's a string or a {role, content} message.
    const gen = output?.[0]?.generated_text;
    let summary = (typeof gen === 'string' ? gen : gen?.at?.(-1)?.content ?? gen?.content ?? '')
      .trim();

    // Trim to the last COMPLETE sentence: hitting max_new_tokens mid-clause
    // ("…funzionando come") reads broken; a clean full stop reads finished.
    const lastStop = Math.max(
      summary.lastIndexOf('.'), summary.lastIndexOf('!'), summary.lastIndexOf('?'));
    if (lastStop > summary.length * 0.4) {
      summary = summary.slice(0, lastStop + 1);
    }

    if (!_isUsableSummary(summary)) {
      emit('error', { id, message: `Degenerate model output (${summary.slice(0, 40)}…)` });
      return;
    }

    emit('result', {
      id,
      summary,
      perf: {
        generationMs,
        // usedJSHeapSize includes the WASM heap in Chromium — good enough
        // for a peak-pressure signal on the devices we care about.
        peakHeapMB: performance.memory
          ? Math.round(performance.memory.usedJSHeapSize / 1048576)
          : null,
      },
    });

  } catch (error) {
    emit('error', {
      id,
      message: error?.message || 'Unable to generate AI summary',
    });
  }
});
