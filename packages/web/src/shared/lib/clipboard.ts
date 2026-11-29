/**
 * Unified clipboard bridge for Workbench.
 *
 * In local Electron desktop runtime, delegates text operations to Electron's
 * native clipboard via `workbench.command`, bypassing Chromium document focus
 * restrictions and sandbox permission hurdles.
 *
 * In browser-only or remote client environments, transparently falls back to
 * `navigator.clipboard`.
 */

export async function writeClipboard(text: string | Promise<string>, isRemoteClient = false): Promise<boolean> {
  // 1. Local Electron desktop bridge
  if (
    !isRemoteClient &&
    typeof window !== 'undefined' &&
    window.workbench?.command
  ) {
    try {
      const res = (await window.workbench.command({
        type: 'write-clipboard-text',
        text: typeof text === 'string' ? text : await text,
      })) as { ok?: boolean; error?: string } | undefined;
      if (res && res.ok) {
        return true;
      }
    } catch {
      // Fall through to browser clipboard API if desktop IPC failed
    }
  }

  // 2. Standard Browser Clipboard API fallback
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      if (typeof text !== 'string' && typeof ClipboardItem === 'function' && typeof navigator.clipboard.write === 'function') {
        // Register the write during the user gesture. The terminal archive can
        // take multiple round trips to prepare, and some browsers require activation.
        const contents = text.then(value => new Blob([value], { type: 'text/plain' }));
        void contents.catch(() => {}); // The browser can reject before consuming it.
        await navigator.clipboard.write([new ClipboardItem({ 'text/plain': contents })]);
      } else {
        await navigator.clipboard.writeText(typeof text === 'string' ? text : await text);
      }
      return true;
    } catch {
      return false;
    }
  }

  return false;
}

export async function readClipboard(isRemoteClient = false): Promise<string | null> {
  // 1. Local Electron desktop bridge
  if (
    !isRemoteClient &&
    typeof window !== 'undefined' &&
    window.workbench?.command
  ) {
    try {
      const res = (await window.workbench.command({
        type: 'read-clipboard-text',
      })) as { ok?: boolean; text?: string; error?: string } | undefined;
      if (res && res.ok && typeof res.text === 'string') {
        return res.text;
      }
    } catch {
      // Fall through
    }
  }

  // 2. Standard Browser Clipboard API fallback
  if (typeof navigator !== 'undefined' && navigator.clipboard?.readText) {
    try {
      return await navigator.clipboard.readText();
    } catch {
      return null;
    }
  }

  return null;
}
