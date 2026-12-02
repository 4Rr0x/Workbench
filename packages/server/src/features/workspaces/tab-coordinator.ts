import { assignCreatedTab, DEFAULT_CLOSED_TAB_HISTORY_LIMIT, getPaneNodes, reconcileLayout, restoreReopenedTabLayout } from '@anvilary/workbench-shared';
import type { AgencyClientMessage, AgencyRuntimeSession, AgencyServerMessage, EditorTabClientMessage, RecentlyClosedTab, RuntimeSessionId, WebTabClientMessage, WorkspaceId, WorkspacePaneLayout } from '@anvilary/workbench-shared';
import { AgencyRuntimeError, type AgencySessionRuntime } from '../sessions/session-runtime.js';
import type { AgencyWorkspaceStore } from './workspace-store.js';
import { WorkspaceMutex } from './workspace-lock.js';
import type { BrowserTabAdapter } from '../browser/browser-tab-adapter.js';
import { handleWebTabMessage } from '../browser/web-tab-request-handler.js';
import type { AgencyLayoutStore } from './layout-store.js';
import type { EditorTabAdapter } from '../editor/editor-tab-adapter.js';
import { handleEditorTabMessage } from '../editor/editor-tab-request-handler.js';

/** One serialized authority for selection across native sessions, browser tabs, and editor tabs.
 * The reservation mutex inside the native runtime remains independent: browser
 * and editor selection call back into that runtime without recursively locking it.
 */
export class AgencyTabCoordinator {
  readonly mutations = new WorkspaceMutex();
  private readonly inFlightCloses = new Map<string, { promise: Promise<void>; sessionId: RuntimeSessionId }>();
  private lastNativeSnapshot: string | undefined;
  private lastBrowserSnapshot: string | undefined;
  private lastEditorSnapshot: string | undefined;
  private lastClosedTabsSnapshot = JSON.stringify([]);
  private closedSeqCounter: number | undefined;

  constructor(
    readonly native: AgencySessionRuntime,
    readonly browser: BrowserTabAdapter,
    readonly workspaces: AgencyWorkspaceStore,
    private readonly publish: (message: AgencyServerMessage) => void,
    readonly layouts?: AgencyLayoutStore,
    readonly editor?: EditorTabAdapter,
    private readonly activityCleanup?: {
      closeTab?(workspaceId: WorkspaceId, tabId: string): Promise<void>;
      purgeWorkspace?(workspaceId: WorkspaceId): Promise<void>;
    },
  ) {
    browser.setSelectionCoordinator({
      unselectNativeTabs: async (workspaceId) => {
        await native.clearWorkspaceSelection(workspaceId);
        await this.editor?.clearWorkspaceSelection(workspaceId);
      },
    });
    const previousEditorSelections = new Map<WorkspaceId, { domain: 'native' | 'browser'; id: string }>();
    if (this.editor) {
      this.editor.setSelectionCoordinator({
        unselectOtherTabs: async (workspaceId) => {
          const nativeSelected = this.openNative(workspaceId).find((s) => s.tab?.selected);
          const browserSelected = this.browser.listTabs(workspaceId).find((t) => t.selected);
          if (nativeSelected?.tab) {
            previousEditorSelections.set(workspaceId, { domain: 'native', id: nativeSelected.tab.id });
          } else if (browserSelected) {
            previousEditorSelections.set(workspaceId, { domain: 'browser', id: browserSelected.id });
          } else {
            previousEditorSelections.delete(workspaceId);
          }
          await native.clearWorkspaceSelection(workspaceId);
          await browser.clearWorkspaceSelection(workspaceId);
        },
        commitSelection: async (workspaceId) => {
          previousEditorSelections.delete(workspaceId);
        },
        restoreOtherTabs: async (workspaceId) => {
          const prev = previousEditorSelections.get(workspaceId);
          previousEditorSelections.delete(workspaceId);
          if (prev) {
            if (prev.domain === 'native') {
              await native.tabAction(workspaceId, prev.id, 'select');
            } else if (prev.domain === 'browser') {
              await browser.selectTab(workspaceId, prev.id);
            }
          }
        },
      });
    }
  }

  isClosing(tabId: string): boolean {
    return this.inFlightCloses.has(tabId) || this.native.isClosing(tabId);
  }

  private openNative(workspaceId?: WorkspaceId, options?: { includeClosing?: boolean }): AgencyRuntimeSession[] {
    return this.native.list(workspaceId).filter(session => {
      if (!session.tab?.current || session.tab.closedAt) return false;
      if (!options?.includeClosing && this.isClosing(session.tab.id)) return false;
      return true;
    });
  }

  listOpenTabIds(workspaceId: WorkspaceId, options?: { includeClosing?: boolean }): string[] {
    return [
      ...this.openNative(workspaceId, options).map((session) => session.tab!.id),
      ...this.browser.listTabs(workspaceId).map((tab) => tab.id),
      ...(this.editor ? this.editor.listTabs(workspaceId).map((tab) => tab.id) : []),
    ];
  }

