/**
 * OrbiS — Gate Screen ("Controllo del dispositivo")
 *
 * Game-style system-requirements check, shown once on first launch, before
 * anything else. Honest framing: OrbiS runs its historical AI on YOUR phone,
 * tuned for mid-range and newer devices — this screen finds out, empirically,
 * whether this one is up to it.
 *
 * States: intro → probing (live progress) → verdict (pass | warn | fail).
 * FAIL is never a dead end: it offers "Modalità Archivio" (pre-generated
 * narrations + Wikidata descriptions — the app's complete current experience).
 *
 * All animation respects prefers-reduced-motion (see style.css).
 */

import { computeVerdict } from '../gate/device-gate.js';

const STAGE_LABELS = {
  boot: 'Preparazione del collaudo…',
  load: 'Scarico il modello di prova…',
  'gen-cold': 'Prima narrazione di collaudo…',
  'gen-warm': 'Seconda narrazione di collaudo…',
};

class GateScreen {
  /**
   * @param {Object} opts
   * @param {Object} opts.config    - GATE_CONFIG
   * @param {(onProgress: Function) => Promise<Object>} opts.runProbe
   */
  constructor({ config, runProbe }) {
    this._config = config;
    this._runProbe = runProbe;
    this._el = null;
  }

  /**
   * Show the screen and run the whole flow.
   * @returns {Promise<{verdict:string, metrics:Object|null, decisive:boolean, acceptedWarn:boolean}>}
   */
  run() {
    return new Promise((resolve) => {
      this._resolve = resolve;
      this._mount();
      this._showIntro();
    });
  }

  // ---------------------------------------------------------------------------

  _mount() {
    this._el = document.createElement('div');
    this._el.id = 'gate-screen';
    this._el.setAttribute('role', 'dialog');
    this._el.setAttribute('aria-label', 'Controllo del dispositivo');
    document.body.appendChild(this._el);
  }

  _finish(outcome) {
    this._el.classList.add('is-leaving');
    setTimeout(() => this._el.remove(), 450);
    this._resolve(outcome);
  }

  _render(html) {
    this._el.innerHTML = `<div class="gate-card">${html}</div>`;
  }

  // ---------------------------------------------------------------------------
  // States
  // ---------------------------------------------------------------------------

  _showIntro() {
    this._render(`
      <div class="gate-glyph">🜁</div>
      <h1 class="gate-title">Controllo del dispositivo</h1>
      <p class="gate-lead">
        OrbiS evoca i fantasmi della storia direttamente sul tuo telefono:
        l'intelligenza che li narra gira <strong>sul dispositivo</strong>,
        non su un server.
      </p>
      <p class="gate-lead">
        Per questo serve un telefono all'altezza — OrbiS è calibrato per
        dispositivi di <strong>fascia media e superiore</strong>. Un breve
        collaudo reale (una narrazione di prova) misura il tuo.
      </p>
      <p class="gate-note">
        Il collaudo scarica un modello di prova di ~${this._config.CANARY_DOWNLOAD_MB} MB,
        una sola volta. Meglio sotto Wi-Fi.
      </p>
      <button class="gate-btn gate-btn--primary" id="gate-start">Avvia il collaudo</button>
    `);
    this._el.querySelector('#gate-start').addEventListener('click', () => this._probe());
  }

