/**
 * Shared state machine for tab keyboard shortcuts:
 * - Ctrl+T -> new-tab-shortcut (opens terminal on release if W was not pressed)
 * - Ctrl+T+W -> new-browser-tab-shortcut (opens browser tab on W while Ctrl+T is held, cancels terminal)
 * - Ctrl+W -> close-shortcut (closes active tab immediately when T is not held)
 * - Ctrl+Shift+T -> reopen-tab-shortcut (reopens closed tab immediately)
 */

export const BLOCKING_SHORTCUT_SELECTOR =
  '[role="dialog"], [role="menu"], .wb-tab-name-input, .agency-inline-rename-input, .wb-browser-dest-picker';

export function hasBlockingShortcutOverlay(doc = typeof document !== 'undefined' ? document : null) {
  return Boolean(doc?.querySelector?.(BLOCKING_SHORTCUT_SELECTOR));
}

export function matchesShortcutKey(key, code, expectedKey, expectedCode) {
  if (key === expectedKey) return true;
  // Non-Latin keyboard layouts may emit non-ASCII localized key while physical code stays KeyT/KeyW.
  // Exclude ASCII punctuation/controls (e.g. Dvorak ',' on KeyW) so Ctrl+, still opens Settings.
  return !/^[\x00-\x7f]$/.test(key) && code === expectedCode;
}

export function getBrowserRefreshAction(input, isMac = false) {
  const hasAltGr = Array.isArray(input?.modifiers)
    ? input.modifiers.some((m) => typeof m === 'string' && m.toLowerCase() === 'altgraph')
    : Boolean(input?.altGraph);
  if (!input || input.type !== 'keyDown' || input.repeat || input.isAutoRepeat || input.alt || hasAltGr) return null;
  const key = typeof input.key === 'string' ? input.key.toLowerCase() : '';
  const code = typeof input.code === 'string' ? input.code : '';
  const isF5 = key === 'f5' || code === 'F5';
  const control = Boolean(input.control ?? input.ctrlKey);
  const meta = Boolean(input.meta ?? input.metaKey);
  const shift = Boolean(input.shift ?? input.shiftKey);
  const primaryMod = (control && !meta) || (isMac && meta && !control);
  if (isF5 && !control && !meta && !shift) {
    return 'reload';
  }
  if (isF5 && primaryMod && !shift) {
    return 'reload-ignoring-cache';
  }
  if (matchesShortcutKey(key, code, 'r', 'KeyR') && primaryMod) {
    return shift ? 'reload-ignoring-cache' : 'reload';
  }
  return null;
}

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
