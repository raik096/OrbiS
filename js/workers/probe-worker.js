/**
 * OrbiS — Device Gate Probe Worker
 *
 * Runs the EMPIRICAL capability probe behind the first-launch gate screen:
 * loads the small canary model (see gate-config.js for the why) and times two
 * short generations under exactly the runtime the full model would use
 * (WASM SIMD, single thread, q4 weights). The page scales the warm latency
 * up to a full-model estimate and derives the PASS/WARN/FAIL verdict.
 *
 * Ships in the DEFAULT build (the gate is a first-run product flow, unlike
 * the dev-only bench worker). Never throws to the page: every failure is
 * classified and posted as a 'fail' message.
 *
 * in : { cmd: 'probe', model, dtype, maxNewTokens }
 * out: { type: 'progress' | 'stage' | 'done' | 'fail', ... }
 */

import { env, pipeline, TextStreamer } from '@huggingface/transformers';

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

/** Fixed workload — every device probes the same thing. */
const SYSTEM = 'Sei una guida turistica italiana. Scrivi una frase breve in italiano.';
const PROMPTS = [
  'Luogo: Palazzo Vecchio, Anno: 1299, Fatto: palazzo storico di Firenze',
  'Luogo: Colosseo, Anno: 82, Fatto: anfiteatro romano',
];

const emit = (type, payload = {}) => self.postMessage({ type, ...payload });

function classify(error) {
  const msg = (error?.message || String(error)).toLowerCase();
  if (msg.includes('out of memory') || msg.includes('allocation failed') ||
      msg.includes('cannot enlarge memory') || error instanceof RangeError) return 'OOM';
  if (msg.includes('fetch') || msg.includes('network') || msg.includes('failed to load')) return 'NETWORK';
  return 'ERROR';
}

self.addEventListener('message', async (event) => {
  const { cmd, model, dtype, maxNewTokens } = event.data || {};
  if (cmd !== 'probe') return;

  try {
    emit('stage', { stage: 'load' });
    const t0 = performance.now();

    const generator = await pipeline('text-generation', model, {
      dtype,
      device: 'wasm',
      progress_callback: (e) => {
        if (e.status === 'progress' && Number.isFinite(e.progress)) {
          emit('progress', { file: e.file || '', progress: Math.round(e.progress) });
        }
      },
    });
    const loadMs = Math.round(performance.now() - t0);

    const runs = [];
    for (let i = 0; i < PROMPTS.length; i++) {
      emit('stage', { stage: i === 0 ? 'gen-cold' : 'gen-warm' });

      let tokens = 0;
      const streamer = new TextStreamer(generator.tokenizer, {
        skip_prompt: true,
        callback_function: () => { tokens++; },
      });

      const tg = performance.now();
      await generator(
        [{ role: 'system', content: SYSTEM }, { role: 'user', content: PROMPTS[i] }],
        {
          max_new_tokens: maxNewTokens || 48,
          // Same token count on every device: without a floor the tiny canary
          // can hit EOS after a handful of tokens, leaving the measurement
          // dominated by prefill noise instead of steady-state decode speed.
          min_new_tokens: Math.max(24, Math.floor((maxNewTokens || 48) / 2)),
          do_sample: false,
          return_full_text: false,
          streamer,
        },
      );
      const ms = Math.round(performance.now() - tg);
      runs.push({ ms, tokens, tokensPerSec: +(tokens / (ms / 1000)).toFixed(2) });
    }

    emit('done', { loadMs, cold: runs[0], warm: runs[1] });
  } catch (error) {
    emit('fail', {
      kind: classify(error),
      message: (error?.message || 'unknown').slice(0, 180),
    });
  }
});

emit('stage', { stage: 'boot' });
