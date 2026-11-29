import { readStored, writeStored } from '../../shared/lib/window-prefs.js';

const KEY = 'workbench.terminal-ctrl-a';

export function terminalCtrlAPassthrough(): boolean {
  return readStored(KEY, 'select', raw => raw === 'send' || raw === 'select' ? raw : null) === 'send';
}

export function setTerminalCtrlAPassthrough(passthrough: boolean): void {
  writeStored(KEY, passthrough ? 'send' : 'select');
}
