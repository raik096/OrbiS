/**
 * OrbiS — AI Benchmark Panel (dev measurement screen)
 *
 * Fullscreen overlay that drives js/workers/bench-worker.js on a REAL device
 * and displays every metric on-screen (no adb required to read results):
 *
 *   worker init → model download (size/source/time) → cold generation →
 *   warm generation → tokens/sec → memory signals → device info
 *
 * Crashes and OOM show as a clear FAIL card. A "Copy JSON" button exports
 * the full result object for reporting.
 *
 * Opened from the Developer Test Mode panel ("🧪 AI Bench"). Not part of any
 * user-facing flow; the shipped narration path (pre-generated packs) is
 * untouched.
 */

const ROWS = [
  ['device',    'Dispositivo'],
  ['wasmAsset', 'Runtime WASM (/ort/)'],
  ['workerInit','Init worker'],
  ['download',  'Modello (download)'],
  ['modelLoad', 'Caricamento modello'],
  ['cold',      'Prima narrazione (cold)'],
  ['warm',      'Seconda narrazione (warm)'],
  ['tps',       'Velocità (token/s)'],
  ['memory',    'Segnale memoria'],
];

class BenchPanel {
  constructor() {
    this._el = null;
    this._worker = null;
    this._results = { startedAt: null, device: null, phases: {} };
    this._tCreate = 0;
  }

  open() {
    if (this._el) { this._el.hidden = false; return; }

    this._el = document.createElement('div');
    this._el.id = 'bench-panel';
    this._el.innerHTML = `
      <div class="bench-header">
        <strong>🧪 AI Benchmark — Qwen2.5-0.5B q4 / WASM</strong>
        <button id="bench-close" aria-label="Chiudi">✕</button>
      </div>
      <div class="bench-status" id="bench-status">Pronto. Il download del modello è ~750 MB: usa il Wi-Fi.</div>
      <table class="bench-table">
        ${ROWS.map(([k, label]) => `
          <tr><td>${label}</td><td id="bench-${k}" class="bench-val">—</td></tr>`).join('')}
      </table>
      <div class="bench-narration" id="bench-narration" hidden></div>
      <div class="bench-fail" id="bench-fail" hidden></div>
      <div class="bench-actions">
        <button class="dev-btn dev-btn--primary" id="bench-run">▶ Esegui benchmark</button>
        <button class="dev-btn dev-btn--ghost" id="bench-copy" disabled>📋 Copia JSON</button>
      </div>`;
    document.body.appendChild(this._el);

    this._el.querySelector('#bench-close').addEventListener('click', () => this._close());
    this._el.querySelector('#bench-run').addEventListener('click', () => this._run());
    this._el.querySelector('#bench-copy').addEventListener('click', () => this._copy());

    this._fillDeviceInfo();
  }

  // -------------------------------------------------------------------------

  _set(key, text, cls = '') {
    const cell = this._el.querySelector(`#bench-${key}`);
    if (cell) { cell.textContent = text; cell.className = `bench-val ${cls}`; }
  }

  _status(msg) {
    this._el.querySelector('#bench-status').textContent = msg;
  }

  /**
   * Device signals readable from a WebView — and only those. What is NOT
   * readable: total device RAM, process RSS, native/wasm allocations.
   * navigator.deviceMemory is coarse (0.25–8, capped at 8) but is the only
   * RAM-adjacent signal a gate could use without a native plugin.
   */
  _fillDeviceInfo() {
    const device = {
      userAgent: navigator.userAgent,
      deviceMemoryGB: navigator.deviceMemory ?? null, // capped at 8, may be absent
      hardwareConcurrency: navigator.hardwareConcurrency ?? null,
      jsHeapLimitMB: performance.memory
        ? Math.round(performance.memory.jsHeapSizeLimit / 1048576)
        : null,
    };
    this._results.device = device;
    this._set('device',
      `${device.deviceMemoryGB ?? '?'} GB (cap 8) · ${device.hardwareConcurrency ?? '?'} core · heap limit ${device.jsHeapLimitMB ?? '?'} MB`);
  }

  _pageHeap() {
    return performance.memory
      ? Math.round(performance.memory.usedJSHeapSize / 1048576)
      : null;
  }

  // -------------------------------------------------------------------------

  async _run() {
    this._el.querySelector('#bench-run').disabled = true;
    this._el.querySelector('#bench-fail').hidden = true;
    this._results.startedAt = new Date().toISOString();

    // Preflight: the ORT wasm must be present (dev server middleware, or
    // dist/ort in a VITE_AI_BENCH=1 build).
    try {
      const head = await fetch('/ort/ort-wasm-simd-threaded.asyncify.wasm', { method: 'HEAD' });
      // Dev servers answer missing paths with the SPA index (200 text/html):
      // only a wasm content-type proves the binary is really there.
      const type = head.headers.get('content-type') || '';
      if (!head.ok || !type.includes('wasm')) throw new Error(`${head.status} ${type}`);
      this._set('wasmAsset', 'presente ✓', 'ok');
    } catch {
      this._set('wasmAsset', 'MANCANTE — ricompila con VITE_AI_BENCH=1', 'fail');
      this._status('Interrotto: runtime WASM non incluso nella build.');
      this._el.querySelector('#bench-run').disabled = false;
      return;
    }

    this._status('Avvio worker…');
    this._tCreate = performance.now();
    // Static specifier ON PURPOSE: the bench worker must be bundled into this
    // (measurement) build. The shipped app never imports this module.
    this._worker = new Worker(new URL('../workers/bench-worker.js', import.meta.url), { type: 'module' });

    this._worker.addEventListener('message', (e) => this._onMessage(e.data));
    this._worker.addEventListener('error', (e) => {
      e.preventDefault?.();
      this._fail({ kind: 'CRASH', stage: 'worker', message: e.message || 'uncaught worker error' });
    });
  }

