/**
 * Shared state machine for tab keyboard shortcuts:
 * - Ctrl+T -> new-tab-shortcut (opens terminal on release if W was not pressed)
 * - Ctrl+T+W -> new-browser-tab-shortcut (opens browser page selection menu on W while Ctrl+T is held, cancels terminal)
 * - Ctrl+W -> close-shortcut (closes active tab immediately when T is not held)
 * - Ctrl+Shift+T -> reopen-tab-shortcut (reopens closed tab immediately)
 */

import {
  BLOCKING_SHORTCUT_SELECTOR,
  hasBlockingShortcutOverlay,
  matchesShortcutKey,
  getBrowserRefreshAction,
} from '../settings/shortcuts.mjs';

export {
  BLOCKING_SHORTCUT_SELECTOR,
  hasBlockingShortcutOverlay,
  matchesShortcutKey,
  getBrowserRefreshAction,
};

export function createTabShortcutState({ isMac = false } = {}) {
  let tHeld = false;
  let tPendingTerminal = false;
  let wHeld = false;

  function reset() {
    tHeld = false;
    tPendingTerminal = false;
    wHeld = false;
  }

  function handleEvent(input) {
    if (!input || (input.type !== 'keyDown' && input.type !== 'keyUp')) {
      return { action: null, matched: false };
    }
    const key = typeof input.key === 'string' ? input.key.toLowerCase() : '';
    const code = typeof input.code === 'string' ? input.code : '';
    const control = Boolean(input.control);
    const meta = Boolean(input.meta);
    const shift = Boolean(input.shift);
    const alt = Boolean(input.alt);
    const altGraph = Boolean(input.altGraph);
    const repeat = Boolean(input.repeat);
    const primaryMod = (control && !meta) || (isMac && meta && !control);

    const isT = matchesShortcutKey(key, code, 't', 'KeyT');
    const isW = matchesShortcutKey(key, code, 'w', 'KeyW');
    const isPrimaryModKey =
      key === 'control' ||
      code === 'ControlLeft' ||
      code === 'ControlRight' ||
      (isMac && (key === 'meta' || code === 'MetaLeft' || code === 'MetaRight'));
    const isShiftKey = key === 'shift' || code === 'ShiftLeft' || code === 'ShiftRight';

    if (input.type === 'keyUp') {
      if (isT) {
        const shouldOpenTerminal = tPendingTerminal;
        tHeld = false;
        tPendingTerminal = false;
        if (shouldOpenTerminal) {
          return { action: 'new-tab-shortcut', matched: true };
        }
        return { action: null, matched: false };
      }
      if (isW) {
        wHeld = false;
        return { action: null, matched: false };
      }
      if (isPrimaryModKey && !primaryMod) {
        const shouldOpenTerminal = tPendingTerminal;
        reset();
        if (shouldOpenTerminal) {
          return { action: 'new-tab-shortcut', matched: true };
        }
        return { action: null, matched: false };
      }
      return { action: null, matched: false };
    }

    // keyDown
    if (alt || altGraph) {
      if (tHeld || tPendingTerminal || wHeld) reset();
      return { action: null, matched: false };
    }

    if (!primaryMod) {
      if (tHeld || tPendingTerminal || wHeld) reset();
      return { action: null, matched: false };
    }

    if (isW) {
      if (shift) {
        tPendingTerminal = false;
        return { action: null, matched: false };
      }
      if (repeat) {
        return { action: null, matched: true };
      }
      if (wHeld) {
        return { action: null, matched: true };
      }
      wHeld = true;
      if (tHeld) {
        tPendingTerminal = false;
        return { action: 'new-browser-tab-shortcut', matched: true };
      }
      return { action: 'close-shortcut', matched: true };
    }

    if (isT) {
      if (shift) {
        tPendingTerminal = false;
        if (repeat) {
          return { action: null, matched: true };
        }
        return { action: 'reopen-tab-shortcut', matched: true };
      }
      if (repeat) {
        return { action: null, matched: true };
      }
      if (wHeld) {
        return { action: null, matched: true };
      }
      if (!tHeld) {
        tHeld = true;
        tPendingTerminal = true;
      }
      return { action: null, matched: true };
    }

    if (!isPrimaryModKey && !isShiftKey && tPendingTerminal) {
      tPendingTerminal = false;
    }
    return { action: null, matched: false };
  }

  return { handleEvent, reset };
}
