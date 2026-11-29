# Terminal history

Each terminal keeps a bounded line-oriented archive on disk alongside the live PTY ring of the [supervisor](ptyd.md). The history drawer pages backwards through the archive. [Copy all](clipboard.md) reads available retained output independently of the drawer and the live xterm scrollback.

## Retention and integrity

- Default retention per terminal is 64 MiB of indexed segment payload, 1,000,000 lines and seven days of segment age. Partial overrides keep the other defaults. Zero limits are allowed.
- Segments rotate at 10,000 lines or 1 MiB. The index tracks line bounds, file bytes, segment age and prune counts. A line larger than the segment limit is dropped and counted as lost.
- Pending partial text and queued chunks share a 1 MiB budget. Overflow removes the oldest complete UTF-8 code points and records lost bytes. Flushes coalesce during slow disk operations.
- Flush, read, pruning, disposal and deletion are serialized. Pruning commits the new index before unlinking retired segments. Failed appends roll back. Crash recovery accounts for uncommitted bytes.
- Directories and files are owner-only. Malformed indexes fail closed. Missing, truncated or invalid segments are reported as incomplete.

## Browsing and copying

The drawer loads up to 1,000 lines per page, starting with the newest retained page. **Copy History** in the drawer copies the loaded pages. These pages can include output also present in the live scrollback. Scrolling to the top loads an older page when one is available and keeps the visible text in place.

**Copy all** reads one indexed segment at a time in chronological order. The first request flushes queued complete lines and captures the end of the archived range alongside any pending partial line. Later pages use absolute archive line positions and stop at the captured end. Retention continues during the copy. Pruning or a damaged segment can remove part of the captured range. Workbench reports this when it can copy the remainder. If retrieval fails or no text remains in an incomplete range, it preserves the clipboard.

Archived output retains the bytes emitted by the process, including ANSI control sequences, subject to line segmentation and loss. Copying removes control sequences and handles ordinary CRLF endings and carriage-return progress updates. Existing forced flushes can split an unfinished logical line. The archive has no PTY offsets that can prove overlap with the replay checkpoint, so copying does not append the live screen to the archived transcript.

Full-screen applications can reposition the cursor, erase cells and redraw the same content repeatedly. The archive retains emitted text and may include redraws or intermediate output. It cannot recover text that was pruned, dropped, never emitted or emitted before recording. The live alternate screen typically has no conventional scrollback.

## Authorization

A history read requires `terminal.attach` on the authenticated socket and an active terminal, session and workspace. Workbench allows one history read per terminal per socket. The server rechecks the attachment after disk I/O and returns generic errors without filesystem details. A Copy all continuation is valid only under the attachment that started it. Detach, disconnect, registry removal, session or workspace invalidation and device revocation end the lease.