  hasBrowserReferences(workspaceId: WorkspaceId): boolean {
    return this.browser.listTabs(workspaceId, { includeClosed: true }).some(tab => !tab.closedAt);
  }

  hasEditorReferences(workspaceId: WorkspaceId): boolean {
    return this.editor ? this.editor.listTabs(workspaceId, { includeClosed: true }).some(tab => !tab.closedAt) : false;
  }

  canInspect(workspaceId: WorkspaceId, tabId: string): boolean {
    const workspace = this.workspaces.getWorkspace(workspaceId);
    if (!workspace || workspace.status !== 'active' ||
        !this.workspaces.listProjects().some(project => project.id === workspace.projectId && project.status !== 'archived')) return false;
    const web = this.browser.getTabState(tabId);
    if (web) return web.workspaceId === workspaceId && !web.closedAt && web.selected && web.runtimeState === 'client-managed';
    const editor = this.editor?.getTabState(tabId);
    if (editor) return editor.workspaceId === workspaceId && !editor.closedAt && editor.selected;
    return this.openNative(workspaceId).some(session => session.tab?.id === tabId && session.tab.selected);
  }

  /** Keep a concurrent selection from invalidating eligibility during acknowledgement. */
  async inspect<T>(workspaceId: WorkspaceId, tabId: string, inspection: () => Promise<T>): Promise<T> {
    return this.mutations.runExclusive(workspaceId, async () => {
      if (!this.canInspect(workspaceId, tabId)) {
        throw new AgencyRuntimeError('session-unavailable', 'Tab must be open and selected in an active workspace before inspection');
      }
      return inspection();
    });
  }

  snapshot(): void {
    // New/reconnecting sockets receive unconditional snapshots at connection
    // setup. Broadcast only changed domains here, including partial failures.
    const sessions = this.native.liveList();
    const nativeSnapshot = JSON.stringify(sessions);
    if (nativeSnapshot !== this.lastNativeSnapshot) {
      this.publish({ type: 'agency.sessions.snapshot', requestId: '', sessions });
      this.lastNativeSnapshot = nativeSnapshot;
    }
    const tabs = this.browser.listTabs();
    const browserSnapshot = JSON.stringify(tabs);
    if (browserSnapshot !== this.lastBrowserSnapshot) {
      this.publish({ type: 'agency.webTabs.snapshot', requestId: '', tabs });
      this.lastBrowserSnapshot = browserSnapshot;
    }
    if (this.editor) {
      const editorTabs = this.editor.listTabs();
      const editorSnapshot = JSON.stringify(editorTabs);
      if (editorSnapshot !== this.lastEditorSnapshot) {
        this.publish({ type: 'agency.editorTabs.snapshot', requestId: '', tabs: editorTabs });
        this.lastEditorSnapshot = editorSnapshot;
      }
    }
    const closedTabs = this.listClosedHistory();
    const closedTabsSnapshot = JSON.stringify(closedTabs);
    if (closedTabsSnapshot !== this.lastClosedTabsSnapshot) {
      this.publish({ type: 'agency.closedTabs.snapshot', requestId: '', tabs: closedTabs });
      this.lastClosedTabsSnapshot = closedTabsSnapshot;
    }
  }

  private nextClosedSeq(): number {
    if (this.closedSeqCounter === undefined) {
      let maxSeq = 0;
      for (const s of this.native.list()) {
        if (s.tab?.closedSeq && s.tab.closedSeq > maxSeq) maxSeq = s.tab.closedSeq;
      }
      for (const t of this.browser.listTabs(undefined, { includeClosed: true })) {
        if (t.closedSeq && t.closedSeq > maxSeq) maxSeq = t.closedSeq;
      }
      if (this.editor) {
        for (const t of this.editor.listTabs(undefined, { includeClosed: true })) {
          if (t.closedSeq && t.closedSeq > maxSeq) maxSeq = t.closedSeq;
        }
      }
      this.closedSeqCounter = maxSeq;
    }
    this.closedSeqCounter += 1;
    return this.closedSeqCounter;
  }

  private getPaneLocation(workspaceId: WorkspaceId, tabId: string): { paneId: string | null; paneIndex: number | null } {
    const layout = this.reconcileLayout(workspaceId);
    if (!layout) return { paneId: null, paneIndex: null };
    for (const pane of getPaneNodes(layout.tree)) {
      const index = pane.tabIds.indexOf(tabId);
      if (index !== -1) return { paneId: pane.id, paneIndex: index };
    }
    return { paneId: layout.focusedPaneId ?? null, paneIndex: null };
  }

  private allocateClosedMeta(workspaceId: WorkspaceId, tabId: string): {
    closedSeq: number;
    closedPaneId: string | null;
    closedPaneIndex: number | null;
  } {
    const loc = this.getPaneLocation(workspaceId, tabId);
    return {
      closedSeq: this.nextClosedSeq(),
      closedPaneId: loc.paneId,
      closedPaneIndex: loc.paneIndex,
    };
  }

