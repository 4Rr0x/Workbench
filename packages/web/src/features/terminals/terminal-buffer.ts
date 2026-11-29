import type { IBuffer } from '@xterm/xterm';

import { ClipboardSizeError } from './terminal-history-copy.js';

/**
 * Extracts clean text from an xterm buffer within the given line range.
 * Correctly joins wrapped lines without inserting spurious newlines,
 * preserves whitespace, and strips trailing empty screen padding.
 */
export function extractBufferText(
  buffer: Pick<IBuffer, 'length' | 'getLine'>,
  startLine = 0,
  endLine = buffer.length - 1,
  maxCharacters = Infinity,
): string {
  if (buffer.length === 0) return '';
  const start = Math.max(0, startLine);
  const end = Math.min(buffer.length - 1, endLine);
  if (start > end) return '';

  const parts: string[] = [];
  let characters = 0;
  let lastContentPart = 0;

  for (let y = start; y <= end; y++) {
    const line = buffer.getLine(y);
    if (!line) continue;
    const separator = parts.length > 0 && !line.isWrapped ? '\n' : '';
    const text = line.translateToString(true);
    characters += separator.length + text.length;
    if (text.length > 0 && characters > maxCharacters) throw new ClipboardSizeError();
    parts.push(separator + text);
    if (text.length > 0) lastContentPart = parts.length;
  }

  return parts.slice(0, lastContentPart).join('');
}
