import type { Terminal } from '@xterm/xterm';
import type { ServerTerminalReplayMessage } from '@anvilary/workbench-shared';

function decodeUtf8Safe(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }
}

interface OscBoundaryState {
  openOsc: boolean;
  oscReplayTainted: boolean;
  pendingEsc: boolean;
  escReplayTainted: boolean;
}

const CLEAN_OSC_BOUNDARY: OscBoundaryState = {
  openOsc: false,
  oscReplayTainted: false,
  pendingEsc: false,
  escReplayTainted: false,
};

/**
 * Track whether the terminal stream leaves an OSC sequence or ESC introducer open
 * at a chunk boundary, and whether any bytes in that sequence came from replay.
 */
function advanceOscBoundary(
  data: string,
  state: OscBoundaryState,
  isReplay: boolean,
): OscBoundaryState {
  let { openOsc, oscReplayTainted, pendingEsc, escReplayTainted } = state;
  if (isReplay && data.length > 0 && openOsc) {
    oscReplayTainted = true;
  }
  for (let i = 0; i < data.length; i += 1) {
    const ch = data[i]!;
    if (ch === '\x18' || ch === '\x1a') {
      openOsc = false;
      oscReplayTainted = false;
      pendingEsc = false;
      escReplayTainted = false;
      continue;
    }
    if (pendingEsc) {
      const escWasTainted = escReplayTainted;
      pendingEsc = false;
      escReplayTainted = false;
      if (ch === ']') {
        openOsc = true;
        if (isReplay || escWasTainted) oscReplayTainted = true;
        continue;
      }
      if (ch === '\\') {
        openOsc = false;
        oscReplayTainted = false;
        continue;
      }
      if (ch === '\x1b') {
        pendingEsc = true;
        escReplayTainted = isReplay;
        if (openOsc && isReplay) oscReplayTainted = true;
        continue;
      }
    }
    if (ch === '\x1b') {
      pendingEsc = true;
      escReplayTainted = isReplay;
      if (openOsc && isReplay) oscReplayTainted = true;
    } else if (ch === '\x9d') {
      openOsc = true;
      if (isReplay) oscReplayTainted = true;
    } else if (ch === '\x07' || ch === '\x9c') {
      openOsc = false;
      oscReplayTainted = false;
    } else if (openOsc && isReplay) {
      oscReplayTainted = true;
    }
  }
  return { openOsc, oscReplayTainted, pendingEsc, escReplayTainted };
}

/** One ordered render lane per xterm. reset() is synchronous; write() is not. */
export class TerminalOutput {
  private readonly queue: { data: string; replay?: ServerTerminalReplayMessage; isReplay?: boolean }[] = [];
  private writing = false;
  private disposed = false;
  private oscBoundary: OscBoundaryState = { ...CLEAN_OSC_BOUNDARY };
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
          this.oscBoundary = advanceOscBoundary(item.data, this.oscBoundary, true);
          this.restoring(false);
          finish();
        });
        return;
      }
      // Cancel any replay-tainted OSC (opened by replay, extended by replay, or with a split ESC ] introducer)
      // so live output can never finish an OSC sequence containing replay-originated bytes.
      let data = item.data;
      if (
        (this.oscBoundary.openOsc && this.oscBoundary.oscReplayTainted) ||
        (this.oscBoundary.pendingEsc && this.oscBoundary.escReplayTainted && data.startsWith(']'))
      ) {
        data = `\x18${data}`;
      }
      this.oscBoundary = advanceOscBoundary(data, this.oscBoundary, false);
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
      this.oscBoundary = { ...CLEAN_OSC_BOUNDARY };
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
        this.oscBoundary = advanceOscBoundary(item.data, CLEAN_OSC_BOUNDARY, true);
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
