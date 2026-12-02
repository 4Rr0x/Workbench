export type TabShortcutAction =
  | 'new-tab-shortcut'
  | 'new-browser-tab-shortcut'
  | 'close-shortcut'
  | 'reopen-tab-shortcut';

export interface TabShortcutInput {
  type: 'keyDown' | 'keyUp';
  key: string;
  code: string;
  control: boolean;
  meta: boolean;
  shift: boolean;
  alt: boolean;
  altGraph: boolean;
  repeat: boolean;
}

export interface TabShortcutResult {
  action: TabShortcutAction | null;
  matched: boolean;
}

export const BLOCKING_SHORTCUT_SELECTOR: string;

export function hasBlockingShortcutOverlay(doc?: Document | null): boolean;

export function matchesShortcutKey(
  key: string,
  code: string,
  expectedKey: string,
  expectedCode: string,
): boolean;

export type BrowserRefreshAction = 'reload' | 'reload-ignoring-cache';

export function getBrowserRefreshAction(
  input: {
    type?: string;
    key?: string;
    code?: string;
    control?: boolean;
    ctrlKey?: boolean;
    meta?: boolean;
    metaKey?: boolean;
    shift?: boolean;
    shiftKey?: boolean;
    alt?: boolean;
    altGraph?: boolean;
    modifiers?: readonly string[];
    repeat?: boolean;
    isAutoRepeat?: boolean;
  },
  isMac?: boolean,
): BrowserRefreshAction | null;

export function createTabShortcutState(options?: { isMac?: boolean }): {
  handleEvent: (input: TabShortcutInput) => TabShortcutResult;
  reset: () => void;
};
