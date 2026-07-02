/**
 * OrbiS — Trophy Unlock Toast
 *
 * A small celebratory banner that drops from the top of the viewport when
 * achievement-manager fires an unlock. Queues multiple unlocks so trophies
 * earned in the same scan are shown one after another, never overlapping.
 */

const SHOW_MS = 4200;
const GAP_MS = 350;

class TrophyToast {
  constructor() {
    this._el = null;
    this._queue = [];
    this._showing = false;
  }

  /** Create and mount the toast DOM (hidden). */
  init() {
    if (document.getElementById('trophy-toast')) {
      this._el = document.getElementById('trophy-toast');
      return;
    }

    this._el = document.createElement('div');
    this._el.id = 'trophy-toast';
    this._el.setAttribute('role', 'status');
    this._el.setAttribute('aria-live', 'polite');
    document.body.appendChild(this._el);

    this._el.addEventListener('click', () => this._dismissCurrent());
  }

  /**
   * Enqueue a trophy for display.
   * @param {{title:string, icon:string, description:string}} trophy
   */
  show(trophy) {
    if (!this._el) this.init();
    this._queue.push(trophy);
    if (!this._showing) this._next();
  }

  // ---------------------------------------------------------------------------

  _next() {
    const trophy = this._queue.shift();
    if (!trophy) {
      this._showing = false;
      return;
    }
    this._showing = true;

    this._el.innerHTML = `
      <div class="trophy-toast-icon">${trophy.icon || '🏆'}</div>
      <div class="trophy-toast-text">
        <span class="trophy-toast-kicker">Trofeo sbloccato</span>
        <strong class="trophy-toast-title">${this._esc(trophy.title)}</strong>
        <span class="trophy-toast-desc">${this._esc(trophy.description)}</span>
      </div>
    `;

    this._el.classList.add('is-visible');

    this._hideTimer = setTimeout(() => this._dismissCurrent(), SHOW_MS);
  }

  _dismissCurrent() {
    clearTimeout(this._hideTimer);
    this._el.classList.remove('is-visible');
    setTimeout(() => this._next(), GAP_MS);
  }

  _esc(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }
}

export default TrophyToast;