  listClosedHistory(workspaceId?: WorkspaceId): RecentlyClosedTab[] {
    const entries: RecentlyClosedTab[] = [];
    for (const s of this.native.list(workspaceId)) {
      if (!s.tab?.current || !s.tab.closedAt || typeof s.tab.closedSeq !== 'number') continue;
      if (this.isClosing(s.tab.id) || s.lifecycle === 'stopping') continue;
      const ws = this.workspaces.getWorkspace(s.workspaceId);
      entries.push({
        tabId: s.tab.id,
        workspaceId: s.workspaceId,
        kind: s.kind,
        title: s.tab.name ?? null,
        ...(s.tab.terminalNumber !== undefined ? { terminalNumber: s.tab.terminalNumber } : {}),
        order: s.tab.order,
        paneId: s.tab.closedPaneId ?? null,
        paneIndex: s.tab.closedPaneIndex ?? null,
        closedAt: s.tab.closedAt,
        closedSeq: s.tab.closedSeq,
        sessionId: s.id,
        terminalId: s.terminalId,
        lifecycle: s.lifecycle,
        profileId: s.profileId,
        ...(typeof ws?.cwd === 'string' ? { cwd: ws.cwd } : {}),
      });
    }
    for (const t of this.browser.listTabs(workspaceId, { includeClosed: true })) {
      if (!t.closedAt || typeof t.closedSeq !== 'number') continue;
      entries.push({
        tabId: t.id,
        workspaceId: t.workspaceId,
        kind: 'web',
        title: t.title,
        order: t.order,
        paneId: t.closedPaneId ?? null,
        paneIndex: t.closedPaneIndex ?? null,
        closedAt: t.closedAt,
        closedSeq: t.closedSeq,
        url: t.url,
        provider: t.provider,
      });
    }
    if (this.editor) {
      for (const t of this.editor.listTabs(workspaceId, { includeClosed: true })) {
        if (!t.closedAt || typeof t.closedSeq !== 'number') continue;
        entries.push({
          tabId: t.id,
          workspaceId: t.workspaceId,
          kind: 'editor',
          title: t.title,
          order: t.order,
          paneId: t.closedPaneId ?? null,
          paneIndex: t.closedPaneIndex ?? null,
          closedAt: t.closedAt,
          closedSeq: t.closedSeq,
          filePath: t.filePath,
        });
      }
    }
    entries.sort((a, b) => b.closedSeq - a.closedSeq || b.closedAt.localeCompare(a.closedAt) || a.tabId.localeCompare(b.tabId));
    return entries;
  }

  private async enforceClosedHistoryCap(workspaceId: WorkspaceId, limit = DEFAULT_CLOSED_TAB_HISTORY_LIMIT): Promise<void> {
    const history = this.listClosedHistory(workspaceId);
    if (history.length <= limit) return;
    const overflow = history.slice(limit);
    const nativeIds: string[] = [];
    const webIds: string[] = [];
    const editorIds: string[] = [];
    for (const item of overflow) {
      if (item.kind === 'web') webIds.push(item.tabId);
      else if (item.kind === 'editor') editorIds.push(item.tabId);
      else nativeIds.push(item.tabId);
    }
    if (nativeIds.length) await this.native.evictClosedHistory(workspaceId, nativeIds);
    if (webIds.length) await this.browser.evictClosedHistory(workspaceId, webIds);
    if (editorIds.length && this.editor) await this.editor.evictClosedHistory(workspaceId, editorIds);
  }

  /** Resolve a partial cross-store selection commit conservatively on startup. */
  async restoreSelection(): Promise<void> {
    for (const workspace of this.workspaces.listWorkspaces()) {
      const web = this.browser.listTabs(workspace.id).find(tab => tab.selected);
      const native = this.openNative(workspace.id).find(session => session.tab?.selected);
      const editor = this.editor?.listTabs(workspace.id).find(tab => tab.selected);
      const selected = [
        web ? { type: 'web' as const, time: web.updatedAt } : null,
        native ? { type: 'native' as const, time: native.updatedAt } : null,
        editor ? { type: 'editor' as const, time: editor.updatedAt } : null,
      ].filter((item): item is { type: 'web' | 'native' | 'editor'; time: string } => item !== null);
      if (selected.length <= 1) continue;
      selected.sort((a, b) => b.time.localeCompare(a.time));
      const keep = selected[0]!.type;
      if (keep !== 'native') await this.native.clearWorkspaceSelection(workspace.id);
      if (keep !== 'web') await this.browser.clearWorkspaceSelection(workspace.id);
      if (keep !== 'editor') await this.editor?.clearWorkspaceSelection(workspace.id);
    }
  }

  private async selectFallback(workspaceId: WorkspaceId, excludeTabId?: string): Promise<void> {
    const native = this.openNative(workspaceId).filter(session => session.tab?.id !== excludeTabId);
    const web = this.browser.listTabs(workspaceId).filter(tab => tab.id !== excludeTabId);
    const editor = (this.editor ? this.editor.listTabs(workspaceId) : []).filter(tab => tab.id !== excludeTabId);
    if (native.some(session => session.tab?.selected) || web.some(tab => tab.selected) || editor.some(tab => tab.selected)) return;
    if (native[0]?.tab) await this.native.tabAction(workspaceId, native[0].tab.id, 'select');
    else if (web[0]) await this.browser.selectTab(workspaceId, web[0].id);
    else if (editor[0]) await this.editor?.selectTab(workspaceId, editor[0].id);
  }

