/**
 * OrbiS — AI Benchmark Worker (measurement harness, NOT the product)
 *
 * Loads onnx-community/Qwen2.5-0.5B-Instruct (q4, WASM SIMD, single thread —
 * the exact configuration a future on-device generation gate would use) and
 * reports staged metrics to the bench panel:
 *
 *   boot          → module evaluated (worker init time is measured page-side)
 *   progress      → model download/load progress (file, loaded, total bytes)
 *   model_ready   → pipeline constructed; wall time + per-file transfer stats
 *   gen_result    → one generation: wall ms, tokens, tokens/sec, text
 *   heap          → whatever memory signal the worker context exposes
 *   fail          → any crash/OOM, caught and classified (never a raw throw)
 *
 * This file is bundled ONLY via the dev bench panel (js/dev/bench-panel.js).
 * The shipped narration flow (pre-generated packs) does not touch it.
 */

import { env, pipeline, TextStreamer } from '@huggingface/transformers';

// Same environment the production attempt used — measurements must reflect
// the real deployable configuration.
env.allowLocalModels = false;
env.useBrowserCache  = true;
{
  const wasm = env.backends?.onnx?.wasm;
  if (wasm) {
    wasm.wasmPaths = {
      mjs:  '/ort/ort-wasm-simd-threaded.asyncify.mjs',
      wasm: '/ort/ort-wasm-simd-threaded.asyncify.wasm',
    };
    wasm.numThreads = 1;
    wasm.proxy = false;
  }
}

const MODEL_ID = 'onnx-community/Qwen2.5-0.5B-Instruct';
const PIPELINE_OPTIONS = { dtype: 'q4', device: 'wasm' };
const GENERATION_OPTIONS = {
  max_new_tokens: 90,
  do_sample: false,
  repetition_penalty: 1.05,
  return_full_text: false,
};

/** Fixed sample inputs so every device measures the same workload. */
const SYSTEM =
  'Sei una guida turistica italiana. Scrivi in italiano UN SOLO paragrafo di 2-3 frasi.' +
  ' Usa solo le informazioni fornite, non inventare dettagli.';
const PROMPTS = {
  cold: 'Luogo: Cattedrale di Santa Maria del Fiore, Anno: 1296, Fatto: cattedrale gotica di Firenze\n' +
        'Luogo: Palazzo Vecchio, Anno: 1299, Fatto: palazzo simbolo del potere civile\n' +
        'Luogo: Ponte Vecchio, Anno: 1345, Fatto: ponte medievale sull\'Arno',
  warm: 'Luogo: Colosseo, Anno: 82, Fatto: anfiteatro romano\n' +
        'Luogo: Fori Imperiali, Anno: sconosciuto, Fatto: piazze monumentali di Roma antica\n' +
        'Luogo: Pantheon, Anno: 125, Fatto: tempio romano dedicato a tutti gli dei',
};

const emit = (type, payload = {}) => self.postMessage({ type, ...payload });

/** Classify an error for the FAIL card — the panel never sees raw stacks. */
function classify(error) {
  const msg = (error?.message || String(error)).toLowerCase();
  if (msg.includes('out of memory') || msg.includes('allocation failed') ||
      msg.includes('cannot enlarge memory') || error instanceof RangeError) {
    return 'OOM';
  }
  if (msg.includes('fetch') || msg.includes('network')) return 'NETWORK';
  return 'ERROR';
}

/** Worker-context memory signal — usually absent; reported honestly. */
function heapSignal() {
  const m = self.performance?.memory;
  return m
    ? { available: true, usedMB: Math.round(m.usedJSHeapSize / 1048576), limitMB: Math.round(m.jsHeapSizeLimit / 1048576) }
    : { available: false };
}

let generator = null;

async function loadModel() {
  const t0 = performance.now();
  const files = new Map(); // file → {loaded, total}

  generator = await pipeline('text-generation', MODEL_ID, {
    ...PIPELINE_OPTIONS,
    progress_callback: (e) => {
      if (e.file) files.set(e.file, { loaded: e.loaded ?? 0, total: e.total ?? 0 });
      emit('progress', {
        status: e.status,
        file: e.file || '',
        progress: Number.isFinite(e.progress) ? Math.round(e.progress) : null,
      });
    },
  });

  // Distinguish network download from Cache-API reads: resource timing in
  // THIS worker context records the actual fetches; transferSize 0 + short
  // duration = served from cache.
  const resources = performance.getEntriesByType('resource')
    .filter((r) => /huggingface|hf\.co/.test(r.name))
    .map((r) => ({
      file: r.name.split('/').pop().slice(0, 40),
      transferKB: Math.round((r.transferSize || 0) / 1024),
      ms: Math.round(r.duration),
    }));

  const totalBytes = [...files.values()].reduce((s, f) => s + (f.total || f.loaded), 0);
  const transferredKB = resources.reduce((s, r) => s + r.transferKB, 0);

  emit('model_ready', {
    loadMs: Math.round(performance.now() - t0),
    totalMB: +(totalBytes / 1048576).toFixed(1),
    transferredMB: +(transferredKB / 1024).toFixed(1), // 0 ⇒ served from Cache API
    fromCache: transferredKB < 1024,
    heap: heapSignal(),
  });
}

async function generate(label) {
  let tokenCount = 0;
  const streamer = new TextStreamer(generator.tokenizer, {
    skip_prompt: true,
    callback_function: () => { tokenCount++; },
  });

  const messages = [
    { role: 'system', content: SYSTEM },
    { role: 'user', content: PROMPTS[label] || PROMPTS.warm },
  ];

  const t0 = performance.now();
  const output = await generator(messages, { ...GENERATION_OPTIONS, streamer });
  const ms = Math.round(performance.now() - t0);

  const gen = output?.[0]?.generated_text;
  const text = (typeof gen === 'string' ? gen : gen?.at?.(-1)?.content ?? '').trim();

  emit('gen_result', {
    label,
    ms,
    tokens: tokenCount,
    tokensPerSec: +(tokenCount / (ms / 1000)).toFixed(2),
    text: text.slice(0, 220),
    heap: heapSignal(),
  });
}

self.addEventListener('message', async (event) => {
  const { cmd } = event.data || {};
  try {
    if (cmd === 'load')     await loadModel();
    if (cmd === 'generate') await generate(event.data.label || 'warm');
  } catch (error) {
    emit('fail', {
      kind: classify(error),
      stage: cmd,
      message: (error?.message || 'unknown').slice(0, 200),
      heap: heapSignal(),
    });
  }
});

// Module evaluated (transformers + ORT ESM parsed OK) — page measures the
// wall time between `new Worker(...)` and this message as "worker init".
emit('boot', { heap: heapSignal() });
