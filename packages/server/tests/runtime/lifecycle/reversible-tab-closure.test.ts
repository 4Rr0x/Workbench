import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DEFAULT_CLOSED_TAB_HISTORY_LIMIT, reconcileLayout, type AgencyRuntimeSession, type AgencyServerMessage, type CliProfileId, type RuntimeSessionId, type TerminalDescriptor, type TerminalId, type WorkspaceId } from '@anvilary/workbench-shared';
import { AgentRegistry } from '../../../src/agents/registry.js';
import { BrowserTabAdapter } from '../../../src/features/browser/browser-tab-adapter.js';
import { BrowserTabStore, compactClosedWebTabs } from '../../../src/features/browser/browser-tab-store.js';
import { EditorTabAdapter } from '../../../src/features/editor/editor-tab-adapter.js';
import { EditorTabStore } from '../../../src/features/editor/editor-tab-store.js';
import { AgencySessionRuntime, type AgencyProfileLaunchProvider } from '../../../src/features/sessions/session-runtime.js';
import { SplitAgencySessionStore } from '../../../src/features/sessions/session-store.js';
import { TerminalRegistry } from '../../../src/features/terminals/terminal-registry.js';
import type { OpenTabsStore } from '../../../src/features/terminals/open-tabs-store.js';
import { AgencyLayoutStore } from '../../../src/features/workspaces/layout-store.js';
import { AgencyTabCoordinator } from '../../../src/features/workspaces/tab-coordinator.js';
import { WorkspaceMutex } from '../../../src/features/workspaces/workspace-lock.js';
import { AgencyWorkspaceStore } from '../../../src/features/workspaces/workspace-store.js';
import { createTerminalHistoryAccess } from '../../../src/transport/websocket/terminal-history-access.js';
import { AgencyNotificationStore } from '../../../src/features/notifications/notification-store.js';
import { TabActivityManager } from '../../../src/features/notifications/tab-activity-manager.js';
import { ShellSequences } from '../../../src/features/terminals/shell-integration.js';
import { handleSessionMessage } from '../../../src/transport/websocket/handlers/session-handler.js';
import { wireSessionEvents } from '../../../src/transport/websocket/session-events.js';

class DisposableWorkspaceStore {
  getWorkspace() { return null; }
  async setSessionTab() {}
  async load() { return { byWorkspace: {}, byPath: {} }; }
  async save() {}
  async flush() {}
}

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Timed out waiting for condition');
}

function makeFakeTerminals() {
  const descriptors = new Map<TerminalId, TerminalDescriptor>();
  const opens: Array<{ profileId?: string; kind?: string; agent?: string }> = [];
  const listeners = new Map<TerminalId, Set<(id: TerminalId, chunk: string) => void>>();
  let closes = 0;

  const registry = Object.assign(new EventEmitter(), {
    async open(options: {
      cwd: string;
      kind?: string;
      agent?: string;
      historyId?: string;
      agencyLaunch?: {
        session: { kind: 'known'; sessionId: string } | { kind: 'discover' };
      };
    }): Promise<TerminalDescriptor> {
      opens.push({ kind: options.kind, agent: options.agent });
      const terminalId = randomUUID() as TerminalId;
      const descriptor: TerminalDescriptor = {
        terminalId,
        kind: options.kind === 'shell' ? 'shell' : 'agent',
        agent: options.kind === 'shell' ? null : (options.agent as TerminalDescriptor['agent']) ?? 'codex',
        cwd: options.cwd,
        sessionId: options.agencyLaunch?.session.kind === 'known' ? options.agencyLaunch.session.sessionId : '',
        label: '',
        resumed: false,
        createdAt: Date.now(),
        alive: true,
        sleeping: false,
        exitCode: null,
        launchedAt: Date.now(),
        worktree: null,
        review: false,
        historyId: options.historyId,
      };
      descriptors.set(terminalId, descriptor);
      return descriptor;
    },
    get: (id: TerminalId) => descriptors.get(id) ?? null,
    has: (id: TerminalId) => descriptors.has(id),
    list: () => [...descriptors.values()],
    close(id: TerminalId) {
      const current = descriptors.get(id);
      if (!current) return false;
      closes += 1;
      descriptors.delete(id);
      current.alive = false;
      current.exitCode = 0;
      queueMicrotask(() => registry.emit('exit', id, 0, null));
      return true;
    },
    exit(id: TerminalId, code: number) {
      const current = descriptors.get(id);
      if (!current) return;
      descriptors.delete(id);
      current.alive = false;
      current.exitCode = code;
      registry.emit('exit', id, code, null);
    },
    activityOf: () => 'unknown' as const,
    attach(id: TerminalId, fn: (id: TerminalId, chunk: string) => void) {
      let set = listeners.get(id);
      if (!set) { set = new Set(); listeners.set(id, set); }
      set.add(fn);
      return { replay: '' };
    },
    detach(id: TerminalId, fn: (id: TerminalId, chunk: string) => void) {
      listeners.get(id)?.delete(fn);
    },
    detachAll(fn: (id: TerminalId, chunk: string) => void) {
      for (const set of listeners.values()) set.delete(fn);
    },
    emitOutput(id: TerminalId, chunk: string) {
      for (const fn of listeners.get(id) ?? []) fn(id, chunk);
    },
  });

  return { registry, descriptors, opens, getCloses: () => closes };
}