  async order(workspaceId: WorkspaceId, ids: readonly string[]): Promise<void> {
    const native = this.openNative(workspaceId).map(session => session.tab!.id);
    const web = this.browser.listTabs(workspaceId).map(tab => tab.id);
    const editor = this.editor ? this.editor.listTabs(workspaceId).map(tab => tab.id) : [];
    const all = [...native, ...web, ...editor];
    if (ids.length !== all.length || new Set(ids).size !== ids.length || all.some(id => !ids.includes(id))) {
      throw new AgencyRuntimeError('invalid-request', 'Order must contain every open tab exactly once');
    }
    const positions = new Map(ids.map((id, index) => [id, index]));
    await this.native.orderTabs(workspaceId, ids.filter(id => native.includes(id)), positions);
    if (web.length) await this.browser.orderTabs(workspaceId, ids.filter(id => web.includes(id)), positions);
    if (editor.length && this.editor) await this.editor.orderTabs(workspaceId, ids.filter(id => editor.includes(id)), positions);
  }

  reconcileLayout(workspaceId: WorkspaceId): WorkspacePaneLayout | undefined {
    if (!this.layouts) return undefined;
    const open = this.listOpenTabIds(workspaceId);
    return reconcileLayout(this.layouts.get(workspaceId), workspaceId, open);
  }

  reconcileAllLayouts(): WorkspacePaneLayout[] {
    if (!this.layouts) return [];
    const workspaceIds = new Set<WorkspaceId>();
    for (const ws of this.workspaces.listWorkspaces()) workspaceIds.add(ws.id);
    for (const l of this.layouts.list()) workspaceIds.add(l.workspaceId);
    for (const session of this.openNative()) workspaceIds.add(session.workspaceId);
    for (const tab of this.browser.listTabs()) workspaceIds.add(tab.workspaceId);
    if (this.editor) for (const tab of this.editor.listTabs()) workspaceIds.add(tab.workspaceId);

    const reconciled: WorkspacePaneLayout[] = [];
    for (const wsId of workspaceIds) {
      const open = this.listOpenTabIds(wsId);
      const saved = this.layouts.get(wsId);
      if (saved || open.length > 0) {
        reconciled.push(reconcileLayout(saved, wsId, open));
      }
    }
    return reconciled;
  }

  private resolveTabLabel(workspaceId: WorkspaceId, tabId: string): string {
    const webTab = this.browser.listTabs(workspaceId).find(t => t.id === tabId);
    if (webTab) return webTab.title || 'ChatGPT';
    const editorTab = this.editor?.getTabState(tabId);
    if (editorTab) return editorTab.title;
    const session = this.native.list(workspaceId).find(s => s.tab?.id === tabId);
    if (session?.tab?.name) return session.tab.name;
    if (session?.kind === 'terminal') {
      return session.tab?.terminalNumber ? `Terminal ${session.tab.terminalNumber}` : 'Terminal';
    }
    if (session?.profileId) return session.profileId;
    return tabId;
  }

  private async placeCreatedTab(workspaceId: WorkspaceId, targetPaneId: string | undefined, tabId: string): Promise<void> {
    if (!targetPaneId || !this.layouts) return;
    const open = this.listOpenTabIds(workspaceId);
    try {
      const layout = await this.layouts.update(workspaceId, current =>
        assignCreatedTab(reconcileLayout(current, workspaceId, open), targetPaneId, tabId));
      this.publish({ type: 'agency.layout.changed', workspaceId, layout });
    } catch (error) {
      console.error('[tab-coordinator] Failed to persist tab layout placement:', error);
      const tabLabel = this.resolveTabLabel(workspaceId, tabId);
      this.publish({
        type: 'agency.error',
        requestId: '',
        workspaceId,
        tabId,
        code: 'internal-error',
        message: `Layout placement persistence failure for tab "${tabLabel}". Safe layout reconciliation will restore placement on reconnect or refresh.`,
      });
    }
  }

  async createNative(message: Extract<AgencyClientMessage, { type: 'agency.session.create' }>) {
    return this.mutations.runExclusive(message.workspaceId, async () => {
      try {
        const before = [
          ...this.openNative(message.workspaceId).map(session => ({ id: session.tab!.id, order: session.tab!.order })),
          ...this.browser.listTabs(message.workspaceId).map(tab => ({ id: tab.id, order: tab.order })),
          ...(this.editor ? this.editor.listTabs(message.workspaceId).map(tab => ({ id: tab.id, order: tab.order })) : []),
        ].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
        const session = await this.native.create(message);
        if (session.tab?.selected) {
          await this.browser.clearWorkspaceSelection(message.workspaceId);
          await this.editor?.clearWorkspaceSelection(message.workspaceId);
        }
        if (session.tab && !before.some(tab => tab.id === session.tab!.id)) {
          await this.order(message.workspaceId, [...before.map(tab => tab.id), session.tab.id]);
        }
        if (session.tab) await this.placeCreatedTab(message.workspaceId, message.targetPaneId, session.tab.id);
        return this.native.get(session.id) ?? session;
      } finally { this.snapshot(); }
    });
  }

