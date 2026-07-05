/**
 * OrbiS — AI Worker Host (DEV ONLY)
 *
 * The single place that instantiates the on-device AI worker. This module is
 * reached exclusively through an `import.meta.env.DEV`-guarded dynamic import
 * in ai-worker-bus.js, so production builds tree-shake it away entirely —
 * neither the worker chunk nor the ONNX runtime/wasm ship in dist/.
 *
 * To use the dormant AI path in dev: localStorage.setItem('orbis:dev-ai','1')
 * and reload. The dev server serves /ort/* straight from node_modules via the
 * ortAssetsPlugin in vite.config.js — no copy step.
 */
export function createAIWorker() {
  // `new URL(...)` relative pattern is the only Worker instantiation Vite
  // resolves correctly in both dev and bundled builds.
  return new Worker(new URL('./workers/ai-worker.js', import.meta.url), {
    type: 'module',
  });
}