test('real PTY: closing tab keeps running process, output/scrollback and cwd alive; reopen restores attachment without duplicate process', { skip: process.platform !== 'linux', timeout: 20000 }, async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'workbench-reversible-pty-'));
  const workDir = path.join(root, 'repo');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(workDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const workspaceStore = new AgencyWorkspaceStore(path.join(root, 'workspaces.json'));
  await workspaceStore.load();
  const project = await workspaceStore.createProject('PTYProject');
  const workspace = await workspaceStore.createWorkspace(project.id, 'Main', workDir);
  const lock = new WorkspaceMutex();

  const registry = new TerminalRegistry(
    new AgentRegistry([]),
    { file: '/bin/bash', args: ['--norc', '--noprofile', '-i'], name: 'bash' },
    new DisposableWorkspaceStore() as unknown as OpenTabsStore,
    undefined,
    undefined,
    undefined,
    { persistentPty: false },
  );
  t.after(() => registry.disposeAll());

  const sessionFile = path.join(root, 'agency-sessions.json');
  const runtime = new AgencySessionRuntime({
    registry,
    store: new SplitAgencySessionStore(sessionFile),
    profiles: { resolveLaunch: async () => { throw new Error('no agent'); } },
    workspaces: {
      protectedDirectories: () => [],
      withSessionReservation: (id, work) => lock.runExclusive(id, () => work(workspaceStore.getWorkspace(id))),
    },
  });
  await runtime.initialize();
  t.after(() => runtime.dispose());

  const browser = new BrowserTabAdapter({ store: new BrowserTabStore(path.join(root, 'web.json')), workspaceStore });
  await browser.restore();
  const layouts = new AgencyLayoutStore(path.join(root, 'layouts.json'));
  await layouts.initialize();
  const messages: AgencyServerMessage[] = [];
  const coordinator = new AgencyTabCoordinator(runtime, browser, workspaceStore, (m) => messages.push(m), layouts);
  const historyAccess = createTerminalHistoryAccess({ registry, agencyRuntime: runtime, agencyWorkspaceStore: workspaceStore });
  t.after(() => historyAccess.shutdown());

  const created = await coordinator.createNative({
    type: 'agency.session.create',
    requestId: 'c1',
    workspaceId: workspace.id,
    kind: 'terminal',
    cols: 80,
    rows: 24,
  });
  assert.ok(created.terminalId && created.tab);
  const termId = created.terminalId;
  const tabId = created.tab.id;

  let collected = '';
  const listener = (_id: TerminalId, chunk: string) => { collected += chunk; };
  const initialAttach = registry.attach(termId, listener);
  if (initialAttach?.replay) collected += initialAttach.replay;

  registry.write(termId, 'sleep 30 & BG_PID=$!; pwd; echo "PRE_CLOSE_$BG_PID"\r');
  await until(() => collected.includes('PRE_CLOSE_') && collected.includes(workDir));

  // Verify access allowed while tab is open
  assert.equal(historyAccess.historyAccessReason(termId), null);

  // Non-destructive close detaches UI tab without killing shell or background job
  await coordinator.nativeAction({
    type: 'agency.tab.action',
    requestId: 'close-1',
    workspaceId: workspace.id,
    tabId,
    action: 'close',
  });

  // UI detach immediately revokes socket lease while keeping process running
  assert.equal(historyAccess.historyAccessReason(termId), 'Unauthorized workspace session access');
  assert.equal(registry.get(termId)?.alive, true);
  assert.equal(runtime.get(created.id)?.lifecycle, 'running');
  assert.ok(runtime.get(created.id)?.tab?.closedAt);

  // Produce output while tab is detached
  registry.write(termId, 'kill -0 $BG_PID && echo "BG_ALIVE_DETACHED"\r');
  await until(() => collected.includes('BG_ALIVE_DETACHED'));
  registry.detach(termId, listener);

  // Reopen via LIFO coordinator action
  const reopened = await coordinator.reopenTab({
    type: 'agency.tab.reopen',
    requestId: 'reopen-1',
    workspaceId: workspace.id,
  });
  assert.equal(reopened.tabId, tabId);
  assert.equal(reopened.kind, 'terminal');
  assert.equal(runtime.get(created.id)?.terminalId, termId, 'must reconnect to existing PTY without spawning a duplicate');
  assert.equal(runtime.get(created.id)?.tab?.closedAt, null);
  assert.equal(historyAccess.historyAccessReason(termId), null, 'reopened tab must restore socket access');

  // Reattach and confirm full scrollback replay + live cwd + live background command
  let reattachedOutput = '';
  const reattachListener = (_id: TerminalId, chunk: string) => { reattachedOutput += chunk; };
  const replayResult = registry.attach(termId, reattachListener);
  assert.ok(replayResult);
  reattachedOutput += replayResult.replay;
  assert.ok(reattachedOutput.includes(workDir), 'replay preserves workspace cwd output');
  assert.ok(reattachedOutput.includes('PRE_CLOSE_'), 'replay preserves pre-close output');
  assert.ok(reattachedOutput.includes('BG_ALIVE_DETACHED'), 'replay preserves output produced while detached');

  registry.write(termId, 'pwd; kill -0 $BG_PID && echo "STILL_RUNNING_AFTER_REOPEN"\r');
  await until(() => reattachedOutput.includes('STILL_RUNNING_AFTER_REOPEN'));
  registry.detach(termId, reattachListener);

  // Close UI tab again and explicitly terminate detached session
  await coordinator.nativeAction({ type: 'agency.tab.action', requestId: 'close-2', workspaceId: workspace.id, tabId, action: 'close' });
  assert.equal(registry.get(termId)?.alive, true);
  await coordinator.nativeAction({ type: 'agency.tab.action', requestId: 'term-1', workspaceId: workspace.id, tabId, action: 'terminate' });
  assert.equal(registry.has(termId), false);
  assert.equal(runtime.get(created.id)?.lifecycle, 'exited');
  assert.equal(coordinator.listClosedHistory(workspace.id).length, 0);
});