  async nativeAction(message: Extract<AgencyClientMessage, { type: 'agency.tab.action' | 'agency.tabs.order' | 'agency.tab.rename' }>): Promise<void> {
    if (message.type === 'agency.tab.action' && message.action === 'close') {
      const isEditor = Boolean(this.editor?.getTabState(message.tabId));
      if (isEditor) {
        return this.mutations.runExclusive(message.workspaceId, async () => {
          try {
            const tab = await this.editor!.closeTab(
              message.workspaceId,
              message.tabId,
              this.allocateClosedMeta(message.workspaceId, message.tabId),
            );
            this.publish({ type: 'agency.editorTab.changed', change: 'closed', workspaceId: message.workspaceId, tab });
            await this.selectFallback(message.workspaceId);
            await this.enforceClosedHistoryCap(message.workspaceId);
          } finally {
            this.snapshot();
          }
        });
      }

      const existing = this.inFlightCloses.get(message.tabId);
      if (existing) {
        if (message.expectedSessionId && existing.sessionId !== message.expectedSessionId) {
          throw new AgencyRuntimeError('conflict', 'Target session has changed and is no longer the confirmed session');
        }
        return existing.promise;
      }

      return this.mutations.runExclusive(message.workspaceId, async () => {
        try {
          const source = this.native.list(message.workspaceId).find(s => s.tab?.id === message.tabId && s.tab.current && !s.tab.closedAt);
          if (!source) {
            if (message.expectedSessionId && this.native.list(message.workspaceId).some(s => s.id === message.expectedSessionId)) {
              throw new AgencyRuntimeError('conflict', 'Target session has already been replaced or closed');
            }
            throw new AgencyRuntimeError('not-found', 'Tab does not exist');
          }
          if (message.expectedSessionId && source.id !== message.expectedSessionId) {
            throw new AgencyRuntimeError('conflict', 'Target session has changed and is no longer the confirmed session');
          }
          const closedMeta = this.allocateClosedMeta(message.workspaceId, message.tabId);
          await this.native.tabAction(message.workspaceId, message.tabId, 'close', closedMeta, {
            expectedSessionId: message.expectedSessionId,
          });
          await this.selectFallback(message.workspaceId);
          await this.enforceClosedHistoryCap(message.workspaceId);
        } finally {
          this.snapshot();
        }
      });
    }

    if (message.type === 'agency.tab.action' && message.action === 'terminate') {
      const existing = this.inFlightCloses.get(message.tabId);
      if (existing) {
        if (message.expectedSessionId && existing.sessionId !== message.expectedSessionId) {
          throw new AgencyRuntimeError('conflict', 'Target session has changed and is no longer the confirmed session');
        }
        return existing.promise;
      }

      const initialSource = this.native.list(message.workspaceId).find(s => s.tab?.id === message.tabId && s.tab.current);
      if (!initialSource) {
        if (message.expectedSessionId && this.native.list(message.workspaceId).some(s => s.id === message.expectedSessionId)) {
          throw new AgencyRuntimeError('conflict', 'Target session has already been replaced or closed');
        }
        throw new AgencyRuntimeError('not-found', 'Tab does not exist');
      }
      if (message.expectedSessionId && initialSource.id !== message.expectedSessionId) {
        throw new AgencyRuntimeError('conflict', 'Target session has changed and is no longer the confirmed session');
      }
      const targetSessionId = message.expectedSessionId ?? initialSource.id;

      const terminatePromise = (async () => {
        try {
          await this.mutations.runExclusive(message.workspaceId, async () => {
            const source = this.native.list(message.workspaceId).find(s => s.tab?.id === message.tabId && s.tab.current);
            if (!source) {
              if (this.native.list(message.workspaceId).some(s => s.id === targetSessionId)) {
                throw new AgencyRuntimeError('conflict', 'Target session has already been replaced or closed');
              }
              throw new AgencyRuntimeError('not-found', 'Tab does not exist');
            }
            if (source.id !== targetSessionId) {
              throw new AgencyRuntimeError('conflict', 'Target session has changed and is no longer the confirmed session');
            }
            if (!source.tab?.closedAt && source.tab?.selected) {
              await this.selectFallback(message.workspaceId, message.tabId);
            }
          });

          await this.native.tabAction(message.workspaceId, message.tabId, 'terminate', undefined, {
            expectedSessionId: targetSessionId,
          });

          await this.mutations.runExclusive(message.workspaceId, async () => {
            try {
              await this.selectFallback(message.workspaceId);
            } finally {
              this.snapshot();
            }
          });
        } finally {
          this.inFlightCloses.delete(message.tabId);
        }
      })();

      this.inFlightCloses.set(message.tabId, { promise: terminatePromise, sessionId: targetSessionId });
      return terminatePromise;
    }

    return this.mutations.runExclusive(message.workspaceId, async () => {
      try {
        if (message.type === 'agency.tab.rename') {
          if (this.editor?.getTabState(message.tabId)) {
            await this.editor.renameTab(message.workspaceId, message.tabId, message.name);
          } else {
            await this.native.renameTab(message.workspaceId, message.tabId, message.name);
          }
        } else if (message.type === 'agency.tabs.order') {
          await this.order(message.workspaceId, message.tabIds);
        } else {
          if (this.editor?.getTabState(message.tabId)) {
            if (message.action === 'select') {
              await this.editor.selectTab(message.workspaceId, message.tabId);
              await this.browser.clearWorkspaceSelection(message.workspaceId);
              await this.native.clearWorkspaceSelection(message.workspaceId);
            }
          } else {
            await this.native.tabAction(message.workspaceId, message.tabId, message.action);
            if (message.action === 'select' || message.action === 'resume') {
              await this.browser.clearWorkspaceSelection(message.workspaceId);
              await this.editor?.clearWorkspaceSelection(message.workspaceId);
            } else {
              await this.selectFallback(message.workspaceId);
            }
          }
        }
      } finally { this.snapshot(); }
    });
  }

