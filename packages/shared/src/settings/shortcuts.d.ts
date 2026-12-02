export type ShortcutCategory = 'general' | 'tabs' | 'panes' | 'terminal' | 'browser' | 'sessions' | 'editor';
export type ShortcutContext = 'global' | 'desktop' | 'workspace' | 'terminal' | 'browser' | 'desktop-browser' | 'editor';
export type TerminalClosePolicy = 'ask' | 'keep' | 'terminate';

export type ShortcutActionId =
  | 'general.openSettings'
  | 'general.toggleSidebar'
  | 'general.toggleFullscreen'
  | 'tabs.newTerminal'
  | 'tabs.newBrowser'
  | 'tabs.close'
  | 'tabs.reopenClosed'
  | 'tabs.next'
  | 'tabs.previous'
  | 'panes.splitVertical'
  | 'panes.splitHorizontal'
  | 'panes.toggleMaximize'
  | 'panes.close'
  | 'terminal.copy'
  | 'terminal.paste'
  | 'terminal.selectAll'
  | 'terminal.find'
  | 'browser.reload'
  | 'browser.hardReload'
  | 'browser.zoomIn'
  | 'browser.zoomOut'
  | 'browser.zoomReset'
  | 'browser.find'
  | 'browser.addressBar'
  | 'sessions.openManager'
  | 'sessions.newAgent'
  | 'sessions.terminateActive'
  | 'editor.save';

export interface ShortcutBinding {
  key: string;
  code?: string;
  primary?: boolean;
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
  alt?: boolean;
}

export type ShortcutOverrides = Partial<Record<ShortcutActionId, ShortcutBinding | null>>;
export type ResolvedShortcutBindings = Record<ShortcutActionId, ShortcutBinding | null>;

export interface ShortcutActionDefinition {
  readonly id: ShortcutActionId;
  readonly category: ShortcutCategory;
  readonly context: ShortcutContext;
  readonly labelKey: string;
  readonly defaultBinding: ShortcutBinding | null;
}

export interface ShortcutKeyInput {
  type: 'keyDown' | 'keyUp' | string;
  key?: string;
  code?: string;
  keyCode?: number;
  control?: boolean;
  ctrlKey?: boolean;
  meta?: boolean;
  metaKey?: boolean;
  shift?: boolean;
  shiftKey?: boolean;
  alt?: boolean;
  altKey?: boolean;
  altGraph?: boolean;
  modifiers?: readonly string[];
  repeat?: boolean;
  isAutoRepeat?: boolean;
  isComposing?: boolean;
}

export type ShortcutValidationErrorReason =
  | 'invalid-key'
  | 'modifier-only'
  | 'missing-modifier'
  | 'altgr-hazard'
  | 'reserved-interrupt'
  | 'reserved-os';

export interface ShortcutValidationResult {
  valid: boolean;
  reason?: ShortcutValidationErrorReason;
}

export const SHORTCUT_CATEGORIES: readonly ShortcutCategory[];
export const SHORTCUT_CONTEXTS: readonly ShortcutContext[];
export const TERMINAL_CLOSE_POLICIES: readonly TerminalClosePolicy[];
export const BLOCKING_SHORTCUT_SELECTOR: string;
export const SHORTCUT_ACTIONS: readonly ShortcutActionDefinition[];
export const SHORTCUT_ACTION_MAP: Map<ShortcutActionId, ShortcutActionDefinition>;
export const SHORTCUT_ACTION_IDS: readonly ShortcutActionId[];

export function hasBlockingShortcutOverlay(doc?: Pick<Document, 'querySelector'> | null): boolean;
export function matchesShortcutKey(
  key: string,
  code: string | undefined,
  expectedKey: string,
  expectedCode: string | undefined,
): boolean;
export function normalizeShortcutBinding(value: unknown): ShortcutBinding | null | undefined;
export function validateShortcutBinding(binding: ShortcutBinding | null, isMac?: boolean): ShortcutValidationResult;
export function parseShortcutsMap(value: unknown, isMac?: boolean): ShortcutOverrides | null;
export function resolveShortcutBindings(overrides?: ShortcutOverrides): ResolvedShortcutBindings;
export function shortcutBindingsEqual(a: ShortcutBinding | null | undefined, b: ShortcutBinding | null | undefined, isMac?: boolean): boolean;
export function contextsConflict(aContext: ShortcutContext, bContext: ShortcutContext): boolean;
export interface ShortcutConflictOptions {
  overrides?: ShortcutOverrides;
  ctrlAPassthrough?: boolean;
}

export const TERMINAL_CTRL_A_COMPAT_BINDING: ShortcutBinding;
export function isTerminalCtrlACompatActive(overrides?: ShortcutOverrides, ctrlAPassthrough?: boolean): boolean;
export function matchesTerminalSelectAll(
  input: ShortcutKeyInput,
  resolvedBindings: ResolvedShortcutBindings | null | undefined,
  overrides?: ShortcutOverrides,
  ctrlAPassthrough?: boolean,
  isMac?: boolean,
): boolean;
export function findShortcutConflicts(
  actionId: ShortcutActionId,
  candidateBinding: ShortcutBinding | null,
  resolvedBindings: ResolvedShortcutBindings,
  isMac?: boolean,
  options?: ShortcutConflictOptions,
): ShortcutActionId[];
export function matchShortcutBinding(input: ShortcutKeyInput, binding: ShortcutBinding | null | undefined, isMac?: boolean): boolean;
export function keyboardEventToBinding(
  event: Pick<KeyboardEvent, 'key' | 'code' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey'>,
  isMac?: boolean,
): ShortcutBinding | null | undefined;
export function formatShortcutBinding(binding: ShortcutBinding | null | undefined, isMac?: boolean): string;
export function isBrowserReservedShortcut(binding: ShortcutBinding | null | undefined, isMac?: boolean): boolean;
export function getBrowserRefreshAction(
  input: ShortcutKeyInput | null | undefined,
  isMac?: boolean,
  resolvedBindings?: ResolvedShortcutBindings | null,
): 'reload' | 'reload-ignoring-cache' | null;
export function getBrowserZoomAction(
  input: ShortcutKeyInput | null | undefined,
  isMac?: boolean,
  resolvedBindings?: ResolvedShortcutBindings | null,
): 'zoom-in' | 'zoom-out' | 'zoom-reset' | null;
