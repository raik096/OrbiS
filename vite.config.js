import { defineConfig } from 'vite';

export default defineConfig({
  // Build target: modern browsers + Android WebView (Chromium-based)
  build: {
    outDir: 'dist',
    target: 'es2020',
    // Don't inline assets — keep them as separate files for caching
    assetsInlineLimit: 0,
  },

  // Web Worker configuration: ES module format required for @xenova/transformers
  worker: {
    format: 'es',
  },

  optimizeDeps: {
    // Don't pre-bundle transformers itself: it relies on dynamic imports and
    // import.meta.url tricks that esbuild pre-bundling breaks.
    exclude: ['@xenova/transformers'],
    // BUT its nested dependency onnxruntime-web MUST be pre-bundled.
    // onnxruntime-web 1.14 ships only a webpack-UMD browser build
    // (dist/ort-web.min.js — no ESM build exists in 1.14). When the parent
    // package is excluded, Vite serves that UMD raw in the ES-module worker
    // with no CJS interop; the UMD's internal require returns undefined and
    // module evaluation dies with:
    //   "Cannot read properties of undefined (reading 'registerBackend')"
    // The `parent > child` notation pre-bundles (UMD → ESM) just the nested
    // dep. See Vite docs: optimizeDeps.exclude caveats for nested CJS deps.
    include: ['@xenova/transformers > onnxruntime-web'],
  },

  // Ensure .wasm files are treated as assets
  assetsInclude: ['**/*.wasm'],

  // Dev server headers — required for:
  //   - wasm-unsafe-eval: lets the browser execute .wasm binaries (ONNX runtime)
  //   - ws: in connect-src: lets Vite's HMR WebSocket connect for live reload
  //   NOTE: Do NOT add a CSP <meta> tag to index.html — it breaks Vite HMR.
  //         This header-based CSP is correct for dev; Capacitor handles prod.
  server: {
    headers: {
      'Content-Security-Policy': [
        "default-src 'self'",
        "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' https://unpkg.com",
        "style-src 'self' 'unsafe-inline' https://unpkg.com https://fonts.googleapis.com",
        "font-src 'self' https://fonts.gstatic.com",
        "img-src 'self' data: blob: https://*.cartocdn.com https://*.openstreetmap.org https://*.wikimedia.org https://*.wikipedia.org https://*.wikidata.org",
        "connect-src 'self' ws: wss: http://localhost:* ws://localhost:* https://*.cartocdn.com https://*.openstreetmap.org https://overpass-api.de https://nominatim.openstreetmap.org https://*.wikipedia.org https://*.wikidata.org https://huggingface.co https://cdn-lfs.huggingface.co https://cdn-lfs-us-1.huggingface.co https://*.hf.co",
        "worker-src 'self' blob:",
        "child-src 'self' blob:",
      ].join('; '),
    },
  },
});