  async reopenTab(message: Extract<AgencyClientMessage, { type: 'agency.tab.reopen' }>): Promise<{
    workspaceId: WorkspaceId;
    tabId: string | null;
    kind?: 'terminal' | 'agent' | 'web' | 'editor';
    sessionId?: RuntimeSessionId;
    paneId?: string | null;
    paneIndex?: number | null;
    layout?: WorkspacePaneLayout;
  }> {
    if (message.tabId) {
      const terminating = this.inFlightCloses.get(message.tabId);
      if (terminating) await terminating.promise;
    }

    return this.mutations.runExclusive(message.workspaceId, async () => {
      try {
        const history = this.listClosedHistory(message.workspaceId);
        let entry = message.tabId ? history.find(item => item.tabId === message.tabId) : history[0];
        let kind: 'terminal' | 'agent' | 'web' | 'editor' | undefined = entry?.kind;
        let targetTabId = entry?.tabId;
        let originalOrder = entry?.order ?? 0;
        let preferredPaneId: string | null = entry?.paneId ?? null;
        let preferredPaneIndex: number | null = entry?.paneIndex ?? null;

        if (!entry && message.tabId) {
          const nativeClosed = this.native.list(message.workspaceId).find(s => s.tab?.id === message.tabId && s.tab?.current && s.tab?.closedAt !== null);
          const isExplicitlyTerminated = Boolean(
            nativeClosed?.stoppedByUser &&
            !['starting', 'running', 'stopping'].includes(nativeClosed.lifecycle) &&
            nativeClosed.tab?.closedSeq == null,
          );
          if (nativeClosed?.tab && !isExplicitlyTerminated) {
            kind = nativeClosed.kind;
            targetTabId = nativeClosed.tab.id;
            originalOrder = nativeClosed.tab.order;
            preferredPaneId = nativeClosed.tab.closedPaneId ?? null;
            preferredPaneIndex = nativeClosed.tab.closedPaneIndex ?? null;
          } else if (!nativeClosed) {
            const webClosed = this.browser.getTabState(message.tabId);
            if (webClosed && webClosed.workspaceId === message.workspaceId && webClosed.closedAt !== null) {
              kind = 'web';
              targetTabId = webClosed.id;
              originalOrder = webClosed.order;
              preferredPaneId = webClosed.closedPaneId ?? null;
              preferredPaneIndex = webClosed.closedPaneIndex ?? null;
            } else {
              const editorClosed = this.editor?.getTabState(message.tabId);
              if (editorClosed && editorClosed.workspaceId === message.workspaceId && editorClosed.closedAt !== null) {
                kind = 'editor';
                targetTabId = editorClosed.id;
                originalOrder = editorClosed.order;
                preferredPaneId = editorClosed.closedPaneId ?? null;
                preferredPaneIndex = editorClosed.closedPaneIndex ?? null;
              }
            }
          }
        }

        if (!kind || !targetTabId) {
          if (message.tabId) {
            throw new AgencyRuntimeError('not-found', 'Closed tab does not exist');
          }
          return { workspaceId: message.workspaceId, tabId: null };
        }
        if (this.isClosing(targetTabId)) {
          throw new AgencyRuntimeError('conflict', 'Tab termination is in progress');
        }

        let restoredTabId = targetTabId;
        let restoredSessionId: RuntimeSessionId | undefined;
        let alreadyOpenDuplicate = false;

        if (kind === 'web') {
          const reopened = await this.browser.reopenTab(message.workspaceId, targetTabId);
          restoredTabId = reopened.id;
          this.publish({ type: 'agency.webTab.changed', change: 'updated', workspaceId: message.workspaceId, tab: reopened });
        } else if (kind === 'editor') {
          if (!this.editor) throw new AgencyRuntimeError('not-found', 'Closed tab does not exist');
          const reopened = await this.editor.reopenTab(message.workspaceId, targetTabId);
          restoredTabId = reopened.id;
          alreadyOpenDuplicate = reopened.id !== targetTabId;
          this.publish({ type: 'agency.editorTab.changed', change: 'updated', workspaceId: message.workspaceId, tab: reopened });
        } else {
          const reopenedSession = await this.native.reopenTab(message.workspaceId, targetTabId);
          restoredSessionId = reopenedSession.id;
          await this.editor?.clearWorkspaceSelection(message.workspaceId);
          await this.browser.clearWorkspaceSelection(message.workspaceId);
        }

        if (!alreadyOpenDuplicate) {
          const allOtherOpen = [
            ...this.openNative(message.workspaceId).map(s => ({ id: s.tab!.id, order: s.tab!.order })),
            ...this.browser.listTabs(message.workspaceId).map(t => ({ id: t.id, order: t.order })),
            ...(this.editor ? this.editor.listTabs(message.workspaceId).map(t => ({ id: t.id, order: t.order })) : []),
          ].filter(item => item.id !== restoredTabId);
          if (allOtherOpen.some(item => item.order === originalOrder)) {
            const sortedOthers = allOtherOpen.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
            const insertAt = sortedOthers.filter(item => item.order < originalOrder).length;
            const orderedIds = sortedOthers.map(item => item.id);
            orderedIds.splice(insertAt, 0, restoredTabId);
            await this.order(message.workspaceId, orderedIds);
          }
        }

        let layout: WorkspacePaneLayout | undefined;
        let finalPaneId = message.targetPaneId ?? preferredPaneId;
        let finalPaneIndex = preferredPaneIndex;
        if (this.layouts) {
          const open = this.listOpenTabIds(message.workspaceId);
          layout = await this.layouts.update(message.workspaceId, (current) => {
            const reconciled = reconcileLayout(current, message.workspaceId, open);
            if (alreadyOpenDuplicate) return reconciled;
            return restoreReopenedTabLayout(
              reconciled,
              restoredTabId,
              message.targetPaneId ?? preferredPaneId,
              preferredPaneIndex,
            );
          });
          // Broadcast session/tab snapshot BEFORE layout.changed so secondary clients already have the reopened tab in openTabIds.
          this.snapshot();
          this.publish({ type: 'agency.layout.changed', workspaceId: message.workspaceId, layout });
          for (const pane of getPaneNodes(layout.tree)) {
            const idx = pane.tabIds.indexOf(restoredTabId);
            if (idx !== -1) {
              finalPaneId = pane.id;
              finalPaneIndex = idx;
              break;
            }
          }
        }

        return {
          workspaceId: message.workspaceId,
          tabId: restoredTabId,
          kind,
          ...(restoredSessionId ? { sessionId: restoredSessionId } : {}),
          paneId: finalPaneId,
          paneIndex: finalPaneIndex,
          ...(layout ? { layout } : {}),
        };
      } finally {
        this.snapshot();
      }
    });
  }

