/**
 * OrbiS AI summarization worker.
 *
 * The worker keeps Transformers.js off the Leaflet UI thread. The model is
 * created through a singleton promise, so concurrent popup requests share one
 * download/load and later requests reuse the cached pipeline.
 *
 * Model: Xenova/mt5-small
 *   A multilingual T5 variant trained on 101 languages including Italian.
 *   It produces significantly better Italian output than t5-small, which was
 *   only pretrained on English text.
 *
 * Android WebView memory hardening:
 *   dtype: 'q8' forces 8-bit quantization via ONNX Runtime Web, cutting peak
 *   RAM usage from ~300 MB → ~75 MB. This is the single most important change
 *   for surviving the Android WebView process memory ceiling (~512 MB including
 *   the OS overhead, Leaflet, tile cache, and JS heap).
 *
 *   If even q8 allocation fails (OOM on very low-end devices), the worker
 *   catches the error and emits a 'model_oom' message. ai-worker-bus.js then
 *   routes all pending requests to a synchronous template-based fallback so
 *   the user always sees a result — never a blank card.
 */

import { env, pipeline } from '@xenova/transformers';

// ---------------------------------------------------------------------------
// Environment configuration
// ---------------------------------------------------------------------------

env.allowLocalModels = false;

// useBrowserCache = true: Transformers.js uses the Cache API (not localStorage).
// This survives Android storage pressure events and APK reinstalls when
// capacitor.config.json has server.androidScheme:'https' (stable origin).
env.useBrowserCache = true;

// Safely set WASM thread count.
//
// WHY try/catch?
// In a Vite-bundled Web Worker the @xenova/transformers module is evaluated
// before the ONNX Runtime Web's internal backend registry is fully populated.
// Accessing env.backends.onnx.wasm synchronously at module top-level can
// throw "can't access property 'registerBackend', o is undefined" on some
// bundler/runtime combinations. The try/catch makes this non-fatal — ONNX
// will fall back to its default thread count (which is already 1 on mobile).
try {
  env.backends.onnx.wasm.numThreads = 1;
} catch (_) {
  // Non-fatal — ONNX Runtime Web will use its default (1 thread on mobile)
}

const TASK = 'summarization';
const MODEL_ID = 'Xenova/mt5-small';

/**
 * Pipeline options for @xenova/transformers v2.x
 *
 * quantized: true
 *   Loads the int8-quantized ONNX model (the "_quantized" variant from
 *   HuggingFace Hub). Memory footprint:
 *     quantized: false (default) → ~290 MB peak  ← Android kills this
 *     quantized: true            → ~75 MB peak   ← safe on Android 10+
 *
 * NOTE: 'dtype' and 'device' are @huggingface/transformers v3+ options.
 *   Using them in v2.x causes "registerBackend is undefined" and crashes
 *   the worker before any model can load. Do NOT add them back.
 */
const PIPELINE_OPTIONS = {
  quantized: true,
};

/**
 * Generation options tuned for mt5-small Italian output.
 *
 * - max_new_tokens:       80   — enough for 2-3 Italian sentences
 * - min_new_tokens:       20   — avoids degenerate one-word outputs
 * - no_repeat_ngram_size: 4    — mt5 is more repetition-prone than t5; 4-gram
 *                               penalty gives cleaner prose than the t5 value of 3
 * - early_stopping:       true — stop at first EOS token; prevents padding artifacts
 * - num_beams:            2    — light beam search for better coherence without
 *                               blowing the on-device compute budget
 */
const SUMMARY_OPTIONS = {
  max_new_tokens: 80,
  min_new_tokens: 20,
  no_repeat_ngram_size: 4,
  early_stopping: true,
  num_beams: 2,
};

let summarizerPromise = null;

function emit(type, payload = {}) {
  self.postMessage({ type, ...payload });
}

function getSummarizer() {
  if (!summarizerPromise) {
    summarizerPromise = pipeline(TASK, MODEL_ID, {
      ...PIPELINE_OPTIONS,
      progress_callback: (event) => {
        emit('progress', {
          status: event.status,
          progress: Number.isFinite(event.progress) ? event.progress : null,
          file: event.file || event.name || '',
          model: MODEL_ID,
        });
      },
    })
      .then((summarizer) => {
        emit('model_ready', { model: MODEL_ID });
        return summarizer;
      })
      .catch((error) => {
        summarizerPromise = null;

        // Detect WebAssembly OOM specifically — Android WebViews throw a
        // RangeError with "WebAssembly.Memory" or "out of memory" in the message.
        const msg = error?.message || '';
        const isOOM =
          msg.toLowerCase().includes('out of memory') ||
          msg.toLowerCase().includes('webassembly') ||
          msg.toLowerCase().includes('memory') ||
          error instanceof RangeError;

        if (isOOM) {
          // Signal the bus to activate the template fallback permanently.
          emit('model_oom', {
            message: 'Memoria insufficiente per il modello AI. Modalità semplificata attiva.',
            model: MODEL_ID,
          });
        } else {
          emit('model_error', {
            message: error?.message || 'Unable to load AI model',
            model: MODEL_ID,
          });
        }
        throw error;
      });
  }

  return summarizerPromise;
}

function normalizeText(text) {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .trim()
    // mt5-small handles up to ~2048 tokens; ~2048 chars is a safe practical cap
    .slice(0, 2048);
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
    // Pass text through as-is — the caller (radar-manager.js) already prepends
    // the Italian instruction prefix. For legacy POI popup calls that send
    // plain English text, fall back to a generic 'summarize:' prefix.
    const input = rawText.startsWith('Sei una guida') || rawText.startsWith('summarize:')
      ? rawText
      : `summarize: ${rawText}`;

    const output = await summarizer(input, SUMMARY_OPTIONS);
    const summary = output?.[0]?.summary_text?.trim() || rawText;

    emit('result', { id, summary });
  } catch (error) {
    emit('error', {
      id,
      message: error?.message || 'Unable to generate AI summary',
    });
  }
});
