import type { Terminal } from '@xterm/xterm';
import type { ServerTerminalReplayMessage } from '@anvilary/workbench-shared';

function decodeUtf8Safe(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }
}

/** Track whether a replay stream leaves an OSC or dangling ESC open at its boundary. */
function scanReplayOscBoundary(
  data: string,
  state: { openOsc: boolean; pendingEsc: boolean },
): { openOsc: boolean; pendingEsc: boolean } {
  let { openOsc, pendingEsc } = state;
  for (let i = 0; i < data.length; i += 1) {
    const ch = data[i]!;
    if (pendingEsc) {
      pendingEsc = false;
      if (ch === ']') {
        openOsc = true;
        continue;
      }
      if (ch === '\\') {
        openOsc = false;
        continue;
      }
      if (ch === '\x1b') {
        pendingEsc = true;
        continue;
      }
    }
    if (ch === '\x1b') {
      pendingEsc = true;
    } else if (ch === '\x9d') {
      openOsc = true;
    } else if (ch === '\x07' || ch === '\x9c' || ch === '\x18' || ch === '\x1a') {
      openOsc = false;
    }
  }
  return { openOsc, pendingEsc };
}

/** One ordered render lane per xterm. reset() is synchronous; write() is not. */
export class TerminalOutput {
  private readonly queue: { data: string; replay?: ServerTerminalReplayMessage; isReplay?: boolean }[] = [];
  private writing = false;
  private disposed = false;
  private replayOscBoundary = { openOsc: false, pendingEsc: false };
  offset: number | undefined;

  constructor(private readonly terminal: Terminal,
    private readonly restoring: (active: boolean) => void = () => {}) {}

  output(data: string, offset?: number, isReplay = false): void {
    if (this.disposed) return;
    if (offset !== undefined && this.offset !== undefined) {
      if (offset <= this.offset) return;
      const bytes = new TextEncoder().encode(data);
      const overlap = this.offset - (offset - bytes.length);
      if (overlap > 0 && overlap < bytes.length) {
        let sliceIndex = overlap;
        // If overlap lands in the middle of a multibyte UTF-8 sequence, rewind
        // to the sequence's leading byte so the entire character is preserved
        // without crashing TextDecoder or corrupting output with replacement characters.
        while (sliceIndex > 0 && (bytes[sliceIndex]! & 0xc0) === 0x80) {
          sliceIndex--;
        }
        data = decodeUtf8Safe(bytes.subarray(sliceIndex));
      }
    }
    if (offset !== undefined) this.offset = offset;
    this.enqueue({ data, ...(isReplay ? { isReplay: true } : {}) });
  }

  replay(message: ServerTerminalReplayMessage): void {
    if (this.disposed) return;
    if (!(message.reset ?? true)) {
      this.output(message.data, message.endOffset ?? message.offset, true);
      return;
    }
    this.offset = message.endOffset ?? message.offset;
    this.enqueue({ data: message.data, replay: message, isReplay: true });
  }

  private enqueue(item: { data: string; replay?: ServerTerminalReplayMessage; isReplay?: boolean }): void {
    this.queue.push(item);
    this.drain();
  }

  private drain(): void {
    if (this.writing || this.disposed) return;
    const item = this.queue.shift();
    if (!item) return;
    this.writing = true;
    const finish = (): void => {
      if (this.disposed) return;
      this.writing = false;
      this.drain();
    };
    if (!item.replay) {
      if (item.isReplay) {
        this.restoring(true);
        this.terminal.write(item.data, () => {
          if (this.disposed) return;
          this.replayOscBoundary = scanReplayOscBoundary(item.data, this.replayOscBoundary);
          this.restoring(false);
          finish();
        });
        return;
      }
      // Cancel any OSC sequence (or dangling ESC that would start ']') left open at a replay boundary
      // so live output cannot complete a replay-originated OSC 52 clipboard write.
      let data = item.data;
      if (this.replayOscBoundary.openOsc || (this.replayOscBoundary.pendingEsc && data.startsWith(']'))) {
        data = `\x18${data}`;
      }
      this.replayOscBoundary = { openOsc: false, pendingEsc: false };
      this.terminal.write(data, finish);
      return;
    }
    // Wait for prior xterm writes before changing its parser/buffers. Subsequent
    // output stays in this lane until the entire checkpoint has been parsed.
    // CAN abandons any partial CSI/OSC/DCS. xterm 5.5 reset() alone does
    // not reset its escape parser, so the first checkpoint byte can be eaten.
    this.terminal.write('\x18', () => {
      if (this.disposed) return;
      const { cols, rows } = this.terminal;
      const replay = item.replay!;
      const preserveScrollback = Boolean(replay.truncated) && this.terminal.buffer.normal.baseY > 0;
      this.replayOscBoundary = { openOsc: false, pendingEsc: false };
      this.restoring(true);
      if (preserveScrollback) {
        // Soft-reset modes/parser and exit alternate screen without wiping 42k-line scrollback.
        this.terminal.write('\x1b[!p\x1b[?1049l\r\n');
      } else {
        this.terminal.reset();
      }
      if (replay.cols && replay.rows) this.terminal.resize(replay.cols, replay.rows);
      this.terminal.write(item.data, () => {
        if (this.disposed) return;
        this.replayOscBoundary = scanReplayOscBoundary(item.data, { openOsc: false, pendingEsc: false });
        if (this.terminal.cols !== cols || this.terminal.rows !== rows) this.terminal.resize(cols, rows);
        this.restoring(false);
        finish();
      });
    });
  }

  dispose(): void {
    this.disposed = true;
    this.queue.length = 0;
  }
}