  async webRequest(message: WebTabClientMessage) {
    const execute = async () => {
      try {
        const request = message.type === 'agency.webTab.create' && message.order === undefined
          ? { ...message, order: Math.max(-1, ...this.openNative(message.workspaceId).map(session => session.tab!.order),
              ...this.browser.listTabs(message.workspaceId).map(tab => tab.order),
              ...(this.editor ? this.editor.listTabs(message.workspaceId).map(tab => tab.order) : [])) + 1 }
          : message;
        const closedMeta = message.type === 'agency.webTab.close'
          ? this.allocateClosedMeta(message.workspaceId, message.tabId)
          : undefined;
        const response = await handleWebTabMessage(request, { adapter: this.browser, publish: this.publish, closedMeta });
        if (message.type === 'agency.webTab.create' && response?.type === 'agency.webTab.created') {
          await this.placeCreatedTab(message.workspaceId, message.targetPaneId, response.tab.id);
        }
        if (message.type === 'agency.webTab.select' && response?.type === 'agency.webTab.updated') {
          await this.editor?.clearWorkspaceSelection(message.workspaceId);
        }
        if (message.type === 'agency.webTab.close' && response?.type !== 'agency.error') {
          await this.selectFallback(message.workspaceId);
          await this.enforceClosedHistoryCap(message.workspaceId);
        }
        return response;
      } finally { if (message.type !== 'agency.webTabs.list') this.snapshot(); }
    };
    return 'workspaceId' in message && message.workspaceId
      ? this.mutations.runExclusive(message.workspaceId, execute) : execute();
  }

  async editorRequest(message: EditorTabClientMessage) {
    if (!this.editor) return null;
    const adapter = this.editor;
    const execute = async () => {
      try {
        const request = message.type === 'agency.editorTab.open' && message.order === undefined
          ? {
              ...message,
              order: Math.max(
                -1,
                ...this.openNative(message.workspaceId).map(s => s.tab!.order),
                ...this.browser.listTabs(message.workspaceId).map(t => t.order),
                ...(this.editor ? this.editor.listTabs(message.workspaceId).map(t => t.order) : []),
              ) + 1,
            }
          : message;
        const closedMeta = message.type === 'agency.editorTab.close'
          ? this.allocateClosedMeta(message.workspaceId, message.tabId)
          : undefined;
        const response = await handleEditorTabMessage(request, { adapter, publish: this.publish, closedMeta });
        if (message.type === 'agency.editorTab.open' && response?.type === 'agency.editorTab.opened') {
          await this.placeCreatedTab(message.workspaceId, message.targetPaneId, response.tab.id);
        }
        if (message.type === 'agency.editorTab.close' && response?.type !== 'agency.error') {
          await this.selectFallback(message.workspaceId);
          await this.enforceClosedHistoryCap(message.workspaceId);
        }
        return response;
      } finally {
        if (message.type !== 'agency.editorTabs.list') this.snapshot();
      }
    };
    return 'workspaceId' in message && message.workspaceId
      ? this.mutations.runExclusive(message.workspaceId, execute)
      : execute();
  }

