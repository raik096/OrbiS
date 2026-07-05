/**
 * OrbiS — Settings sheet (⚙)
 *
 * Two user controls the power policy honors everywhere (narration-engine):
 *   - "Narrazione AI in anticipo": predictive pre-generation on/off
 *   - "Risparmio energetico": pauses ALL on-device generation
 * Values persist in the profile (storage.js). The section only appears for
 * devices allowed to generate — Archivio devices have nothing to configure.
 */

import profileManager from '../profile-manager.js';
import narrationEngine from '../narration-engine.js';

class SettingsPanel {
  init() {
    if (document.getElementById('settings-panel')) return;

    const btn = document.createElement('button');
    btn.id = 'btn-settings';
    btn.className = 'map-control-btn';
    btn.title = 'Impostazioni';
    btn.setAttribute('aria-label', 'Impostazioni');
    btn.textContent = '⚙';
    document.getElementById('app')?.appendChild(btn);

    const panel = document.createElement('div');
    panel.id = 'settings-panel';
    panel.hidden = true;

    const aiAllowed = narrationEngine.allowedByGate();
    panel.innerHTML = `
      <div class="settings-card">
        <div class="settings-header">
          <strong>Impostazioni</strong>
          <button id="settings-close" aria-label="Chiudi">✕</button>
        </div>
        ${aiAllowed ? `
        <label class="settings-row">
          <span>
            <strong>Narrazione AI in anticipo</strong><br>
            <small>Prepara le storie dei luoghi verso cui stai camminando</small>
          </span>
          <input type="checkbox" id="set-aipreload">
        </label>
        <label class="settings-row">
          <span>
            <strong>Risparmio energetico</strong><br>
            <small>Sospende la generazione AI sul dispositivo</small>
          </span>
          <input type="checkbox" id="set-lowpower">
        </label>` : `
        <p class="settings-note">Modalità Archivio attiva: narrazioni curate e schede storiche, nessuna generazione sul dispositivo.</p>`}
      </div>`;
    document.body.appendChild(panel);

    btn.addEventListener('click', () => {
      panel.hidden = !panel.hidden;
      if (!panel.hidden && aiAllowed) {
        panel.querySelector('#set-aipreload').checked = profileManager.getConfig('aiPreload', true) !== false;
        panel.querySelector('#set-lowpower').checked = profileManager.getConfig('lowPower', false) === true;
      }
    });
    panel.querySelector('#settings-close').addEventListener('click', () => { panel.hidden = true; });

    panel.querySelector('#set-aipreload')?.addEventListener('change', async (e) => {
      await profileManager.setConfig('aiPreload', e.target.checked);
      if (!e.target.checked) narrationEngine.cancelPredictive('setting disabled');
    });
    panel.querySelector('#set-lowpower')?.addEventListener('change', async (e) => {
      await profileManager.setConfig('lowPower', e.target.checked);
      if (e.target.checked) narrationEngine.cancelPredictive('low power');
    });
  }
}

export default SettingsPanel;