test('preserves Claude, Codex and AGY sessions, LIFO order, original pane placement, exited non-restart, empty history, and 20-entry eviction without killing', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'workbench-reversible-agency-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const workspaceStore = new AgencyWorkspaceStore(path.join(root, 'workspaces.json'));
  await workspaceStore.load();
  const project = await workspaceStore.createProject('MultiAgent');
  const workspace = await workspaceStore.createWorkspace(project.id, 'Lane', root);
  const lock = new WorkspaceMutex();
  const fake = makeFakeTerminals();

  const resolveLaunch: AgencyProfileLaunchProvider['resolveLaunch'] = async (input) => {
    const provider = input.profileId.startsWith('claude')
      ? 'claude-code'
      : input.profileId.startsWith('agy')
        ? 'antigravity'
        : 'codex';
    return {
      profileId: input.profileId,
      provider,
      file: '/bin/echo',
      args: ['run'],
      env: {},
      nativeIdentity: { provider, home: path.join(root, input.profileId), bindingId: createHash('sha256').update(input.profileId).digest('hex') },
      session: { kind: 'known', sessionId: `native-${input.profileId}` },
      appliedModel: input.model ?? null,
      appliedEffort: input.effort ?? null,
      launchToken: input.launchToken,
      proposedSessionId: input.proposedSessionId,
      cwd: input.cwd,
    };
  };

  const sessionFile = path.join(root, 'agency-sessions.json');
  const runtime = new AgencySessionRuntime({
    registry: fake.registry as unknown as ConstructorParameters<typeof AgencySessionRuntime>[0]['registry'],
    store: new SplitAgencySessionStore(sessionFile),
    profiles: { resolveLaunch },
    workspaces: {
      protectedDirectories: () => [],
      withSessionReservation: (id, work) => lock.runExclusive(id, () => work(workspaceStore.getWorkspace(id))),
    },
  });
  await runtime.initialize();
  t.after(() => runtime.dispose());

  const browser = new BrowserTabAdapter({ store: new BrowserTabStore(path.join(root, 'web.json')), workspaceStore });
  await browser.restore();
  const layouts = new AgencyLayoutStore(path.join(root, 'layouts.json'));
  await layouts.initialize();
  const messages: AgencyServerMessage[] = [];
  const coordinator = new AgencyTabCoordinator(runtime, browser, workspaceStore, (m) => messages.push(m), layouts);

  // Empty history reopen is a safe no-op
  const emptyResult = await coordinator.reopenTab({
    type: 'agency.tab.reopen',
    requestId: 'reopen-empty',
    workspaceId: workspace.id,
  });
  assert.equal(emptyResult.tabId, null);

  // Create Claude, Codex, and AGY tabs + an exited terminal tab
  const claude = await coordinator.createNative({ type: 'agency.session.create', requestId: 'c-cl', workspaceId: workspace.id, kind: 'agent', profileId: 'claude-main' as CliProfileId, model: 'claude-code-model-x', effort: 'high', cols: 80, rows: 24 });
  const codex = await coordinator.createNative({ type: 'agency.session.create', requestId: 'c-cx', workspaceId: workspace.id, kind: 'agent', profileId: 'codex-main' as CliProfileId, model: 'codex-model-x', cols: 80, rows: 24 });
  const agy = await coordinator.createNative({ type: 'agency.session.create', requestId: 'c-ag', workspaceId: workspace.id, kind: 'agent', profileId: 'agy-main' as CliProfileId, cols: 80, rows: 24 });
  const exitedTerm = await coordinator.createNative({ type: 'agency.session.create', requestId: 'c-ex', workspaceId: workspace.id, kind: 'terminal', cols: 80, rows: 24 });
  const opensBeforeClose = fake.opens.length;
  assert.equal(opensBeforeClose, 4);

  // Exit only exitedTerm with non-zero code
  fake.registry.exit(exitedTerm.terminalId!, 42);
  await until(() => runtime.get(exitedTerm.id)?.lifecycle === 'exited');

  // Close in order: claude (order 0) -> codex (order 1) -> agy (order 2) -> exitedTerm (order 3)
  await coordinator.nativeAction({ type: 'agency.tab.action', requestId: 'cl-1', workspaceId: workspace.id, tabId: claude.tab!.id, action: 'close' });
  await coordinator.nativeAction({ type: 'agency.tab.action', requestId: 'cl-2', workspaceId: workspace.id, tabId: codex.tab!.id, action: 'close' });
  await coordinator.nativeAction({ type: 'agency.tab.action', requestId: 'cl-3', workspaceId: workspace.id, tabId: agy.tab!.id, action: 'close' });
  await coordinator.nativeAction({ type: 'agency.tab.action', requestId: 'cl-4', workspaceId: workspace.id, tabId: exitedTerm.tab!.id, action: 'close' });

  // All active CLIs remained running and untouched
  assert.equal(fake.getCloses(), 0);
  assert.equal(fake.registry.get(claude.terminalId!)?.alive, true);
  assert.equal(fake.registry.get(codex.terminalId!)?.alive, true);
  assert.equal(fake.registry.get(agy.terminalId!)?.alive, true);

  // Verify LIFO history order
  assert.deepEqual(
    coordinator.listClosedHistory(workspace.id).map((h) => h.tabId),
    [exitedTerm.tab!.id, agy.tab!.id, codex.tab!.id, claude.tab!.id],
  );

  // Reopen in reverse closing order: exitedTerm -> agy -> codex -> claude
  const r1 = await coordinator.reopenTab({ type: 'agency.tab.reopen', requestId: 'r-1', workspaceId: workspace.id });
  assert.equal(r1.tabId, exitedTerm.tab!.id);
  assert.equal(runtime.get(exitedTerm.id)?.lifecycle, 'exited', 'exited tab must not silently restart');
  assert.equal(runtime.get(exitedTerm.id)?.exitCode, 42);

  const r2 = await coordinator.reopenTab({ type: 'agency.tab.reopen', requestId: 'r-2', workspaceId: workspace.id });
  const r3 = await coordinator.reopenTab({ type: 'agency.tab.reopen', requestId: 'r-3', workspaceId: workspace.id });
  const r4 = await coordinator.reopenTab({ type: 'agency.tab.reopen', requestId: 'r-4', workspaceId: workspace.id });
  assert.deepEqual([r2.tabId, r3.tabId, r4.tabId], [agy.tab!.id, codex.tab!.id, claude.tab!.id]);

  // Zero duplicate spawns; profiles, nativeSessionId, models, and original tab order preserved
  assert.equal(fake.opens.length, opensBeforeClose);
  assert.equal(runtime.get(claude.id)?.profileId, 'claude-main');
  assert.equal(runtime.get(claude.id)?.nativeSessionId, 'native-claude-main');
  assert.equal(runtime.get(claude.id)?.selectedModel, 'claude-code-model-x');
  assert.equal(runtime.get(codex.id)?.profileId, 'codex-main');
  assert.equal(runtime.get(agy.id)?.profileId, 'agy-main');
  assert.deepEqual(
    runtime.liveList(workspace.id).filter(s => s.tab?.current && !s.tab.closedAt).sort((a, b) => a.tab!.order - b.tab!.order).map(s => s.tab!.id),
    [claude.tab!.id, codex.tab!.id, agy.tab!.id, exitedTerm.tab!.id],
  );

  // Bounded 20-entry capacity test: close 25 live sessions without terminating any evicted running session
  const createdBulk = [];
  for (let i = 0; i < 25; i += 1) {
    const s = await coordinator.createNative({ type: 'agency.session.create', requestId: `bulk-${i}`, workspaceId: workspace.id, kind: 'terminal', cols: 80, rows: 24 });
    createdBulk.push(s);
  }
  for (const s of createdBulk) {
    await coordinator.nativeAction({ type: 'agency.tab.action', requestId: `bclose-${s.id}`, workspaceId: workspace.id, tabId: s.tab!.id, action: 'close' });
  }

  const boundedHistory = coordinator.listClosedHistory(workspace.id);
  assert.equal(boundedHistory.length, DEFAULT_CLOSED_TAB_HISTORY_LIMIT, 'history must be bounded to 20 entries');
  assert.deepEqual(
    boundedHistory.map((h) => h.tabId),
    createdBulk.slice(5).reverse().map((s) => s.tab!.id),
    'history retains the 20 most recently closed tabs in LIFO order',
  );
  // Evicted 5 oldest running sessions MUST still be alive!
  assert.equal(fake.getCloses(), 0, 'eviction must never kill running PTYs');
  for (const evicted of createdBulk.slice(0, 5)) {
    assert.equal(fake.registry.get(evicted.terminalId!)?.alive, true);
    assert.equal(runtime.get(evicted.id)?.lifecycle, 'running');
  }

  // Persistence round-trip retains bounded history & closed metadata across store reload
  const reloadedStore = new SplitAgencySessionStore(sessionFile);
  const persistedRows = await reloadedStore.load();
  const persistedClosedWithSeq = persistedRows.filter((row) => row.tab?.closedAt && typeof row.tab.closedSeq === 'number');
  assert.equal(persistedClosedWithSeq.length, DEFAULT_CLOSED_TAB_HISTORY_LIMIT);

  // Explicit terminate on an evicted detached running session kills its PTY cleanly
  const evictedTarget = createdBulk[0]!;
  await coordinator.nativeAction({ type: 'agency.tab.action', requestId: 'term-evicted', workspaceId: workspace.id, tabId: evictedTarget.tab!.id, action: 'terminate' });
  assert.equal(fake.registry.has(evictedTarget.terminalId!), false);
  assert.equal(runtime.get(evictedTarget.id)?.lifecycle, 'exited');
});