  async _probe() {
    this._render(`
      <div class="gate-glyph gate-glyph--pulse">🜁</div>
      <h1 class="gate-title">Collaudo in corso…</h1>
      <p class="gate-stage" id="gate-stage">${STAGE_LABELS.boot}</p>
      <div class="gate-progress-track"><div class="gate-progress-bar" id="gate-bar" style="width:0%"></div></div>
      <p class="gate-note">Tieni l'app aperta: bastano pochi minuti.</p>
    `);

    const stageEl = () => this._el.querySelector('#gate-stage');
    const barEl = () => this._el.querySelector('#gate-bar');

    const result = await this._runProbe((msg) => {
      if (msg.type === 'stage' && STAGE_LABELS[msg.stage]) {
        stageEl().textContent = STAGE_LABELS[msg.stage];
        if (msg.stage !== 'load') barEl().style.width = '100%';
      }
      if (msg.type === 'progress' && msg.progress != null) {
        barEl().style.width = `${msg.progress}%`;
      }
    });

    if (result.ok) {
      const { verdict, metrics } = computeVerdict(result.probe);
      if (verdict === 'pass') this._showPass(metrics);
      else if (verdict === 'warn') this._showWarn(metrics);
      else this._showFail({ metrics, decisive: true, reason: 'slow' });
    } else {
      this._showFail({
        metrics: null,
        decisive: !!result.decisive,
        reason: result.kind === 'OOM' ? 'oom'
          : result.kind === 'CRASH' ? 'crash'
          : 'network',
      });
    }
  }

  _showPass(metrics) {
    this._render(`
      <div class="gate-glyph gate-glyph--pass">✓</div>
      <h1 class="gate-title">Il tuo dispositivo è pronto</h1>
      <p class="gate-lead">Narrazione stimata in ~${metrics.estimatedFullS}s.
        I fantasmi della storia ti aspettano.</p>
      <button class="gate-btn gate-btn--primary" id="gate-continue">Inizia l'esplorazione</button>
    `);
    this._el.querySelector('#gate-continue').addEventListener('click', () =>
      this._finish({ verdict: 'pass', metrics, decisive: true, acceptedWarn: false }));
  }

  _showWarn(metrics) {
    this._render(`
      <div class="gate-glyph gate-glyph--warn">△</div>
      <h1 class="gate-title">Giocabile, ma con calma</h1>
      <p class="gate-lead">
        Il tuo dispositivo può evocare le narrazioni, ma con tempi lunghi:
        stimiamo ~${metrics.estimatedFullS} secondi l'una. L'esperienza
        completa funziona — richiede solo pazienza.
      </p>
      <button class="gate-btn gate-btn--primary" id="gate-accept">Va bene, continua</button>
      <button class="gate-btn gate-btn--ghost" id="gate-degraded">Preferisco la Modalità Archivio</button>
    `);
    this._el.querySelector('#gate-accept').addEventListener('click', () =>
      this._finish({ verdict: 'warn', metrics, decisive: true, acceptedWarn: true }));
    this._el.querySelector('#gate-degraded').addEventListener('click', () =>
      this._finish({ verdict: 'warn', metrics, decisive: true, acceptedWarn: false }));
  }

  _showFail({ metrics, decisive, reason }) {
    const explain = {
      slow: 'La prova ha funzionato, ma i tempi superano quelli di un\'esperienza godibile.',
      oom: 'La memoria disponibile non basta per il modello narrativo.',
      crash: 'Il motore narrativo non riesce ad avviarsi su questo dispositivo.',
      network: 'Non siamo riusciti a completare il collaudo (rete lenta o assente). Riproveremo al prossimo avvio.',
    }[reason];

    this._render(`
      <div class="gate-glyph gate-glyph--fail">◇</div>
      <h1 class="gate-title">Il tuo dispositivo non soddisfa i requisiti</h1>
      <p class="gate-lead">${explain}</p>
      <p class="gate-lead">
        Niente panico: OrbiS funziona comunque in <strong>Modalità
        Archivio</strong> — narrazioni curate e schede storiche per ogni luogo
        che scoprirai camminando. Tutta l'esplorazione, tutti i trofei.
      </p>
      ${reason === 'network' ? '<button class="gate-btn gate-btn--primary" id="gate-retry">Riprova il collaudo</button>' : ''}
      <button class="gate-btn ${reason === 'network' ? 'gate-btn--ghost' : 'gate-btn--primary'}" id="gate-archive">
        Continua in Modalità Archivio
      </button>
    `);

    this._el.querySelector('#gate-retry')?.addEventListener('click', () => this._probe());
    this._el.querySelector('#gate-archive').addEventListener('click', () =>
      this._finish({ verdict: 'fail', metrics, decisive, acceptedWarn: false }));
  }
}

export default GateScreen;
