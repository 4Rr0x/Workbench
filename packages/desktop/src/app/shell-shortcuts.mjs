/**
 * Keyboard shortcuts handled by the desktop shell itself.
 */

import { createTabShortcutState } from '../../../../packages/shared/src/workspaces/tab-shortcuts.mjs';

export function createDesktopShortcut({ win, send }) {
  const tabState = createTabShortcutState({ isMac: process.platform === 'darwin' });
  let activeSourceId;

  function reset() {
    activeSourceId = undefined;
    tabState.reset();
  }

  function desktopShortcut(event, input, context = {}) {
    const source = context?.source ?? 'view';
    const sourceId = context?.sourceId;

    if (input.type === 'keyDown' && !input.isAutoRepeat) {
      if (input.key === 'F11') {
        reset();
        if (source === 'window') send({ type: 'reset-tab-shortcuts' });
        event.preventDefault();
        win.setFullScreen(!win.isFullScreen());
        return;
      }
      if (input.control && (input.key === 'Tab' || input.key === 'PageUp' || input.key === 'PageDown')) {
        reset();
        if (source === 'window') send({ type: 'reset-tab-shortcuts' });
        event.preventDefault();
        send({ type: 'tab-shortcut', direction: input.shift || input.key === 'PageUp' ? -1 : 1 });
        return;
      }
    }

    // Main window renderer handles Ctrl+T / Ctrl+T+W / Ctrl+W / Ctrl+Shift+T in DOM
    // without calling before-input-event preventDefault(), which suppresses keyUp in Electron 45.
    if (source === 'window') return;

    if (sourceId !== undefined && activeSourceId !== undefined && activeSourceId !== sourceId) {
      tabState.reset();
    }
    if (sourceId !== undefined) {
      activeSourceId = sourceId;
    }

    const hasAltGr = Array.isArray(input.modifiers)
      && input.modifiers.some((m) => typeof m === 'string' && m.toLowerCase() === 'altgraph');

    // Do not call event.preventDefault() on T/W before-input-event so Electron emits keyUp cleanly.
    const result = tabState.handleEvent({
      type: input.type,
      key: input.key,
      code: input.code,
      control: input.control,
      meta: input.meta,
      shift: input.shift,
      alt: input.alt,
      altGraph: hasAltGr,
      repeat: input.isAutoRepeat,
    });
    if (result.action) {
      send({ type: result.action });
    }
  }

  desktopShortcut.reset = reset;
  return desktopShortcut;
}
