import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';
import { createReadStream, mkdirSync, copyFileSync } from 'node:fs';

const ORT_DIST = fileURLToPath(new URL('./node_modules/onnxruntime-web/dist/', import.meta.url));
const ORT_FILES = {
  'ort-wasm-simd-threaded.asyncify.wasm': 'application/wasm',
  'ort-wasm-simd-threaded.asyncify.mjs': 'text/javascript',
};

/**
 * Serves /ort/* from the installed onnxruntime-web in dev (no copy step, can
 * never drift from the JS), and copies the files into dist/ort at build time.
 * Shipped in EVERY build since the device-gate probe worker (first-run
 * capability check) needs the runtime on real devices.
 */
function ortAssetsPlugin() {
  return {
    name: 'orbis-ort-assets',
    configureServer(server) {
      server.middlewares.use('/ort', (req, res, next) => {
        const file = (req.url || '').split('?')[0].replace(/^\//, '');
        const type = ORT_FILES[file];
        if (!type) return next();
        res.setHeader('Content-Type', type);
        createReadStream(ORT_DIST + file).pipe(res);
      });
    },
    generateBundle(_, bundle) {
      // ORT's ESM references its wasm via import.meta.url, so rollup emits a
      // hashed duplicate (~23 MB) into assets/. It is dead weight: every
      // worker sets wasmPaths to /ort/ before any load, so the hashed copy
      // can never be fetched. Drop it from the bundle.
      for (const key of Object.keys(bundle)) {
        if (/ort-wasm.*\.wasm$/.test(key)) delete bundle[key];
      }
    },
    closeBundle() {
      const out = fileURLToPath(new URL('./dist/ort/', import.meta.url));
      mkdirSync(out, { recursive: true });
      for (const file of Object.keys(ORT_FILES)) copyFileSync(ORT_DIST + file, out + file);
    },
  };
}

export default defineConfig(({ command }) => ({
  plugins: [ortAssetsPlugin()],
  resolve: {
    alias: {
      // AI benchmark harness: real module only in the dev server or in an
      // explicit measurement build (VITE_AI_BENCH=1 npm run build); a stub
      // otherwise, so the bench worker + transformers + ~23 MB ONNX wasm can
      // never leak into the lean production bundle. (Dead-branch dynamic
      // imports are NOT enough — rollup emits their chunks regardless.)
      'virtual:bench-panel': fileURLToPath(new URL(
        command === 'serve' || process.env.VITE_AI_BENCH === '1'
          ? './js/dev/bench-panel.js'
          : './js/dev/bench-stub.js',
        import.meta.url,
      )),
    },
  },
  // Build target: modern browsers + Android WebView (Chromium-based)
  build: {
    outDir: 'dist',
    target: 'es2020',
    // Don't inline assets — keep them as separate files for caching
    assetsInlineLimit: 0,
  },

  // Web Worker configuration: ES module format required for @huggingface/transformers
  worker: {
    format: 'es',
  },

  optimizeDeps: {
    // Don't pre-bundle transformers: it relies on dynamic imports and
    // import.meta.url tricks that esbuild pre-bundling breaks.
    // NOTE (v2 → v4 migration): the old @xenova/transformers needed its
    // nested onnxruntime-web force-included here because 1.14 was UMD-only
    // and raw serving crashed the worker ("registerBackend … undefined").
    // @huggingface/transformers v4 pulls onnxruntime-web 1.26+ which ships
    // real ESM — raw serving works, no `include` needed.
    exclude: ['@huggingface/transformers'],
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
        // blob: — transformers v4 loads the self-hosted ORT .mjs wasm-factory
        // from a Blob URL when wasmPaths is an {mjs, wasm} object.
        "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' blob: https://unpkg.com",
        "style-src 'self' 'unsafe-inline' https://unpkg.com https://fonts.googleapis.com",
        "font-src 'self' https://fonts.gstatic.com",
        "img-src 'self' data: blob: https://*.cartocdn.com https://*.openstreetmap.org https://*.wikimedia.org https://*.wikipedia.org https://*.wikidata.org",
        "connect-src 'self' ws: wss: http://localhost:* ws://localhost:* https://*.cartocdn.com https://*.openstreetmap.org https://overpass-api.de https://nominatim.openstreetmap.org https://*.wikipedia.org https://*.wikidata.org https://huggingface.co https://cdn-lfs.huggingface.co https://cdn-lfs-us-1.huggingface.co https://*.hf.co",
        "worker-src 'self' blob:",
        "child-src 'self' blob:",
      ].join('; '),
    },
  },
}));