test('Web & Editor tabs persist closed history across restart, respect split pane restore & fallback, exempt history from 7d compaction, and clean up on workspace shutdown', async (t) => {
  const { writeFile, mkdir } = await import('node:fs/promises');
  const root = await mkdtemp(path.join(tmpdir(), 'workbench-reversible-webed-'));
  const workDir = path.join(root, 'repo');
  await mkdir(path.join(workDir, 'src'), { recursive: true });
  await writeFile(path.join(workDir, 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');
  t.after(() => rm(root, { recursive: true, force: true }));

  const wsFile = path.join(root, 'workspaces.json');
  const sessionFile = path.join(root, 'agency-sessions.json');
  const webFile = path.join(root, 'web-tabs.json');
  const editorFile = path.join(root, 'editor-tabs.json');
  const layoutFile = path.join(root, 'layouts.json');

  const workspaceStore = new AgencyWorkspaceStore(wsFile);
  await workspaceStore.load();
  const project = await workspaceStore.createProject('MixedDomains');
  const workspace = await workspaceStore.createWorkspace(project.id, 'Main', workDir);
  const lock = new WorkspaceMutex();
  const fake = makeFakeTerminals();

  const runtime1 = new AgencySessionRuntime({
    registry: fake.registry as unknown as ConstructorParameters<typeof AgencySessionRuntime>[0]['registry'],
    store: new SplitAgencySessionStore(sessionFile),
    profiles: { resolveLaunch: async () => { throw new Error('unused'); } },
    workspaces: {
      protectedDirectories: () => [],
      withSessionReservation: (id, work) => lock.runExclusive(id, () => work(workspaceStore.getWorkspace(id))),
    },
  });
  await runtime1.initialize();

  const browser1 = new BrowserTabAdapter({ store: new BrowserTabStore(webFile), workspaceStore });
  await browser1.restore();
  const editor1 = new EditorTabAdapter({ store: new EditorTabStore(editorFile), workspaceStore });
  await editor1.restore();
  const layouts1 = new AgencyLayoutStore(layoutFile);
  await layouts1.initialize();
  const coordinator1 = new AgencyTabCoordinator(runtime1, browser1, workspaceStore, () => {}, layouts1, editor1);

  const shell1 = await coordinator1.createNative({ type: 'agency.session.create', requestId: 's1', workspaceId: workspace.id, kind: 'terminal', cols: 80, rows: 24 });
  const webRes = await coordinator1.webRequest({ type: 'agency.webTab.create', requestId: 'w1', workspaceId: workspace.id, url: 'https://github.com/openai', provider: 'github', title: 'GitHub' });
  assert.equal(webRes?.type, 'agency.webTab.created');
  const webTab = webRes.tab;
  const edRes = await coordinator1.editorRequest({ type: 'agency.editorTab.open', requestId: 'e1', workspaceId: workspace.id, filePath: 'src/a.ts' });
  assert.equal(edRes?.type, 'agency.editorTab.opened');
  const edTab = edRes.tab;

  // Place webTab and edTab into a second split pane before closing them
  const pane2Id = 'pane-2';
  await layouts1.save({
    version: 1,
    workspaceId: workspace.id,
    focusedPaneId: pane2Id,
    maximizedPaneId: null,
    updatedAt: new Date(Date.now() + 20).toISOString(),
    tree: {
      type: 'split',
      id: 'split-1',
      direction: 'row',
      ratio: 0.5,
      first: { type: 'pane', id: 'pane-1', tabIds: [shell1.tab!.id], selectedTabId: shell1.tab!.id },
      second: { type: 'pane', id: 'pane-2', tabIds: [webTab.id, edTab.id], selectedTabId: edTab.id },
    },
  });

  // Close webTab and edTab (edTab closed via nativeAction editor path too)
  await coordinator1.webRequest({ type: 'agency.webTab.close', requestId: 'cw', workspaceId: workspace.id, tabId: webTab.id });
  await coordinator1.nativeAction({ type: 'agency.tab.action', requestId: 'ce', workspaceId: workspace.id, tabId: edTab.id, action: 'close' });

  // Verify 7-day compaction does NOT evict closed web tabs still in closed history
  const rawWeb = await browser1.store.load();
  const compacted = compactClosedWebTabs(rawWeb, { now: Date.now() + 30 * 24 * 60 * 60 * 1000 });
  assert.equal(compacted.some((t) => t.id === webTab.id), true, 'compactClosedWebTabs must preserve closed tabs still referenced by closed history');

  runtime1.dispose();

  // Simulated server restart: fresh stores & coordinator
  const workspaceStore2 = new AgencyWorkspaceStore(wsFile);
  await workspaceStore2.load();
  const runtime2 = new AgencySessionRuntime({
    registry: fake.registry as unknown as ConstructorParameters<typeof AgencySessionRuntime>[0]['registry'],
    store: new SplitAgencySessionStore(sessionFile),
    profiles: { resolveLaunch: async () => { throw new Error('unused'); } },
    workspaces: {
      protectedDirectories: () => [],
      withSessionReservation: (id, work) => lock.runExclusive(id, () => work(workspaceStore2.getWorkspace(id))),
    },
  });
  await runtime2.initialize();
  t.after(() => runtime2.dispose());

  const browser2 = new BrowserTabAdapter({ store: new BrowserTabStore(webFile), workspaceStore: workspaceStore2 });
  await browser2.restore();
  const editor2 = new EditorTabAdapter({ store: new EditorTabStore(editorFile), workspaceStore: workspaceStore2 });
  await editor2.restore();
  const layouts2 = new AgencyLayoutStore(layoutFile);
  await layouts2.initialize();
  const messages2: AgencyServerMessage[] = [];
  const coordinator2 = new AgencyTabCoordinator(runtime2, browser2, workspaceStore2, (m) => messages2.push(m), layouts2, editor2);

  // Web and Editor closed history + pane placement MUST survive restart!
  const reloadedHistory = coordinator2.listClosedHistory(workspace.id);
  assert.deepEqual(reloadedHistory.map((h) => [h.kind, h.tabId, h.paneId, h.paneIndex]), [
    ['editor', edTab.id, 'pane-2', 0],
    ['web', webTab.id, 'pane-2', 0],
  ]);

  // Verify snapshot precedes agency.layout.changed and original pane-2 is restored
  const rEd = await coordinator2.reopenTab({ type: 'agency.tab.reopen', requestId: 're-1', workspaceId: workspace.id });
  assert.equal(rEd.kind, 'editor');
  assert.equal(rEd.paneId, 'pane-2');
  const snapIdx = messages2.findIndex((m) => m.type === 'agency.editorTabs.snapshot');
  const layoutIdx = messages2.findIndex((m) => m.type === 'agency.layout.changed');
  assert.ok(snapIdx !== -1 && layoutIdx !== -1 && snapIdx < layoutIdx, 'snapshot must be broadcast before agency.layout.changed');

  // If preferred pane-2 is removed before webTab reopens, it falls back cleanly to pane-1
  await layouts2.save(reconcileLayout(undefined, workspace.id, [shell1.tab!.id, edTab.id], edTab.id));
  const rWeb = await coordinator2.reopenTab({ type: 'agency.tab.reopen', requestId: 're-2', workspaceId: workspace.id });
  assert.equal(rWeb.tabId, webTab.id);
  assert.equal(rWeb.paneId, 'pane-1');

  // Duplicate open editor file: close edTab, open a new tab for src/a.ts, then reopen edTab -> focuses new tab without duplicate
  await coordinator2.editorRequest({ type: 'agency.editorTab.close', requestId: 'ce-2', workspaceId: workspace.id, tabId: edTab.id });
  const freshEd = await coordinator2.editorRequest({ type: 'agency.editorTab.open', requestId: 'e-new', workspaceId: workspace.id, filePath: 'src/a.ts' });
  assert.equal(freshEd?.type, 'agency.editorTab.opened');
  const dupReopen = await coordinator2.reopenTab({ type: 'agency.tab.reopen', requestId: 're-dup', workspaceId: workspace.id, tabId: edTab.id });
  assert.equal(dupReopen.tabId, freshEd.tab.id);
  assert.equal(editor2.listTabs(workspace.id).length, 1);

  // shutdownWorkspace clears all closed history and stops detached running sessions
  await coordinator2.nativeAction({ type: 'agency.tab.action', requestId: 'close-sh', workspaceId: workspace.id, tabId: shell1.tab!.id, action: 'close' });
  await workspaceStore2.archiveWorkspace(workspace.id);
  await coordinator2.shutdownWorkspace(workspace.id);
  assert.equal(coordinator2.listClosedHistory(workspace.id).length, 0);
  assert.equal(runtime2.hasWorkspaceReferences(workspace.id), false);
});

test('concurrency & order edge cases: Ctrl+Shift+T reopen skips terminating tab and handles non-contiguous order collisions', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'workbench-reversible-conc-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const workspaceStore = new AgencyWorkspaceStore(path.join(root, 'workspaces.json'));
  await workspaceStore.load();
  const project = await workspaceStore.createProject('Conc');
  const workspace = await workspaceStore.createWorkspace(project.id, 'Main', root);
  const lock = new WorkspaceMutex();
  const fake = makeFakeTerminals();

  let releaseClose!: () => void;
  const origClose = fake.registry.close.bind(fake.registry);
  fake.registry.close = (id: TerminalId) => {
    const row = fake.descriptors.get(id);
    if (!row) return false;
    fake.descriptors.delete(id);
    row.alive = false;
    row.exitCode = 0;
    releaseClose = () => fake.registry.emit('exit', id, 0, null);
    return true;
  };
  void origClose;

  const runtime = new AgencySessionRuntime({
    registry: fake.registry as unknown as ConstructorParameters<typeof AgencySessionRuntime>[0]['registry'],
    store: new SplitAgencySessionStore(path.join(root, 'sessions.json')),
    profiles: { resolveLaunch: async () => { throw new Error('unused'); } },
    workspaces: {
      protectedDirectories: () => [],
      withSessionReservation: (id, work) => lock.runExclusive(id, () => work(workspaceStore.getWorkspace(id))),
    },
  });
  await runtime.initialize();
  t.after(() => runtime.dispose());
  const browser = new BrowserTabAdapter({ store: new BrowserTabStore(path.join(root, 'web.json')), workspaceStore });
  await browser.restore();
  const coordinator = new AgencyTabCoordinator(runtime, browser, workspaceStore, () => {});

  const s1 = await coordinator.createNative({ type: 'agency.session.create', requestId: 's1', workspaceId: workspace.id, kind: 'terminal', cols: 80, rows: 24 });
  const s2 = await coordinator.createNative({ type: 'agency.session.create', requestId: 's2', workspaceId: workspace.id, kind: 'terminal', cols: 80, rows: 24 });
  await coordinator.nativeAction({ type: 'agency.tab.action', requestId: 'c1', workspaceId: workspace.id, tabId: s1.tab!.id, action: 'close' });
  await coordinator.nativeAction({ type: 'agency.tab.action', requestId: 'c2', workspaceId: workspace.id, tabId: s2.tab!.id, action: 'close' });

  // Start terminating most-recent s2 (blocks on exit callback)
  const termPromise = coordinator.nativeAction({ type: 'agency.tab.action', requestId: 'term-s2', workspaceId: workspace.id, tabId: s2.tab!.id, action: 'terminate' });
  await new Promise((r) => setTimeout(r, 20));

  // Concurrently press Ctrl+Shift+T (no tabId): must skip terminating s2 and reopen s1 instead
  const reopened = await coordinator.reopenTab({ type: 'agency.tab.reopen', requestId: 'reopen-conc', workspaceId: workspace.id });
  assert.equal(reopened.tabId, s1.tab!.id, 'reopen without tabId must skip terminating tab s2');

  releaseClose();
  await termPromise;
  assert.equal(runtime.get(s1.id)?.tab?.closedAt, null, 's1 remains open after s2 terminate completes');
  assert.ok(runtime.get(s2.id)?.tab?.closedAt, 's2 remains closed');
});

test('reopened agent, shell, and web tabs reactivate TabActivityManager tracking and OSC 133 parsing', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'workbench-reversible-activity-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const workspaceStore = new AgencyWorkspaceStore(path.join(root, 'workspaces.json'));
  await workspaceStore.load();
  const project = await workspaceStore.createProject('Activity');
  const workspace = await workspaceStore.createWorkspace(project.id, 'Main', root);
  const lock = new WorkspaceMutex();
  const fake = makeFakeTerminals();

  const claudeProfile: AgencyProfileLaunchProvider = {
    async resolveLaunch(input) {
      return {
        profileId: input.profileId,
        provider: 'claude-code',
        file: '/bin/echo',
        args: ['run'],
        env: {},
        nativeIdentity: {
          provider: 'claude-code',
          home: path.join(root, input.profileId),
          bindingId: createHash('sha256').update(input.profileId).digest('hex'),
        },
        session: { kind: 'known', sessionId: `native-${input.profileId}` },
        appliedModel: input.model ?? null,
        appliedEffort: input.effort ?? null,
        launchToken: input.launchToken,
        proposedSessionId: input.proposedSessionId,
        cwd: input.cwd,
      };
    },
  };

  const runtime = new AgencySessionRuntime({
    registry: fake.registry as unknown as ConstructorParameters<typeof AgencySessionRuntime>[0]['registry'],
    store: new SplitAgencySessionStore(path.join(root, 'sessions.json')),
    profiles: claudeProfile,
    workspaces: {
      protectedDirectories: () => [],
      withSessionReservation: (id, work) => lock.runExclusive(id, () => work(workspaceStore.getWorkspace(id))),
    },
  });
  await runtime.initialize();
  t.after(() => runtime.dispose());

  const browser = new BrowserTabAdapter({ store: new BrowserTabStore(path.join(root, 'web.json')), workspaceStore });
  await browser.restore();
  const layoutStore = new AgencyLayoutStore(path.join(root, 'layouts.json'));
  await layoutStore.initialize();
  const coordinator = new AgencyTabCoordinator(runtime, browser, workspaceStore, () => {}, layoutStore);

  const notificationStore = new AgencyNotificationStore(path.join(root, 'notifications.json'));
  await notificationStore.initialize();
  const activityManager = new TabActivityManager({ notificationStore, storageDir: root });
  await activityManager.initialize();
  t.after(() => activityManager.dispose());

  const broadcasts: unknown[] = [];
  const unwire = wireSessionEvents({
    services: {
      registry: fake.registry as unknown as Parameters<typeof wireSessionEvents>[0]['services']['registry'],
      agencyRuntime: runtime,
      agencyWorkspaceStore: workspaceStore,
      agencyActivityManager: activityManager,
      agencyNotificationStore: notificationStore,
      tabCoordinator: coordinator,
      tabReady: Promise.resolve(),
    },
    hub: { broadcast: (msg) => { broadcasts.push(msg); } },
    history: { refreshHistoryBindings: () => {} },
  });
  t.after(() => unwire());

  const fakeSocket = {} as Parameters<typeof handleSessionMessage>[1]['socket'];
  const replies: unknown[] = [];
  const ctx = {
    agencyActivityManager: activityManager,
    agencyRuntime: runtime,
    send: (_s: unknown, msg: unknown) => { replies.push(msg); },
    socket: fakeSocket,
    tabCoordinator: coordinator,
  } as unknown as Parameters<typeof handleSessionMessage>[1];

  const shell = await coordinator.createNative({
    type: 'agency.session.create', requestId: 'c-sh', workspaceId: workspace.id, kind: 'terminal', cols: 80, rows: 24,
  });
  const agent = await coordinator.createNative({
    type: 'agency.session.create', requestId: 'c-ag', workspaceId: workspace.id, kind: 'agent', profileId: 'claude-a' as CliProfileId, cols: 80, rows: 24,
  });
  const webCreated = await coordinator.webRequest({
    type: 'agency.webTab.create', requestId: 'c-web', workspaceId: workspace.id, url: 'https://chatgpt.com', provider: 'chatgpt', title: 'ChatGPT', select: true,
  });
  assert.equal(webCreated?.type, 'agency.webTab.created');
  const web = webCreated.tab;

  await until(() =>
    activityManager.getRecord(workspace.id, shell.tab!.id)?.closed === false &&
    activityManager.getRecord(workspace.id, agent.tab!.id)?.closed === false,
  );
  await activityManager.ensureTab({ workspaceId: workspace.id, tabId: web.id, source: 'browser' });

  // Close all three non-destructively (reversible closure)
  await handleSessionMessage({ type: 'agency.tab.action', requestId: 'cl-sh', workspaceId: workspace.id, tabId: shell.tab!.id, action: 'close' }, ctx);
  await handleSessionMessage({ type: 'agency.tab.action', requestId: 'cl-ag', workspaceId: workspace.id, tabId: agent.tab!.id, action: 'close' }, ctx);
  await coordinator.webRequest({ type: 'agency.webTab.close', requestId: 'cl-web', workspaceId: workspace.id, tabId: web.id });
  await activityManager.closeTab(workspace.id, web.id);

  await until(() =>
    activityManager.getRecord(workspace.id, shell.tab!.id)?.closed === true &&
    activityManager.getRecord(workspace.id, agent.tab!.id)?.closed === true &&
    activityManager.getRecord(workspace.id, web.id)?.closed === true,
  );

  // Stale agent activity while closed must be ignored
  await activityManager.handleCliActivity({
    workspaceId: workspace.id, projectId: project.id, tabId: agent.tab!.id, sessionId: agent.id,
    provider: 'claude', tabName: 'Claude', nextActivity: 'finished', lifecycle: 'running',
    taskId: 'turn-while-closed', completionEvidence: 'native-turn',
  });
  assert.equal(notificationStore.list().length, 0, 'closed tab must not create notifications');

  // Direct ensureTab WITHOUT allowReopen must continue rejecting closed tab reactivation
  assert.equal((await activityManager.ensureTab({ workspaceId: workspace.id, tabId: agent.tab!.id, sessionId: agent.id, source: 'cli' })).closed, true);

  // Reopen web, agent, shell in LIFO order via session handler
  for (let i = 0; i < 3; i += 1) {
    await handleSessionMessage({ type: 'agency.tab.reopen', requestId: `ro-${i}`, workspaceId: workspace.id }, ctx);
  }

  await until(() =>
    activityManager.getRecord(workspace.id, web.id)?.closed === false &&
    activityManager.getRecord(workspace.id, agent.tab!.id)?.closed === false &&
    activityManager.getRecord(workspace.id, shell.tab!.id)?.closed === false,
  );

  // Agent activity and completion notifications resume on reopened tab
  await activityManager.handleCliActivity({
    workspaceId: workspace.id, projectId: project.id, tabId: agent.tab!.id, sessionId: agent.id,
    provider: 'claude', tabName: 'Claude', nextActivity: 'working', lifecycle: 'running', taskId: 'turn-reopened',
  });
  assert.equal(activityManager.getTabState(workspace.id, agent.tab!.id), 'working');
  await activityManager.handleCliActivity({
    workspaceId: workspace.id, projectId: project.id, tabId: agent.tab!.id, sessionId: agent.id,
    provider: 'claude', tabName: 'Claude', nextActivity: 'finished', lifecycle: 'running',
    taskId: 'turn-reopened', completionEvidence: 'native-turn',
  });
  assert.equal(activityManager.getTabState(workspace.id, agent.tab!.id), 'finished');
  assert.equal(notificationStore.list().length, 1, 'reopened agent tab must emit notifications again');

  // Shell OSC 133 parser is recreated and attached on reopen
  fake.registry.emitOutput(shell.terminalId!, ShellSequences.commandStart);
  await until(() => activityManager.getTabState(workspace.id, shell.tab!.id) === 'working');
  fake.registry.emitOutput(shell.terminalId!, ShellSequences.commandExit(0) + ShellSequences.promptStart);
  await until(() => activityManager.getTabState(workspace.id, shell.tab!.id) === 'idle');
});

