import { useEffect, type MutableRefObject } from 'react';
import { findPaneNode, type WorkspacePaneLayout } from '@anvilary/workbench-shared';
import {
  getBrowserRefreshAction,
  hasBlockingShortcutOverlay,
  type ResolvedShortcutBindings,
} from '@anvilary/workbench-shared/shortcuts';
import type { BrowserRefreshAction } from '@anvilary/workbench-shared/tab-shortcuts';
import { getResolvedShortcuts, toShortcutKeyInput } from '../settings/shortcut-registry.js';
import type { WorkspaceTab } from '../workspaces/workspace-model.js';

export type { BrowserRefreshAction };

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
  resolvedBindings: ResolvedShortcutBindings | null = getResolvedShortcuts(),
): BrowserRefreshAction | null {
  return getBrowserRefreshAction(
    toShortcutKeyInput('keyDown', event as KeyboardEvent),
    isMac,
    resolvedBindings,
  );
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
      if (hasBlockingShortcutOverlay()) return;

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
