/**
 * OrbiS — Trophy Room ("Sala dei Trofei")
 *
 * Collection-album screen rendered ENTIRELY from
 * achievementManager.getTrophyBoard() — the registry in
 * achievement-manager.js is the only source of truth. Adding a trophy there
 * makes it appear here with progress, rarity styling and unlock date; this
 * file never needs editing.
 *
 * States per card:
 *   unlocked — full art, title, description, date earned; rarity frame;
 *              a ✨ NEW halo if unlocked since the room was last opened
 *              (seen-state persisted via storage.js).
 *   locked   — greyed silhouette + VISIBLE progress bar ("2/3") fed by real
 *              recorded discoveries, so "almost there" pulls the player.
 *
 * Scope: collection trophies only. Streaks/weekly land in the registry as a
 * future `kind` (see the SEAM note there) — this grid needs no change.
 */

import achievementManager from '../achievement-manager.js';
import storage from '../storage.js';

const SEEN_KEY = 'trophy-room-seen';

const RARITY_LABELS = {
  common: 'Comune',
  rare: 'Raro',
  legendary: 'Leggendario',
};

class TrophyRoom {
  constructor() {
    this._el = null;
  }

  /** Mount the launcher button (🏆). Call once at boot. */
  init() {
    if (document.getElementById('btn-trophy-room')) return;
    const btn = document.createElement('button');
    btn.id = 'btn-trophy-room';
    btn.className = 'map-control-btn';
    btn.title = 'Sala dei Trofei';
    btn.setAttribute('aria-label', 'Sala dei Trofei');
    btn.textContent = '🏆';
    document.getElementById('app')?.appendChild(btn);
    btn.addEventListener('click', () => this.open());
  }

  async open() {
    const board = achievementManager.getTrophyBoard();
    const lastSeen = await storage.get(SEEN_KEY, { fallback: null });

    if (this._el) this._el.remove();
    this._el = document.createElement('div');
    this._el.id = 'trophy-room';
    this._el.setAttribute('role', 'dialog');
    this._el.setAttribute('aria-label', 'Sala dei Trofei');

    const unlockedCount = board.filter((t) => t.unlockedAt).length;

    this._el.innerHTML = `
      <div class="troom-header">
        <div>
          <h1 class="troom-title">Sala dei Trofei</h1>
          <p class="troom-subtitle">${unlockedCount} di ${board.length} custoditi</p>
        </div>
        <button class="troom-close" id="troom-close" aria-label="Chiudi">✕</button>
      </div>
      <div class="troom-grid">
        ${board.map((t) => this._card(t, lastSeen)).join('')}
      </div>
      <p class="troom-hint">Cammina: ogni luogo scoperto avvicina un trofeo.</p>
    `;
    document.body.appendChild(this._el);
    this._el.querySelector('#troom-close').addEventListener('click', () => this.close());

    // Everything visible now counts as seen next time.
    await storage.set(SEEN_KEY, new Date().toISOString());
  }

  close() {
    this._el?.classList.add('is-leaving');
    setTimeout(() => { this._el?.remove(); this._el = null; }, 350);
  }

  /** One card, locked or unlocked, straight from board data. */
  _card(t, lastSeen) {
    const unlocked = !!t.unlockedAt;
    const fresh = unlocked && (!lastSeen || t.unlockedAt > lastSeen);
    const pct = Math.round((t.progress / t.target) * 100);
    const art = t.art
      ? `<img class="troom-art" src="${t.art}" alt="">`
      : `<span class="troom-glyph">${t.icon}</span>`;

    if (unlocked) {
      const date = new Date(t.unlockedAt).toLocaleDateString('it-IT', {
        day: 'numeric', month: 'long', year: 'numeric',
      });
      return `
        <article class="troom-card is-unlocked rarity-${t.rarity || 'common'}${fresh ? ' is-fresh' : ''}">
          ${fresh ? '<span class="troom-fresh-badge">✨ Nuovo</span>' : ''}
          <div class="troom-art-wrap">${art}</div>
          <h2 class="troom-card-title">${t.title}</h2>
          <span class="troom-rarity">${RARITY_LABELS[t.rarity] || RARITY_LABELS.common}</span>
          <p class="troom-desc">${t.description}</p>
          <p class="troom-date">Custodito dal ${date}</p>
        </article>`;
    }

    return `
      <article class="troom-card is-locked rarity-${t.rarity || 'common'}">
        <div class="troom-art-wrap">${art}</div>
        <h2 class="troom-card-title">${t.title}</h2>
        <span class="troom-rarity">${RARITY_LABELS[t.rarity] || RARITY_LABELS.common}</span>
        <div class="troom-progress-row">
          <div class="troom-progress-track">
            <div class="troom-progress-bar" style="width:${pct}%"></div>
          </div>
          <span class="troom-progress-label">${t.progress}/${t.target}</span>
        </div>
      </article>`;
  }
}

export default TrophyRoom;