test('explicit terminate blocks subsequent reopenTab and racing reopen, while evicted live detached session remains reopenable', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'workbench-reversible-term-gate-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const workspaceStore = new AgencyWorkspaceStore(path.join(root, 'workspaces.json'));
  await workspaceStore.load();
  const project = await workspaceStore.createProject('TermGate');
  const workspace = await workspaceStore.createWorkspace(project.id, 'Main', root);
  const lock = new WorkspaceMutex();
  const fake = makeFakeTerminals();

  let releaseClose!: () => void;
  fake.registry.close = (id: TerminalId) => {
    const row = fake.descriptors.get(id);
    if (!row) return false;
    fake.descriptors.delete(id);
    row.alive = false;
    row.exitCode = 0;
    releaseClose = () => fake.registry.emit('exit', id, 0, null);
    return true;
  };

  const sessionFile = path.join(root, 'agency-sessions.json');
  const runtime = new AgencySessionRuntime({
    registry: fake.registry as unknown as ConstructorParameters<typeof AgencySessionRuntime>[0]['registry'],
    store: new SplitAgencySessionStore(sessionFile),
    profiles: { resolveLaunch: async () => { throw new Error('unused'); } },
    workspaces: {
      protectedDirectories: () => [],
      withSessionReservation: (id, work) => lock.runExclusive(id, () => work(workspaceStore.getWorkspace(id))),
    },
  });
  await runtime.initialize();
  t.after(() => runtime.dispose());
  const browser = new BrowserTabAdapter({ store: new BrowserTabStore(path.join(root, 'web.json')), workspaceStore });
  await browser.restore();
  const coordinator = new AgencyTabCoordinator(runtime, browser, workspaceStore, () => {});

  const target = await coordinator.createNative({ type: 'agency.session.create', requestId: 'tg-1', workspaceId: workspace.id, kind: 'terminal', cols: 80, rows: 24 });
  await coordinator.nativeAction({ type: 'agency.tab.action', requestId: 'tg-close', workspaceId: workspace.id, tabId: target.tab!.id, action: 'close' });

  // Concurrent reopen({ tabId }) during pending terminate awaits termination and then fails cleanly with not-found
  const termPromise = coordinator.nativeAction({ type: 'agency.tab.action', requestId: 'tg-term', workspaceId: workspace.id, tabId: target.tab!.id, action: 'terminate' });
  await new Promise((r) => setTimeout(r, 20));
  const raceReopen = assert.rejects(
    () => coordinator.reopenTab({ type: 'agency.tab.reopen', requestId: 'tg-reopen-race', workspaceId: workspace.id, tabId: target.tab!.id }),
    (err: { code?: string }) => err?.code === 'not-found',
  );

  releaseClose();
  await Promise.all([termPromise, raceReopen]);
  assert.equal(runtime.get(target.id)?.stoppedByUser, true);
  assert.ok(runtime.get(target.id)?.tab?.closedAt);

  // Subsequent explicit reopen({ tabId }) after termination completes must still reject with not-found
  await assert.rejects(
    () => coordinator.reopenTab({ type: 'agency.tab.reopen', requestId: 'tg-reopen-after', workspaceId: workspace.id, tabId: target.tab!.id }),
    (err: { code?: string }) => err?.code === 'not-found',
  );

  // Terminating an already-exited natural session must also set stoppedByUser so it cannot reopen via tabId
  const natural = await coordinator.createNative({ type: 'agency.session.create', requestId: 'tg-nat', workspaceId: workspace.id, kind: 'terminal', cols: 80, rows: 24 });
  fake.registry.exit(natural.terminalId!, 0);
  await until(() => runtime.get(natural.id)?.lifecycle === 'exited');
  await coordinator.nativeAction({ type: 'agency.tab.action', requestId: 'tg-nat-term', workspaceId: workspace.id, tabId: natural.tab!.id, action: 'terminate' });
  assert.equal(runtime.get(natural.id)?.stoppedByUser, true);
  await assert.rejects(
    () => coordinator.reopenTab({ type: 'agency.tab.reopen', requestId: 'tg-nat-reopen', workspaceId: workspace.id, tabId: natural.tab!.id }),
    (err: { code?: string }) => err?.code === 'not-found',
  );

  // Evicted live detached session (closedSeq === null after eviction, still running) remains reopenable by tabId
  const bulk: typeof target[] = [];
  for (let i = 0; i < DEFAULT_CLOSED_TAB_HISTORY_LIMIT + 2; i += 1) {
    const row = await coordinator.createNative({ type: 'agency.session.create', requestId: `ev-${i}`, workspaceId: workspace.id, kind: 'terminal', cols: 80, rows: 24 });
    bulk.push(row);
  }
  for (const row of bulk) {
    await coordinator.nativeAction({ type: 'agency.tab.action', requestId: `ev-c-${row.id}`, workspaceId: workspace.id, tabId: row.tab!.id, action: 'close' });
  }
  const evictedLive = bulk[0]!;
  assert.equal(coordinator.listClosedHistory(workspace.id).some((h) => h.tabId === evictedLive.tab!.id), false);
  const reopenedEvicted = await coordinator.reopenTab({ type: 'agency.tab.reopen', requestId: 'ev-reopen', workspaceId: workspace.id, tabId: evictedLive.tab!.id });
  assert.equal(reopenedEvicted.tabId, evictedLive.tab!.id);
  assert.equal(runtime.get(evictedLive.id)?.tab?.closedAt, null);
});

