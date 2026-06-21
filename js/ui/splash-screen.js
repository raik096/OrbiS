/**
 * OrbiS — Splash Screen
 * Animated landing screen with branding and geolocation trigger.
 */

import Icons from '../icons.js';

class SplashScreen {
  constructor() {
    this.element = document.getElementById('splash-screen');
    this.errorElement = this.element?.querySelector('.splash-error');
    this.btn = this.element?.querySelector('.splash-btn');
    this.onExplore = null;
  }

  /**
   * Initialize the splash screen.
   * @param {Function} onExplore - Callback when user clicks "Esplora"
   */
  init(onExplore) {
    this.onExplore = onExplore;

    if (this.btn) {
      this.btn.addEventListener('click', () => {
        this.btn.disabled = true;
        this.btn.innerHTML = `
          <div class="loading-spinner"></div>
          <span>Localizzazione in corso...</span>
        `;
        this.onExplore?.();
      });
    }
  }

  /**
   * Show an error message on the splash screen.
   * @param {string} message
   */
  showError(message) {
    if (this.errorElement) {
      this.errorElement.textContent = message;
      this.errorElement.classList.add('visible');
    }

    // Reset button
    if (this.btn) {
      this.btn.disabled = false;
      this.btn.innerHTML = `
        ${Icons.compass}
        <span>Riprova</span>
      `;
    }
  }

  /**
   * Hide the splash screen with a fade-out animation.
   */
  hide() {
    if (this.element) {
      this.element.classList.add('hidden');
      // Remove from DOM after animation
      setTimeout(() => {
        this.element.style.display = 'none';
      }, 600);
    }
  }

  /**
   * Show the splash screen.
   */
  show() {
    if (this.element) {
      this.element.style.display = 'flex';
      this.element.classList.remove('hidden');
    }
  }
}

export default SplashScreen;
