/**
 * OrbiS — Welcome Screen ("L'archivio si apre")
 *
 * Shown ONLY to PASS / accepted-WARN devices, right after the gate, while
 * the full narration model downloads. The animation is driven by REAL
 * progress events from the worker — the bar is the actual download.
 *
 * Rules:
 *   - Skippable after a few seconds: the download continues in background
 *     and narrations swap in when the model becomes ready.
 *   - On failure: clear retry, and "Continua in Modalità Archivio" — the app
 *     NEVER traps the user on a broken loading screen, and a failed download
 *     does NOT change the gate verdict (session-only degrade).
 *   - Reduced-motion aware (see CSS).
 */

const WELCOME_LINES = [
  'C\'è una città sotto la città.',
  'Voci che i secoli non hanno spento.',
  'Stiamo svegliando il narratore…',
];

/** Show the skip button after this long (ms). */
const SKIP_AFTER_MS = 6000;

class WelcomeScreen {
  /** @param {{engine: import('../narration-engine.js').default}} opts */
  constructor({ engine }) {
    this._engine = engine;
    this._el = null;
    this._lineTimer = null;
  }

  /**
   * Run the welcome + download flow. Resolves when the model is ready, the
   * user skips, or the user chooses Archivio after a failure. Never rejects.
   * @returns {Promise<'ready'|'skipped'|'archivio'>}
   */
  run() {
    return new Promise((resolve) => {
      this._resolve = (outcome) => {
        clearInterval(this._lineTimer);
        this._el.classList.add('is-leaving');
        setTimeout(() => this._el.remove(), 500);
        resolve(outcome);
      };
      this._mount();
      this._start();
    });
  }

  _mount() {
    this._el = document.createElement('div');
    this._el.id = 'welcome-screen';
    this._el.setAttribute('role', 'status');
    this._el.innerHTML = `
      <div class="welcome-inner">
        <div class="welcome-glyph">👻</div>
        <p class="welcome-line" id="welcome-line">${WELCOME_LINES[0]}</p>
        <div class="welcome-progress-track">
          <div class="welcome-progress-bar" id="welcome-bar" style="width:0%"></div>
        </div>
        <p class="welcome-detail" id="welcome-detail">Preparo il narratore — il modello si scarica una sola volta.</p>
        <div class="welcome-actions" id="welcome-actions" hidden></div>
      </div>`;
    document.body.appendChild(this._el);

    // Slow rotation of the atmosphere lines while downloading.
    let i = 0;
    this._lineTimer = setInterval(() => {
      i = (i + 1) % WELCOME_LINES.length;
      const el = this._el.querySelector('#welcome-line');
      if (el) el.textContent = WELCOME_LINES[i];
    }, 5000);
  }

  async _start() {
    const bar = () => this._el.querySelector('#welcome-bar');
    const detail = () => this._el.querySelector('#welcome-detail');

    // Skip appears once the wait is real — download keeps running behind.
    setTimeout(() => {
      if (!this._el.isConnected) return;
      const actions = this._el.querySelector('#welcome-actions');
      if (actions && !actions.childElementCount) {
        actions.hidden = false;
        actions.innerHTML = '<button class="gate-btn gate-btn--ghost" id="welcome-skip">Entra subito — il narratore ti raggiunge</button>';
        actions.querySelector('#welcome-skip').addEventListener('click', () => this._resolve('skipped'));
      }
    }, SKIP_AFTER_MS);

    const ok = await this._engine.ensureModel((evt) => {
      if (!this._el.isConnected) return;
      if (evt.type === 'progress' && evt.progress != null && /onnx/.test(evt.file || '')) {
        bar().style.width = `${Math.round(evt.progress)}%`;
        detail().textContent = `Scarico il narratore… ${Math.round(evt.progress)}%`;
      }
      if (evt.type === 'model_ready') bar().style.width = '100%';
    });

    if (!this._el.isConnected) return; // already skipped

    if (ok) {
      detail().textContent = 'Il narratore è sveglio.';
      setTimeout(() => this._resolve('ready'), 700);
    } else {
      this._showFailure();
    }
  }

  _showFailure() {
    clearInterval(this._lineTimer);
    this._el.querySelector('#welcome-line').textContent = 'Il narratore non risponde.';
    this._el.querySelector('#welcome-detail').textContent =
      'Download non riuscito (rete instabile?). Puoi riprovare, oppure esplorare subito con le narrazioni d\'archivio.';
    const actions = this._el.querySelector('#welcome-actions');
    actions.hidden = false;
    actions.innerHTML = `
      <button class="gate-btn gate-btn--primary" id="welcome-retry">Riprova</button>
      <button class="gate-btn gate-btn--ghost" id="welcome-archivio">Continua in Modalità Archivio</button>`;
    actions.querySelector('#welcome-retry').addEventListener('click', async () => {
      actions.hidden = true;
      actions.innerHTML = '';
      this._el.querySelector('#welcome-line').textContent = WELCOME_LINES[0];
      const ok = await this._engine.retryModel((evt) => {
        if (evt.type === 'progress' && evt.progress != null && /onnx/.test(evt.file || '')) {
          this._el.querySelector('#welcome-bar').style.width = `${Math.round(evt.progress)}%`;
          this._el.querySelector('#welcome-detail').textContent = `Scarico il narratore… ${Math.round(evt.progress)}%`;
        }
      });
      if (ok) this._resolve('ready');
      else this._showFailure();
    });
    actions.querySelector('#welcome-archivio').addEventListener('click', () => this._resolve('archivio'));
  }
}

export default WelcomeScreen;
