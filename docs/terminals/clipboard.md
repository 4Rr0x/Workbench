# Terminal selection and clipboard

Right-click inside a terminal to open **Copy** and **Copy all**. **Copy** is enabled when xterm has a selection. Here is how the selection starts:

- When mouse reporting is off, an ordinary drag selects text in xterm.
- When mouse reporting is on, ordinary drags go to the application. Hold **Shift** on Linux or Windows while dragging to select text in xterm. With no selection, the copy menu tooltip and **Ctrl+Shift+C** feedback show the supported gesture.
- Application-owned highlights and search decorations can appear without a text selection. **Copy** and **Ctrl+Shift+C** read xterm's current selection.

While output streams, xterm can preserve a selection if its cells remain available. When a program redraws selected cells, copying reads the text xterm reports at the moment you invoke the action. A buffer switch or reset replay clears the selection. An in-progress clipboard write uses the text captured when copying started.

## Keyboard shortcuts

These shortcuts apply while the terminal owns keyboard focus. Text fields, editors, browser pages and search inputs keep their own shortcuts.

| Shortcut | Action |
| --- | --- |
| Ctrl+A | Select all retained content for this terminal. |
| Ctrl+Shift+A | Select all, including when Ctrl+A is passed through. |
| Ctrl+Shift+C | Copy the selection. After Select all, copy the same retained range as **Copy all**. |
| Ctrl+Shift+V | Paste into the focused terminal. |
| Ctrl+Shift+F | Open terminal search. |
| Escape | Clear the selection or cancel a history copy in progress. Use Escape to dismiss an open menu. |
| Ctrl+C | Copy a selection in a normal terminal. With no selection, or when a full-screen or mouse-reporting application is active, send Ctrl+C to the application. |
| Shift+F10 | Open the terminal context menu from the keyboard. |

Under **Settings → Terminal → Ctrl+A behavior**, choose **Send Ctrl+A to the terminal application** to restore shell line editing and application shortcuts such as the Tmux prefix. This preference belongs to the browser or desktop window. The default is **Select all terminal content**.

Successful **Copy** clears the copied selection if it still belongs to the same renderer and has not changed. Failed writes leave the selection available for retry. A new drag replaces Select all. Switching terminals or workspaces, revoking the attachment, or remounting the renderer clears the intent.

## What Copy all includes

**Copy all** collects the terminal's available [persistent history](history.md) in order, including recorded output beyond the 42,000-line live scrollback. It captures a boundary when the server handles the first copy request. Output after that boundary remains available to the next copy. Select all highlights the live buffer and uses the same boundary when you actually copy. A terminal with no recorded output uses its current live buffer.

Copy all uses the archive once. This preserves repeated output and avoids duplicating overlapping scrollback. Visible output can be absent from a populated archive, including output emitted before recording began or captured only by the supervisor while the backend was offline. A renderer restore displays the replay checkpoint and does not import it into the archive. The archive's line positions cannot be matched safely to the replay byte offsets. The completion message warns that screen-only output may be missing.

The first copy request flushes queued history and captures any remaining partial line with the retained boundary. New output after that boundary is excluded. If a page has been pruned or cannot be read, the copy advances through the original range and reports known loss. Full-screen redraws appear as a transcript that can repeat or omit parts of earlier screens.

The text clipboard limit is 25 million UTF-16 code units. Workbench rejects oversized copies and leaves the clipboard contents intact. The history drawer can still copy loaded pages. Workbench has no terminal archive export-to-file action.

Local Electron uses its existing native text clipboard bridge. Browser tabs and remote clients use their own browser's clipboard and permissions. Workbench reports a failure if clipboard access is denied.
