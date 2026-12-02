import type { TerminalId } from '@anvilary/workbench-shared';
import type { Terminal } from '@xterm/xterm';
import type { AgentConnection } from '../../connection/connection.js';
import { writeClipboard } from '../../shared/lib/clipboard.js';
import { extractBufferText } from './terminal-buffer.js';
import { ClipboardSizeError, collectTerminalHistory, MAX_TERMINAL_CLIPBOARD_CHARACTERS } from './terminal-history-copy.js';

export type TerminalClipboardNotice =
  | 'copied' | 'clipboardUnavailable' | 'nothingSelected' | 'selectWithShift' | 'clipboardTooLarge'
  | 'historyCopyFailed' | 'historyCopiedPartial' | 'historyCopiedTui' | 'historyCopiedPartialTui'
  | 'availableBufferCopied' | 'historyCopied';

export class TerminalClipboard {
  private selectionRevision = 0;
  private allSelected = false;
  private disposed = false;
  private lifetime = 0;
  private osc52Op = 0;
  private fitting = false;
  private pending: AbortController | null = null;

  constructor(
    private readonly terminal: Terminal,
    private readonly connection: AgentConnection,
    private readonly terminalId: TerminalId,
    private readonly notify: (notice: TerminalClipboardNotice, type: 'success' | 'error') => void,
  ) {}

  hasSelection(): boolean {
    return this.allSelected || this.terminal.hasSelection();
  }

  canCopySelection(): boolean {
    return this.allSelected || (this.terminal.hasSelection() && this.terminal.getSelection().length > 0);
  }

  beginPointerSelection(): void {
    if (this.allSelected) this.clearSelection();
    else this.selectionRevision++;
  }

  searchQuery(): string {
    return this.allSelected ? '' : this.terminal.getSelection();
  }

  selectAll(): void {
    this.terminal.selectAll();
    this.allSelected = true;
  }

  selectionChanged(): void {
    this.selectionRevision++;
    this.allSelected = false;
  }

  clearSelection(): void {
    this.selectionChanged();
    this.terminal.clearSelection();
  }

  fit(action: () => void): void {
    if (!this.terminal.hasSelection() || this.allSelected) {
      action();
      return;
    }
    // A fit can reflow or trim the selected rows. Keep xterm's selection only
    // if it still represents the same text immediately after the layout change.
    const text = this.terminal.getSelection();
    const { cols, rows } = this.terminal;
    this.fitting = true;
    try {
      action();
      if ((cols !== this.terminal.cols || rows !== this.terminal.rows) && text !== this.terminal.getSelection()) {
        this.clearSelection();
      }
    } finally {
      this.fitting = false;
    }
  }

  resized(): void {
    if (this.fitting) this.selectionRevision++;
    else this.clearSelection();
  }

  cancelCopy(): boolean {
    if (!this.pending || this.pending.signal.aborted) return false;
    this.pending.abort();
    return true;
  }

  deactivate(): void {
    this.lifetime++;
    this.cancelCopy();
    if (this.allSelected) this.clearSelection();
  }

  invalidate(): void {
    this.deactivate();
    this.clearSelection();
  }

  dispose(): void {
    this.disposed = true;
    this.invalidate();
  }

  copySelection(): void {
    if (this.allSelected) {
      void this.copyAll(true);
      return;
    }
    const text = this.terminal.getSelection();
    if (!text) {
      this.notify(this.terminal.modes.mouseTrackingMode !== 'none' ? 'selectWithShift' : 'nothingSelected', 'error');
      return;
    }
    void this.copyText(text, 'copied', true);
  }

  async copyText(text: string, notice: TerminalClipboardNotice = 'copied', clear = false): Promise<void> {
    if (this.disposed) return;
    if (text.length > MAX_TERMINAL_CLIPBOARD_CHARACTERS) {
      this.notify('clipboardTooLarge', 'error');
      return;
    }
    if (text.length === 0) {
      this.notify('nothingSelected', 'error');
      return;
    }
    this.pending?.abort();
    const revision = this.selectionRevision;
    const lifetime = this.lifetime;
    this.osc52Op++;
    const ok = await writeClipboard(text, this.connection.isRemoteClient?.() ?? false);
    if (this.disposed || lifetime !== this.lifetime) return;
    if (ok && clear && revision === this.selectionRevision && text === this.terminal.getSelection()) {
      this.clearSelection();
    }
    this.notify(ok ? notice : 'clipboardUnavailable', ok ? 'success' : 'error');
  }

  async writeOsc52(text: string): Promise<void> {
    if (this.disposed) return;
    if (text.length > MAX_TERMINAL_CLIPBOARD_CHARACTERS) {
      this.notify('clipboardTooLarge', 'error');
      return;
    }
    if (text.length === 0) return;
    this.pending?.abort();
    const lifetime = this.lifetime;
    const op = ++this.osc52Op;
    const ok = await writeClipboard(text, this.connection.isRemoteClient?.() ?? false);
    if (this.disposed || lifetime !== this.lifetime || op !== this.osc52Op) return;
    this.notify(ok ? 'copied' : 'clipboardUnavailable', ok ? 'success' : 'error');
  }

  async copyAll(clear = false): Promise<void> {
    if (this.disposed) return;
    this.pending?.abort();
    this.osc52Op++;
    const operation = new AbortController();
    this.pending = operation;
    const { signal } = operation;
    const revision = this.selectionRevision;
    const alternate = this.terminal.buffer.active.type === 'alternate';
    const prepare = collectTerminalHistory(this.connection, this.terminalId, signal).then(result => {
      signal.throwIfAborted();
      if (result.empty && !result.incomplete) {
        const text = extractBufferText(this.terminal.buffer.active, 0, undefined, MAX_TERMINAL_CLIPBOARD_CHARACTERS);
        // When the archive predates this terminal's output, only the live buffer is available.
        return { text, notice: 'availableBufferCopied' as const };
      }
      const tui = alternate || result.tui;
      const notice: TerminalClipboardNotice = result.incomplete
        ? (tui ? 'historyCopiedPartialTui' : 'historyCopiedPartial')
        : (tui ? 'historyCopiedTui' : 'historyCopied');
      return { text: result.text, notice };
    });
    const payload = prepare.then(({ text }) => {
      if (text.length === 0) throw new Error('No terminal history to copy');
      return text;
    });
    // Clipboard access can fail before it consumes the promised data.
    void payload.catch(() => {});
    try {
      const [ok, { text, notice }] = await Promise.all([
        writeClipboard(payload, this.connection.isRemoteClient?.() ?? false),
        prepare,
      ]);
      if (signal.aborted) return;
      if (!text) {
        this.notify(notice === 'historyCopiedPartial' || notice === 'historyCopiedPartialTui'
          ? 'historyCopyFailed' : 'nothingSelected', 'error');
      } else if (ok) {
        if (clear && this.allSelected && revision === this.selectionRevision) this.clearSelection();
        this.notify(notice, 'success');
      } else {
        this.notify('clipboardUnavailable', 'error');
      }
    } catch (error) {
      if (!signal.aborted) this.notify(error instanceof ClipboardSizeError ? 'clipboardTooLarge' : 'historyCopyFailed', 'error');
    } finally {
      if (this.pending === operation) this.pending = null;
    }
  }
}
