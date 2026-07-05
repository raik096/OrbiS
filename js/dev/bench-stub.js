/**
 * Stub for the AI benchmark panel in LEAN production builds.
 *
 * vite.config.js aliases 'virtual:bench-panel' to this file unless the build
 * runs with VITE_AI_BENCH=1 (or under the dev server). This keeps the bench
 * worker, @huggingface/transformers and the ~23 MB ONNX wasm entirely out of
 * the default bundle — the strongest guarantee available, since rollup emits
 * dynamic-import chunks even from statically dead branches.
 */
export default class BenchPanelStub {
  open() {
    alert('AI Bench non incluso in questa build.\nRicompila con: VITE_AI_BENCH=1 npm run build');
  }
}
