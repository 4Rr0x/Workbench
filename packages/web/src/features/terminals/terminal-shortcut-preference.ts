import { readStored, writeStored } from '../../shared/lib/window-prefs.js';

const KEY = 'workbench.terminal-ctrl-a';
const TAB_SHORTCUTS_KEY = 'workbench.terminal-tab-shortcuts';
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

export function subscribeTerminalShortcutPrefs(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function terminalCtrlAPassthrough(): boolean {
  return readStored(KEY, 'select', raw => raw === 'send' || raw === 'select' ? raw : null) === 'send';
}

export function setTerminalCtrlAPassthrough(passthrough: boolean): void {
  writeStored(KEY, passthrough ? 'send' : 'select');
  notify();
}

export function terminalTabShortcutPassthrough(): boolean {
  return readStored(TAB_SHORTCUTS_KEY, 'app', raw => raw === 'send' || raw === 'app' ? raw : null) === 'send';
}

export function setTerminalTabShortcutPassthrough(passthrough: boolean): void {
  writeStored(TAB_SHORTCUTS_KEY, passthrough ? 'send' : 'app');
  notify();
}