test('SplitAgencySessionStore preserves history-to-live row if live store write fails, and resumeTab+reopen selects new sessionId and serializes activity', async (t) => {
  const { mkdir, rm: rmFile } = await import('node:fs/promises');
  const root = await mkdtemp(path.join(tmpdir(), 'workbench-reversible-splitstore-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const sessionFile = path.join(root, 'agency-sessions.json');
  const store = new SplitAgencySessionStore(sessionFile);
  const now = new Date().toISOString();
  const exitedClosedRow: AgencyRuntimeSession = {
    id: randomUUID() as RuntimeSessionId,
    workspaceId: randomUUID() as WorkspaceId,
    kind: 'terminal',
    profileId: null,
    terminalId: null,
    lifecycle: 'exited',
    activity: 'offline',
    exitCode: 0,
    nativeSessionId: null,
    selectedModel: null,
    selectedEffort: null,
    stoppedByUser: false,
    createdAt: now,
    updatedAt: now,
    startedAt: now,
    stoppedAt: now,
    tab: { id: randomUUID(), order: 0, selected: false, current: true, closedAt: now, closedSeq: 1, name: 'Old Shell', terminalNumber: 1 },
  };
  await store.save([exitedClosedRow]);
  // Load through a fresh SplitAgencySessionStore so loadedHistory tracks exitedClosedRow
  const storeForReopen = new SplitAgencySessionStore(sessionFile);
  const loadedBefore = await storeForReopen.load();
  assert.equal(loadedBefore.length, 1);

  // Move row back to live while making live store file un-writable (replace with directory)
  const reopenedCopy: AgencyRuntimeSession = {
    ...exitedClosedRow,
    updatedAt: new Date(Date.now() + 10).toISOString(),
    tab: { ...exitedClosedRow.tab!, closedAt: null, selected: true, closedSeq: null },
  };
  await rmFile(sessionFile, { force: true });
  await mkdir(sessionFile);
  await assert.rejects(() => storeForReopen.save([reopenedCopy]));
  await rmFile(sessionFile, { recursive: true, force: true });

  // Reloading from disk MUST still contain the exitedClosedRow from history store (never lost!)
  const reloaded = await new SplitAgencySessionStore(sessionFile).load();
  assert.equal(reloaded.length, 1);
  assert.equal(reloaded[0]!.id, exitedClosedRow.id);
  assert.ok(reloaded[0]!.tab?.closedAt);

  // Resume + Close + Reopen via handleSessionMessage must select the new sessionId and keep shell tracking accurate
  const workspaceStore = new AgencyWorkspaceStore(path.join(root, 'workspaces.json'));
  await workspaceStore.load();
  const project = await workspaceStore.createProject('ResumeProj');
  const workspace = await workspaceStore.createWorkspace(project.id, 'Main', root);
  const lock = new WorkspaceMutex();
  const fake = makeFakeTerminals();
  const runtime = new AgencySessionRuntime({
    registry: fake.registry as unknown as ConstructorParameters<typeof AgencySessionRuntime>[0]['registry'],
    store: new SplitAgencySessionStore(path.join(root, 'rt-sessions.json')),
    profiles: { resolveLaunch: async () => { throw new Error('unused'); } },
    workspaces: {
      protectedDirectories: () => [],
      withSessionReservation: (id, work) => lock.runExclusive(id, () => work(workspaceStore.getWorkspace(id))),
    },
  });
  await runtime.initialize();
  t.after(() => runtime.dispose());
  const browser = new BrowserTabAdapter({ store: new BrowserTabStore(path.join(root, 'web.json')), workspaceStore });
  await browser.restore();
  const coordinator = new AgencyTabCoordinator(runtime, browser, workspaceStore, () => {});
  const notificationStore = new AgencyNotificationStore(path.join(root, 'notifications.json'));
  await notificationStore.initialize();
  const activityManager = new TabActivityManager({ notificationStore, storageDir: root });
  await activityManager.initialize();
  t.after(() => activityManager.dispose());

  const unwire = wireSessionEvents({
    services: {
      registry: fake.registry as unknown as Parameters<typeof wireSessionEvents>[0]['services']['registry'],
      agencyRuntime: runtime,
      agencyWorkspaceStore: workspaceStore,
      agencyActivityManager: activityManager,
      agencyNotificationStore: notificationStore,
      tabCoordinator: coordinator,
      tabReady: Promise.resolve(),
    },
    hub: { broadcast: () => {} },
    history: { refreshHistoryBindings: () => {} },
  });
  t.after(() => unwire());

  const ctx = {
    agencyActivityManager: activityManager,
    agencyRuntime: runtime,
    send: () => {},
    socket: {} as Parameters<typeof handleSessionMessage>[1]['socket'],
    tabCoordinator: coordinator,
  } as unknown as Parameters<typeof handleSessionMessage>[1];

  const initial = await coordinator.createNative({ type: 'agency.session.create', requestId: 'rs-1', workspaceId: workspace.id, kind: 'terminal', cols: 80, rows: 24 });
  fake.registry.exit(initial.terminalId!, 0);
  await until(() => runtime.get(initial.id)?.lifecycle === 'exited');

  const resumed = await runtime.resumeTab(workspace.id, initial.tab!.id);
  assert.notEqual(resumed.id, initial.id);
  assert.equal(resumed.tab?.id, initial.tab!.id);

  await handleSessionMessage({ type: 'agency.tab.action', requestId: 'rs-close', workspaceId: workspace.id, tabId: initial.tab!.id, action: 'close' }, ctx);
  await until(() => activityManager.getRecord(workspace.id, initial.tab!.id)?.closed === true);

  await handleSessionMessage({ type: 'agency.tab.reopen', requestId: 'rs-reopen', workspaceId: workspace.id, tabId: initial.tab!.id }, ctx);
  await until(() => activityManager.getRecord(workspace.id, initial.tab!.id)?.closed === false);

  // Record must reference the NEW resumed sessionId, not initial.id, and OSC 133 must work
  assert.equal(activityManager.getRecord(workspace.id, initial.tab!.id)?.sessionId, resumed.id);
  fake.registry.emitOutput(resumed.terminalId!, ShellSequences.commandStart);
  await until(() => activityManager.getTabState(workspace.id, initial.tab!.id) === 'working');

  // Rapid reopen followed immediately by close must settle with closed=true and ignore late OSC 133
  await handleSessionMessage({ type: 'agency.tab.action', requestId: 'rs-c2', workspaceId: workspace.id, tabId: initial.tab!.id, action: 'close' }, ctx);
  await until(() => activityManager.getRecord(workspace.id, initial.tab!.id)?.closed === true);
  fake.registry.emitOutput(resumed.terminalId!, ShellSequences.commandExit(0) + ShellSequences.promptStart);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(activityManager.getRecord(workspace.id, initial.tab!.id)?.closed, true);
});
