# Terminal selection and clipboard

Right-click inside a terminal to open **Copy** and **Copy all**. **Copy** is enabled when that terminal has a selection. Drag across text to select it. When a terminal application captures the mouse, hold **Shift** on Linux or Windows while dragging to let xterm select the text. Application highlights and search decorations can appear without a text selection.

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

The archive already contains the recorded output that made the live buffer. Copy all uses the archive once, so overlapping terminal scrollback is never appended and repeated output is preserved. Output that only survives in a replay checkpoint cannot be matched to archive lines by the current storage format. For alternate-screen applications, archived output is a text transcript of emitted redraws. It can repeat or omit parts of a previously rendered screen. Feedback identifies partial history and redraw limitations.

The text clipboard limit is 25 million UTF-16 code units. Workbench rejects oversized copies and leaves the clipboard contents intact. The history drawer can still copy loaded pages. Workbench has no terminal archive export-to-file action.

Local Electron uses its existing native text clipboard bridge. Browser tabs and remote clients use their own browser's clipboard and permissions. Workbench reports a failure if clipboard access is denied.
