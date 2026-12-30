const FOCUSABLE_SELECTOR = [
  'button:not([disabled])',
  '[href]',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

/**
 * Pure helper returning visible focusable descendants inside a modal element.
 */
export function getFocusableElements(container) {
  if (!container || typeof container.querySelectorAll !== 'function') {
    return [];
  }
  return Array.from(container.querySelectorAll(FOCUSABLE_SELECTOR)).filter(
    (node) => !node.hasAttribute('hidden') && node.getAttribute('aria-hidden') !== 'true',
  );
}

/**
 * Manages focus capture, Tab trapping, and focus restoration for accessible modals.
 */
export class DialogFocusController {
  constructor() {
    this._activeContainer = null;
    this._returnFocusEl = null;
    this._onKeyDown = this._handleKeyDown.bind(this);
  }

  activate(container) {
    if (this._activeContainer === container) {
      return;
    }
    this.deactivate();

    if (!container) {
      return;
    }

    this._activeContainer = container;
    this._returnFocusEl =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    document.addEventListener('keydown', this._onKeyDown);

    const focusables = getFocusableElements(container);
    if (focusables.length > 0) {
      window.requestAnimationFrame(() => focusables[0].focus());
    }
  }

  deactivate() {
    if (!this._activeContainer) {
      return;
    }
    document.removeEventListener('keydown', this._onKeyDown);
    const restoreEl = this._returnFocusEl;
    this._activeContainer = null;
    this._returnFocusEl = null;
    if (restoreEl && restoreEl.isConnected && typeof restoreEl.focus === 'function') {
      restoreEl.focus();
    }
  }

  _handleKeyDown(event) {
    if (event.key !== 'Tab' || !this._activeContainer) {
      return;
    }

    const focusables = getFocusableElements(this._activeContainer);
    if (focusables.length === 0) {
      return;
    }

    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement;

    if (event.shiftKey) {
      if (active === first || !this._activeContainer.contains(active)) {
        event.preventDefault();
        last.focus();
      }
    } else if (active === last || !this._activeContainer.contains(active)) {
      event.preventDefault();
      first.focus();
    }
  }
}
