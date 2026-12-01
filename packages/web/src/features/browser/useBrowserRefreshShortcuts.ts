import { useEffect, type MutableRefObject } from 'react';
import { findPaneNode, type WorkspacePaneLayout } from '@anvilary/workbench-shared';
import type { WorkspaceTab } from '../workspaces/workspace-model.js';

export type BrowserRefreshAction = 'reload' | 'reload-ignoring-cache';

export interface UseBrowserRefreshShortcutsOptions {
  layoutRef: MutableRefObject<WorkspacePaneLayout>;
  tabs: readonly WorkspaceTab[];
  enabled?: boolean;
}

export function getBrowserRefreshCommandAction(
  event: Pick<KeyboardEvent, 'key' | 'code' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey' | 'repeat'> & {
    getModifierState?: (keyArg: string) => boolean;
  },
  isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform),
): BrowserRefreshAction | null {
  if (event.repeat || event.altKey || event.getModifierState?.('AltGraph')) return null;
  const key = event.key.toLowerCase();
  const code = event.code;
  const isF5 = key === 'f5' || code === 'F5';
  const primaryMod = (event.ctrlKey && !event.metaKey) || (isMac && event.metaKey && !event.ctrlKey);
  if (isF5 && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
    return 'reload';
  }
  if (isF5 && primaryMod && !event.shiftKey) {
    return 'reload-ignoring-cache';
  }
  if (key === 'r' && primaryMod) {
    return event.shiftKey ? 'reload-ignoring-cache' : 'reload';
  }
  return null;
}

/**
 * Handles F5, Ctrl+R, Ctrl+F5, and Ctrl+Shift+R when a browser tab is active
 * in the focused pane, leaving terminal, editor, and shell dialogs untouched.
 */
export function useBrowserRefreshShortcuts({
  layoutRef,
  tabs,
  enabled = true,
}: UseBrowserRefreshShortcutsOptions): void {
  useEffect(() => {
    if (!enabled) return;
    const onRefreshKeyDown = (event: KeyboardEvent) => {
      const action = getBrowserRefreshCommandAction(event);
      if (!action) return;
      if (document.querySelector('[role="dialog"], [role="menu"], .wb-tab-name-input')) return;

      const activeEl = document.activeElement as HTMLElement | null;
      const targetEl = (event.target instanceof Element ? event.target : null) ?? activeEl;
      if (targetEl?.closest('.xterm, .xterm-helper-textarea, .monaco-editor, .cm-editor')) {
        return;
      }
      if (
        activeEl &&
        !activeEl.closest('.wb-browser-pane') &&
        (activeEl.tagName === 'TEXTAREA' ||
          (activeEl.tagName === 'INPUT' &&
            !['button', 'submit', 'reset', 'checkbox', 'radio'].includes((activeEl as HTMLInputElement).type)) ||
          activeEl.isContentEditable)
      ) {
        return;
      }

      const curLayout = layoutRef.current;
      const focusedPane = findPaneNode(curLayout.tree, curLayout.focusedPaneId);
      const activeTabId = focusedPane?.selectedTabId;
      if (!activeTabId) return;
      const activeTab = tabs.find((tab) => tab.id === activeTabId);
      if (activeTab?.kind !== 'web') return;

      event.preventDefault();
      event.stopPropagation();

      const refreshEvent = new CustomEvent<{ id: string; action: BrowserRefreshAction }>('workbench:browser-refresh', {
        cancelable: true,
        detail: { id: activeTabId, action },
      });
      const handled = !window.dispatchEvent(refreshEvent);
      if (!handled) {
        void window.workbench?.command({ type: 'browser-action', id: activeTabId, action });
      }
    };

    window.addEventListener('keydown', onRefreshKeyDown, true);
    return () => window.removeEventListener('keydown', onRefreshKeyDown, true);
  }, [layoutRef, tabs, enabled]);
}
