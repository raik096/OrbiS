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

  // Prevent Vite from pre-bundling transformers (it uses dynamic imports internally)
  optimizeDeps: {
    exclude: ['@xenova/transformers'],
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