  _onMessage(msg) {
    const R = this._results.phases;

    switch (msg.type) {
      case 'boot': {
        const ms = Math.round(performance.now() - this._tCreate);
        R.workerInitMs = ms;
        R.workerHeap = msg.heap;
        this._set('workerInit', `${ms} ms`, 'ok');
        this._status('Worker attivo. Carico il modello…');
        this._tLoad = performance.now();
        this._worker.postMessage({ cmd: 'load' });
        break;
      }
      case 'progress': {
        if (msg.progress != null) {
          this._set('download', `${msg.file.split('/').pop().slice(0, 28)} ${msg.progress}%`);
        }
        break;
      }
      case 'model_ready': {
        R.modelLoadMs = msg.loadMs;
        R.modelTotalMB = msg.totalMB;
        R.modelTransferredMB = msg.transferredMB;
        R.modelFromCache = msg.fromCache;
        this._set('download', msg.fromCache
          ? `${msg.totalMB} MB — dalla cache locale`
          : `${msg.transferredMB} MB trasferiti (${msg.totalMB} MB totali)`, 'ok');
        this._set('modelLoad', `${(msg.loadMs / 1000).toFixed(1)} s`, 'ok');
        this._noteHeap(msg.heap);
        this._status('Modello pronto. Prima narrazione (cold)…');
        this._worker.postMessage({ cmd: 'generate', label: 'cold' });
        break;
      }
      case 'gen_result': {
        R[msg.label] = { ms: msg.ms, tokens: msg.tokens, tokensPerSec: msg.tokensPerSec, text: msg.text };
        const secs = (msg.ms / 1000).toFixed(1);
        const grade = msg.ms < 4000 ? 'ok' : msg.ms < 10000 ? 'warn' : 'fail';
        this._set(msg.label, `${secs} s · ${msg.tokens} token`, grade);
        this._noteHeap(msg.heap);

        const box = this._el.querySelector('#bench-narration');
        box.hidden = false;
        box.textContent = `«${msg.text}»`;

        if (msg.label === 'cold') {
          this._status('Seconda narrazione (warm)…');
          this._worker.postMessage({ cmd: 'generate', label: 'warm' });
        } else {
          const cold = R.cold?.tokensPerSec ?? '?';
          const warm = R.warm?.tokensPerSec ?? '?';
          this._set('tps', `cold ${cold} · warm ${warm}`, 'ok');
          this._status('✅ Benchmark completato. "Copia JSON" per esportare i numeri.');
          this._el.querySelector('#bench-copy').disabled = false;
          this._el.querySelector('#bench-run').disabled = false;
          this._worker.terminate();
          this._worker = null;
        }
        break;
      }
      case 'fail': {
        this._fail(msg);
        break;
      }
    }
  }

  _noteHeap(workerHeap) {
    const page = this._pageHeap();
    const w = workerHeap?.available ? `worker ${workerHeap.usedMB} MB` : 'worker: non esposto';
    this._set('memory', `${w} · pagina ${page ?? '?'} MB (proxy parziale)`);
    this._results.phases.lastHeap = { worker: workerHeap, pageUsedMB: page };
  }

  _fail({ kind, stage, message }) {
    this._results.phases.fail = { kind, stage, message };
    const box = this._el.querySelector('#bench-fail');
    box.hidden = false;
    box.innerHTML = `<strong>FAIL — ${kind}</strong> (fase: ${stage})<br>${message}<br>
      <em>${kind === 'OOM' ? 'Questo dispositivo NON può reggere la generazione on-device: il gate deve escluderlo.' : 'Errore non-OOM: riprova o verifica la rete.'}</em>`;
    this._status('Benchmark interrotto.');
    this._set(stage === 'load' ? 'modelLoad' : 'cold', `FAIL (${kind})`, 'fail');
    this._el.querySelector('#bench-copy').disabled = false;
    this._el.querySelector('#bench-run').disabled = false;
    try { this._worker?.terminate(); } catch (_) { /* already dead */ }
    this._worker = null;
  }

  async _copy() {
    const json = JSON.stringify(this._results, null, 2);
    try {
      await navigator.clipboard.writeText(json);
      this._status('Risultati copiati negli appunti.');
    } catch {
      // Clipboard can be denied in WebViews — show inline as last resort.
      const box = this._el.querySelector('#bench-narration');
      box.hidden = false;
      box.textContent = json;
    }
  }

  _close() {
    try { this._worker?.terminate(); } catch (_) { /* noop */ }
    this._worker = null;
    this._el.hidden = true;
  }
}

export default BenchPanel;
