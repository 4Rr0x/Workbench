/**
 * Keyboard shortcuts handled by the desktop shell and forwarded from native
 * WebContentsViews, driven by the shared customizable shortcut registry.
 */

import {
  matchShortcutBinding,
  parseShortcutsMap,
  resolveShortcutBindings,
} from '../../../../packages/shared/src/settings/shortcuts.mjs';

const VIEW_FORWARDED_ACTIONS = [
  'general.openSettings',
  'general.toggleSidebar',
  'tabs.newTerminal',
  'tabs.newBrowser',
  'tabs.reopenClosed',
  'tabs.close',
  'panes.splitVertical',
  'panes.splitHorizontal',
  'panes.toggleMaximize',
  'panes.close',
  'sessions.openManager',
  'sessions.newAgent',
  'sessions.terminateActive',
];

export function createDesktopShortcut({ win, send }) {
  const isMac = process.platform === 'darwin';
  let resolved = resolveShortcutBindings({});

  function setOverrides(overrides) {
    const parsed = parseShortcutsMap(overrides);
    resolved = resolveShortcutBindings(parsed ?? {});
  }

  function getResolved() {
    return resolved;
  }

  function reset() {}

  function desktopShortcut(event, input, context = {}) {
    const source = context?.source ?? 'view';
    if (!input || input.type !== 'keyDown' || input.isAutoRepeat || input.repeat) return;

    const fullscreenBinding = resolved['general.toggleFullscreen'];
    if (fullscreenBinding && matchShortcutBinding(input, fullscreenBinding, isMac)) {
      if (source === 'window') send({ type: 'reset-tab-shortcuts' });
      event.preventDefault();
      win.setFullScreen(!win.isFullScreen());
      return;
    }

    const nextBinding = resolved['tabs.next'];
    if (
      (nextBinding && matchShortcutBinding(input, nextBinding, isMac)) ||
      (input.control && !input.meta && !input.alt && !input.shift && input.key === 'PageDown')
    ) {
      if (source === 'window') send({ type: 'reset-tab-shortcuts' });
      event.preventDefault();
      send({ type: 'tab-shortcut', direction: 1 });
      return;
    }

    const prevBinding = resolved['tabs.previous'];
    if (
      (prevBinding && matchShortcutBinding(input, prevBinding, isMac)) ||
      (input.control && !input.meta && !input.alt && !input.shift && input.key === 'PageUp')
    ) {
      if (source === 'window') send({ type: 'reset-tab-shortcuts' });
      event.preventDefault();
      send({ type: 'tab-shortcut', direction: -1 });
      return;
    }

    // Main window DOM handles its own configurable shortcuts natively.
    if (source === 'window') return;

    for (const actionId of VIEW_FORWARDED_ACTIONS) {
      const binding = resolved[actionId];
      if (!binding) continue;
      if (matchShortcutBinding(input, binding, isMac)) {
        event.preventDefault();
        send({ type: 'shortcut-action', actionId });
        return;
      }
    }
  }

  desktopShortcut.reset = reset;
  desktopShortcut.setOverrides = setOverrides;
  desktopShortcut.getResolved = getResolved;
  return desktopShortcut;
}
