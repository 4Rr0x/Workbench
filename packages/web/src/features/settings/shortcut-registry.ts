import { useEffect, useState } from 'react';
import {
  formatShortcutBinding,
  matchShortcutBinding,
  resolveShortcutBindings,
  type ResolvedShortcutBindings,
  type ShortcutActionId,
  type ShortcutCategory,
  type ShortcutContext,
  type ShortcutKeyInput,
  type ShortcutOverrides,
} from '@anvilary/workbench-shared/shortcuts';
import type { MessageKey } from '../../i18n/index.js';

export const SHORTCUT_CATEGORY_LABEL_KEYS: Record<ShortcutCategory, MessageKey> = {
  general: 'shortcuts.category.general',
  tabs: 'shortcuts.category.tabs',
  panes: 'shortcuts.category.panes',
  terminal: 'shortcuts.category.terminal',
  browser: 'shortcuts.category.browser',
  sessions: 'shortcuts.category.sessions',
  editor: 'shortcuts.category.editor',
};

export const SHORTCUT_CONTEXT_LABEL_KEYS: Record<ShortcutContext, MessageKey> = {
  global: 'shortcuts.context.global',
  desktop: 'shortcuts.context.desktop',
  workspace: 'shortcuts.context.workspace',
  terminal: 'shortcuts.context.terminal',
  browser: 'shortcuts.context.browser',
  'desktop-browser': 'shortcuts.context.desktop-browser',
  editor: 'shortcuts.context.editor',
};

export const SHORTCUT_ACTION_LABEL_KEYS: Record<ShortcutActionId, MessageKey> = {
  'general.openSettings': 'shortcuts.action.general.openSettings',
  'general.toggleSidebar': 'shortcuts.action.general.toggleSidebar',
  'general.toggleFullscreen': 'shortcuts.action.general.toggleFullscreen',
  'tabs.newTerminal': 'shortcuts.action.tabs.newTerminal',
  'tabs.newBrowser': 'shortcuts.action.tabs.newBrowser',
  'tabs.close': 'shortcuts.action.tabs.close',
  'tabs.reopenClosed': 'shortcuts.action.tabs.reopenClosed',
  'tabs.next': 'shortcuts.action.tabs.next',
  'tabs.previous': 'shortcuts.action.tabs.previous',
  'panes.splitVertical': 'shortcuts.action.panes.splitVertical',
  'panes.splitHorizontal': 'shortcuts.action.panes.splitHorizontal',
  'panes.toggleMaximize': 'shortcuts.action.panes.toggleMaximize',
  'panes.close': 'shortcuts.action.panes.close',
  'terminal.copy': 'shortcuts.action.terminal.copy',
  'terminal.paste': 'shortcuts.action.terminal.paste',
  'terminal.selectAll': 'shortcuts.action.terminal.selectAll',
  'terminal.find': 'shortcuts.action.terminal.find',
  'browser.reload': 'shortcuts.action.browser.reload',
  'browser.hardReload': 'shortcuts.action.browser.hardReload',
  'browser.zoomIn': 'shortcuts.action.browser.zoomIn',
  'browser.zoomOut': 'shortcuts.action.browser.zoomOut',
  'browser.zoomReset': 'shortcuts.action.browser.zoomReset',
  'browser.find': 'shortcuts.action.browser.find',
  'browser.addressBar': 'shortcuts.action.browser.addressBar',
  'sessions.openManager': 'shortcuts.action.sessions.openManager',
  'sessions.newAgent': 'shortcuts.action.sessions.newAgent',
  'sessions.terminateActive': 'shortcuts.action.sessions.terminateActive',
  'editor.save': 'shortcuts.action.editor.save',
};

let activeOverrides: ShortcutOverrides = {};
let resolvedCache: ResolvedShortcutBindings = resolveShortcutBindings(activeOverrides);
const listeners = new Set<() => void>();

export function isMacPlatform(): boolean {
  return typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform);
}

export function getActiveShortcutOverrides(): ShortcutOverrides {
  return activeOverrides;
}

export function getResolvedShortcuts(): ResolvedShortcutBindings {
  return resolvedCache;
}

export function setActiveShortcutOverrides(nextOverrides: ShortcutOverrides | undefined | null): void {
  activeOverrides = nextOverrides ?? {};
  resolvedCache = resolveShortcutBindings(activeOverrides);
  for (const listener of listeners) listener();
}

export function subscribeResolvedShortcuts(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useResolvedShortcuts(): ResolvedShortcutBindings {
  const [shortcuts, setShortcuts] = useState<ResolvedShortcutBindings>(() => resolvedCache);
  useEffect(() => {
    setShortcuts(resolvedCache);
    return subscribeResolvedShortcuts(() => setShortcuts(resolvedCache));
  }, []);
  return shortcuts;
}

export type KeyboardShortcutEvent = Pick<
  KeyboardEvent,
  'key' | 'code' | 'keyCode' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey' | 'repeat'
> & {
  isComposing?: boolean;
  nativeEvent?: { isComposing?: boolean };
  getModifierState?: (key: 'AltGraph') => boolean;
};

export function toShortcutKeyInput(type: 'keyDown' | 'keyUp', event: KeyboardShortcutEvent): ShortcutKeyInput {
  return {
    type,
    key: event.key,
    code: event.code,
    keyCode: event.keyCode,
    ctrlKey: event.ctrlKey,
    metaKey: event.metaKey,
    shiftKey: event.shiftKey,
    altKey: event.altKey,
    altGraph: Boolean(event.getModifierState?.('AltGraph')),
    repeat: event.repeat,
    isComposing: Boolean(event.nativeEvent?.isComposing ?? event.isComposing),
  };
}

export function matchesResolvedShortcut(
  actionId: ShortcutActionId,
  event: KeyboardShortcutEvent,
  resolved: ResolvedShortcutBindings = resolvedCache,
  isMac = isMacPlatform(),
): boolean {
  const binding = resolved[actionId];
  if (!binding) return false;
  return matchShortcutBinding(toShortcutKeyInput('keyDown', event), binding, isMac);
}

export function getActionShortcutLabel(
  actionId: ShortcutActionId,
  resolved: ResolvedShortcutBindings = resolvedCache,
  isMac = isMacPlatform(),
): string {
  return formatShortcutBinding(resolved[actionId], isMac);
}
