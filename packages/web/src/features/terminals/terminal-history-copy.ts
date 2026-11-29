import {
  type ServerTerminalHistoryDataMessage,
  type TerminalHistoryCopyCursor,
  type TerminalId,
} from '@anvilary/workbench-shared';
import type { AgentConnection } from '../../connection/connection.js';

// Match the native text limit in the desktop IPC policy.
export const MAX_TERMINAL_CLIPBOARD_CHARACTERS = 25_000_000;
const COPY_PAGE_TIMEOUT_MS = 15_000;
const MAX_COPY_PAGES = 1_000_001;
const SCREEN_REWRITE = /\x1b\[(?:\?(?:47|1047|1049)[hl]|[\d;]*[Hf]|[23]J)/;
const ANSI = /\x1b\[[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[P^_X][^\x1b]*\x1b\\|\x1b[\x20-\x2f]*[\x30-\x7e]/g;
const CONTROLS = /[\x00-\x08\x0b-\x0c\x0e-\x1f\x7f]/g;

export class ClipboardSizeError extends Error {}

export function cleanHistoryLine(raw: string): string {
  const text = raw.replace(ANSI, '').replace(CONTROLS, '');
  // PTYs commonly emit CRLF. Only an interior CR indicates a line rewrite.
  const line = text.endsWith('\r') ? text.slice(0, -1) : text;
  return line.slice(line.lastIndexOf('\r') + 1);
}

export function containsTuiMarkers(lines: readonly string[]): boolean {
  return lines.some(line => SCREEN_REWRITE.test(line));
}

function requestCopyPage(
  connection: AgentConnection,
  terminalId: TerminalId,
  copy: 'start' | TerminalHistoryCopyCursor,
  signal: AbortSignal,
): Promise<ServerTerminalHistoryDataMessage> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const requestId = crypto.randomUUID();
    const fail = () => {
      cleanup();
      reject(new Error('Terminal history copy interrupted'));
    };
    const offMessage = connection.onMessage(message => {
      if (!('terminalId' in message) || message.terminalId !== terminalId) return;
      if (message.type === 'terminal.closed') { fail(); return; }
      if (message.type !== 'terminal.history.data' && message.type !== 'terminal.history.error') return;
      if (message.requestId !== requestId) return;
      if (message.type === 'terminal.history.error' || !message.copy) { fail(); return; }
      cleanup();
      resolve(message);
    });
    const offStatus = connection.onStatus(status => { if (status !== 'open') fail(); });
    const timer = window.setTimeout(fail, COPY_PAGE_TIMEOUT_MS);
    function cleanup() {
      window.clearTimeout(timer);
      offMessage();
      offStatus();
      signal.removeEventListener('abort', fail);
    }
    signal.addEventListener('abort', fail, { once: true });
    if (!connection.sendImmediate({ type: 'terminal.history.page', terminalId, requestId, page: 0, copy })) fail();
  });
}

export async function collectTerminalHistory(
  connection: AgentConnection,
  terminalId: TerminalId,
  signal: AbortSignal,
): Promise<{ text: string; incomplete: boolean; tui: boolean; empty: boolean }> {
  let cursor: 'start' | TerminalHistoryCopyCursor = 'start';
  const parts: string[] = [];
  let characters = 0;
  let hasLines = false;
  let incomplete = false;
  let tui = false;
  let empty = false;
  let tail = '';
  for (let i = 0; i < MAX_COPY_PAGES; i++) {
    const page = await requestCopyPage(connection, terminalId, cursor, signal);
    signal.throwIfAborted();
    const next = page.copy!;
    if (cursor === 'start') {
      tail = page.copyTail ?? '';
      empty = page.totalLines === 0 && tail.length === 0;
    } else if (next.token !== cursor.token || next.nextLine < cursor.nextLine ||
        (page.hasMore && next.nextLine === cursor.nextLine)) {
      throw new Error('Invalid terminal history cursor');
    }
    incomplete ||= Boolean(page.incomplete || page.prunedLines || page.droppedBytes);
    tui ||= containsTuiMarkers(page.lines);
    const lines: string[] = [];
    for (const raw of page.lines) {
      const line = cleanHistoryLine(raw);
      characters += line.length + (hasLines ? 1 : 0);
      if (characters > MAX_TERMINAL_CLIPBOARD_CHARACTERS) throw new ClipboardSizeError();
      lines.push(line);
      hasLines = true;
    }
    if (lines.length > 0) parts.push(lines.join('\n'));
    if (!page.hasMore) {
      if (tail) {
        tui ||= containsTuiMarkers([tail]);
        const text = cleanHistoryLine(tail);
        if (characters + text.length + (hasLines ? 1 : 0) > MAX_TERMINAL_CLIPBOARD_CHARACTERS) {
          throw new ClipboardSizeError();
        }
        parts.push(text);
      }
      return { text: parts.join('\n'), incomplete, tui, empty };
    }
    cursor = next;
  }
  throw new Error('Terminal history page limit exceeded');
}