  /**
   * Controlled, authenticated shutdown of all native processes, session tabs, and
   * ChatGPT web tabs for a workspace prior to deleting the workspace record.
   */
  async shutdownWorkspace(workspaceId: WorkspaceId, terminationDeadlineMs = 5000): Promise<void> {
    const ws = this.workspaces.getWorkspace(workspaceId);
    if (!ws) return;

    try {
      // 1. Request graceful shutdown of all active processes belonging to this workspace.
      const sessions = this.native.list(workspaceId);
      for (const session of sessions) {
        if (['starting', 'running', 'stopping'].includes(session.lifecycle)) {
          await this.native.stop(session.id).catch(() => undefined);
        }
      }

      // 2. Bounded wait for process termination verification.
      const deadline = Date.now() + terminationDeadlineMs;
      while (this.native.list(workspaceId).some(s => ['starting', 'running', 'stopping'].includes(s.lifecycle))) {
        if (Date.now() >= deadline) {
          throw new AgencyRuntimeError('session-unavailable', 'Process termination could not be verified within deadline; workspace deletion aborted');
        }
        await new Promise(resolve => setTimeout(resolve, 25));
      }

      // 3. Close each workspace-owned logical session tab through existing supported lifecycle.
      const closedTabIds = new Set<string>();
      for (const session of this.native.list(workspaceId)) {
        if (session.tab?.current && !session.tab.closedAt) {
          closedTabIds.add(session.tab.id);
          await this.native.tabAction(workspaceId, session.tab.id, 'close');
        }
      }

      // 4. Close all workspace-owned browser tabs through the browser-tab adapter.
      // Authorized closure during workspace deletion permits inactive (done/archived) workspaces.
      const webTabs = this.browser.listTabs(workspaceId, { includeClosed: false });
      for (const tab of webTabs) {
        closedTabIds.add(tab.id);
        await this.browser.closeTab(workspaceId, tab.id, { allowInactiveWorkspace: true });
      }

      // 5. Close all workspace-owned editor tabs through the editor-tab adapter.
      if (this.editor) {
        const editorTabs = this.editor.listTabs(workspaceId, { includeClosed: false });
        for (const tab of editorTabs) {
          closedTabIds.add(tab.id);
          await this.editor.closeTab(workspaceId, tab.id, { allowInactiveWorkspace: true });
        }
      }

      for (const tabId of closedTabIds) {
        await this.activityCleanup?.closeTab?.(workspaceId, tabId);
      }

      // 6. Evict closed-tab history metadata belonging to the deleted workspace.
      const remainingClosedNative = this.native.list(workspaceId).filter(s => s.tab?.closedAt && s.tab.closedSeq != null).map(s => s.tab!.id);
      if (remainingClosedNative.length) await this.native.evictClosedHistory(workspaceId, remainingClosedNative);
      const remainingClosedWeb = this.browser.listTabs(workspaceId, { includeClosed: true }).filter(t => t.closedAt && t.closedSeq != null).map(t => t.id);
      if (remainingClosedWeb.length) await this.browser.evictClosedHistory(workspaceId, remainingClosedWeb);
      if (this.editor) {
        const remainingClosedEditor = this.editor.listTabs(workspaceId, { includeClosed: true }).filter(t => t.closedAt && t.closedSeq != null).map(t => t.id);
        if (remainingClosedEditor.length) await this.editor.evictClosedHistory(workspaceId, remainingClosedEditor);
      }

      // 7. Verify zero blocking references BEFORE deleting persistent layout/activity metadata.
      if (this.native.hasWorkspaceReferences(workspaceId)) {
        throw new AgencyRuntimeError('conflict', 'Native session references remain; workspace deletion aborted');
      }
      if (this.hasBrowserReferences(workspaceId)) {
        throw new AgencyRuntimeError('conflict', 'Browser tab references remain; workspace deletion aborted');
      }
      if (this.hasEditorReferences(workspaceId)) {
        throw new AgencyRuntimeError('conflict', 'Editor tab references remain; workspace deletion aborted');
      }
    } finally {
      // 7. Always broadcast snapshots (even on partial failure) so clients and Electron
      // reconcile any native, browser, or editor tabs that were already closed.
      this.snapshot();
    }

    // 8. Delete layout, activity, and notification metadata for deleted workspace.
    await this.layouts?.delete(workspaceId);
    await this.activityCleanup?.purgeWorkspace?.(workspaceId);
  }
}
