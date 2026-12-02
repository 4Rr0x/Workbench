import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  DEFAULT_CLOSED_TAB_HISTORY_LIMIT,
  type AgencyServerMessage,
  type RuntimeSessionId,
  type TerminalDescriptor,
  type TerminalId,
} from '@anvilary/workbench-shared';
import { MAX_SESSIONS } from '../../../src/pty-host/pty-host-types.js';
import { AgentRegistry } from '../../../src/agents/registry.js';
import { BrowserTabAdapter } from '../../../src/features/browser/browser-tab-adapter.js';
import { BrowserTabStore } from '../../../src/features/browser/browser-tab-store.js';
import { EditorTabAdapter } from '../../../src/features/editor/editor-tab-adapter.js';
import { EditorTabStore } from '../../../src/features/editor/editor-tab-store.js';
import {
  AgencyRuntimeError,
  AgencySessionRuntime,
} from '../../../src/features/sessions/session-runtime.js';
import { SplitAgencySessionStore } from '../../../src/features/sessions/session-store.js';
import { AppSettingsService } from '../../../src/features/settings/app-settings-service.js';
import { SettingsStore } from '../../../src/features/settings/settings-store.js';
import { TerminalRegistry } from '../../../src/features/terminals/terminal-registry.js';
import type { OpenTabsStore } from '../../../src/features/terminals/open-tabs-store.js';
import { AgencyLayoutStore } from '../../../src/features/workspaces/layout-store.js';
import { AgencyTabCoordinator } from '../../../src/features/workspaces/tab-coordinator.js';
import { WorkspaceMutex } from '../../../src/features/workspaces/workspace-lock.js';
import { AgencyWorkspaceStore } from '../../../src/features/workspaces/workspace-store.js';

class DisposableOpenTabsStore {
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
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('Timed out waiting for condition');
}

test('real PTY: PID preserved across close (keep), reopen without duplicate spawn, and unrelated PTYs unaffected', { skip: process.platform !== 'linux', timeout: 25000 }, async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'wb18-amendment-pty-'));
  const workDir = path.join(root, 'repo');
  await mkdir(workDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const workspaceStore = new AgencyWorkspaceStore(path.join(root, 'workspaces.json'));
  await workspaceStore.load();
  const project = await workspaceStore.createProject('AmendmentPTY');
  const workspace = await workspaceStore.createWorkspace(project.id, 'Main', workDir);
  const lock = new WorkspaceMutex();

  const registry = new TerminalRegistry(
    new AgentRegistry([]),
    { file: '/bin/bash', args: ['--norc', '--noprofile', '-i'], name: 'bash' },
    new DisposableOpenTabsStore() as unknown as OpenTabsStore,
    undefined,
    undefined,
    undefined,
    { persistentPty: false },
  );
  t.after(() => registry.disposeAll());

  const runtime = new AgencySessionRuntime({
    registry,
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
  const editor = new EditorTabAdapter({ store: new EditorTabStore(path.join(root, 'editor.json')), workspaceStore });
  await editor.restore();
  const layouts = new AgencyLayoutStore(path.join(root, 'layouts.json'));
  await layouts.initialize();

  const broadcasts: AgencyServerMessage[] = [];
  const coordinator = new AgencyTabCoordinator(runtime, browser, workspaceStore, (m) => broadcasts.push(m), layouts, editor);

  const tabA = await coordinator.createNative({
    type: 'agency.session.create',
    requestId: 'c-a',
    workspaceId: workspace.id,
    kind: 'terminal',
    cols: 80,
    rows: 24,
  });
  const tabB = await coordinator.createNative({
    type: 'agency.session.create',
    requestId: 'c-b',
    workspaceId: workspace.id,
    kind: 'terminal',
    cols: 80,
    rows: 24,
  });
  assert.ok(tabA.terminalId && tabA.tab && tabB.terminalId && tabB.tab);

  const initialDescA = registry.get(tabA.terminalId);
  const initialDescB = registry.get(tabB.terminalId);
  assert.ok(initialDescA && typeof initialDescA.pid === 'number' && initialDescA.pid > 0, 'real PTY must expose numeric OS pid');
  assert.ok(initialDescB && typeof initialDescB.pid === 'number' && initialDescB.pid > 0);
  const pidA = initialDescA.pid;
  const pidB = initialDescB.pid;

  // Non-destructive close on A keeps PTY alive with identical PID and leaves B untouched
  await coordinator.nativeAction({
    type: 'agency.tab.action',
    requestId: 'close-a',
    workspaceId: workspace.id,
    tabId: tabA.tab.id,
    action: 'close',
  });

  const detachedDescA = registry.get(tabA.terminalId);
  assert.ok(detachedDescA && detachedDescA.alive);
  assert.equal(detachedDescA.pid, pidA);
  assert.equal(registry.get(tabB.terminalId)?.alive, true);
  assert.equal(registry.get(tabB.terminalId)?.pid, pidB);

  // Reopen A (twice concurrently to prove race-safe idempotency -> zero duplicate spawn)
  const [reopen1, reopen2] = await Promise.allSettled([
    coordinator.reopenTab({ type: 'agency.tab.reopen', requestId: 'r1', workspaceId: workspace.id, tabId: tabA.tab.id }),
    coordinator.reopenTab({ type: 'agency.tab.reopen', requestId: 'r2', workspaceId: workspace.id, tabId: tabA.tab.id }),
  ]);
  assert.equal(reopen1.status, 'fulfilled');
  assert.equal(reopen1.value.tabId, tabA.tab.id);
  assert.equal(reopen2.status, 'rejected');
  assert.equal(registry.get(tabA.terminalId)?.pid, pidA);
  assert.equal(registry.list().filter((d) => d.alive).length, 2, 'zero duplicate PTY spawned');

  // Explicit terminate kills A's PTY and clears its PID while B stays alive with original PID
  await coordinator.nativeAction({
    type: 'agency.tab.action',
    requestId: 'term-a',
    workspaceId: workspace.id,
    tabId: tabA.tab.id,
    action: 'terminate',
  });
  await until(() => !registry.has(tabA.terminalId!));
  assert.equal(registry.get(tabB.terminalId)?.alive, true);
  assert.equal(registry.get(tabB.terminalId)?.pid, pidB);
});

test('detached PTYs count against capacity until explicit terminate; >20 eviction keeps detached session discoverable & terminable; backend reload preserves detached PID & cleans up on workspace deletion', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'wb18-amendment-cap-'));
  await mkdir(root, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const workspaceStore = new AgencyWorkspaceStore(path.join(root, 'workspaces.json'));
  await workspaceStore.load();
  const project = await workspaceStore.createProject('CapacityProject');
  const workspace = await workspaceStore.createWorkspace(project.id, 'Main', root);
  const lock = new WorkspaceMutex();

  let pidCounter = 41000;
  const descriptors = new Map<TerminalId, TerminalDescriptor>();
  let failSave = false;
  const registry = Object.assign(new EventEmitter(), {
    async open(options: { cwd: string; kind?: string; historyId?: string }): Promise<TerminalDescriptor> {
      if ([...descriptors.values()].filter((d) => d.alive).length >= MAX_SESSIONS) {
        const err = new Error('Too many open terminals') as Error & { code?: string };
        err.code = 'too-many-terminals';
        throw err;
      }
      const terminalId = randomUUID() as TerminalId;
      const pid = ++pidCounter;
      const desc: TerminalDescriptor = {
        terminalId,
        kind: options.kind === 'shell' ? 'shell' : 'agent',
        agent: options.kind === 'shell' ? null : 'codex',
        cwd: options.cwd,
        sessionId: '',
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
        pid,
      };
      descriptors.set(terminalId, desc);
      return desc;
    },
    get: (id: TerminalId) => descriptors.get(id) ?? null,
    has: (id: TerminalId) => descriptors.has(id),
    list: () => [...descriptors.values()],
    close(id: TerminalId) {
      const desc = descriptors.get(id);
      if (!desc) return false;
      desc.alive = false;
      desc.pid = null;
      desc.exitCode = 0;
      descriptors.delete(id);
      queueMicrotask(() => registry.emit('exit', id, 0, null));
      return true;
    },
    activityOf: () => 'unknown' as const,
    attach: () => ({ replay: '' }),
    detach: () => {},
    detachAll: () => {},
  });

  const baseStore = new SplitAgencySessionStore(path.join(root, 'sessions.json'));
  const guardedStore = {
    load: () => baseStore.load(),
    save: async (snapshot: Awaited<ReturnType<SplitAgencySessionStore['load']>>) => {
      if (failSave) throw new Error('disk full');
      return baseStore.save(snapshot);
    },
    flush: () => baseStore.flush(),
  };

  const runtime = new AgencySessionRuntime({
    registry: registry as unknown as TerminalRegistry,
    store: guardedStore as unknown as SplitAgencySessionStore,
    profiles: { resolveLaunch: async () => { throw new Error('unused'); } },
    workspaces: {
      protectedDirectories: () => [],
      withSessionReservation: (id, work) => lock.runExclusive(id, () => work(workspaceStore.getWorkspace(id))),
    },
  });
  await runtime.initialize();

  const browser = new BrowserTabAdapter({ store: new BrowserTabStore(path.join(root, 'web.json')), workspaceStore });
  await browser.restore();
  const layouts = new AgencyLayoutStore(path.join(root, 'layouts.json'));
  await layouts.initialize();
  const coordinator = new AgencyTabCoordinator(runtime, browser, workspaceStore, () => {}, layouts);

  // Fill closed-tab history beyond 20 entries using non-destructive close so #0 is evicted while remaining live
  const openedTabs: Array<{ tabId: string; sessionId: RuntimeSessionId; terminalId: TerminalId; pid: number }> = [];
  for (let i = 0; i < DEFAULT_CLOSED_TAB_HISTORY_LIMIT + 1; i += 1) {
    const res = await coordinator.createNative({
      type: 'agency.session.create',
      requestId: `c-${i}`,
      workspaceId: workspace.id,
      kind: 'terminal',
      cols: 80,
      rows: 24,
    });
    assert.ok(res.tab && res.terminalId && res.id);
    const pid = descriptors.get(res.terminalId)!.pid!;
    openedTabs.push({ tabId: res.tab.id, sessionId: res.id, terminalId: res.terminalId, pid });
    await coordinator.nativeAction({
      type: 'agency.tab.action',
      requestId: `close-${i}`,
      workspaceId: workspace.id,
      tabId: res.tab.id,
      action: 'close',
    });
  }
  for (let i = 1; i < openedTabs.length; i += 1) {
    await coordinator.nativeAction({
      type: 'agency.tab.action',
      requestId: `term-hist-${i}`,
      workspaceId: workspace.id,
      tabId: openedTabs[i]!.tabId,
      action: 'terminate',
    });
  }
  await until(() => descriptors.size === 1, 2000);

  // Evicted #0 must NOT be in 20-entry Ctrl+Shift+T closed stack, yet remains in sessions & discoverable with PID and explicitly terminable
  const closedStackIds = new Set(coordinator.listClosedHistory().filter((c) => c.workspaceId === workspace.id).map((c) => c.tabId));
  assert.equal(closedStackIds.has(openedTabs[0]!.tabId), false, 'oldest tab must be evicted from Ctrl+Shift+T history');
  const evictedSession = runtime.list(workspace.id).find((s) => s.id === openedTabs[0]!.sessionId);
  assert.ok(evictedSession && evictedSession.lifecycle === 'running' && evictedSession.tab?.closedAt);
  assert.equal(descriptors.get(openedTabs[0]!.terminalId)?.pid, openedTabs[0]!.pid);

  // Persistence failure during close/terminate must not silently corrupt store or lose live session
  const extra = await coordinator.createNative({
    type: 'agency.session.create',
    requestId: 'c-persist-fail',
    workspaceId: workspace.id,
    kind: 'terminal',
    cols: 80,
    rows: 24,
  });
  failSave = true;
  await assert.rejects(() => coordinator.nativeAction({
    type: 'agency.tab.action',
    requestId: 'close-fail',
    workspaceId: workspace.id,
    tabId: extra.tab!.id,
    action: 'close',
  }), /disk full/);
  failSave = false;

  // Fill remaining capacity up to MAX_SESSIONS with detached sessions (#0 + extra already count for 2)
  const capFill: Array<{ tabId: string; terminalId: TerminalId }> = [];
  for (let i = 2; i < MAX_SESSIONS; i += 1) {
    const res = await coordinator.createNative({
      type: 'agency.session.create',
      requestId: `cap-${i}`,
      workspaceId: workspace.id,
      kind: 'terminal',
      cols: 80,
      rows: 24,
    });
    capFill.push({ tabId: res.tab!.id, terminalId: res.terminalId! });
    await coordinator.nativeAction({
      type: 'agency.tab.action',
      requestId: `cap-close-${i}`,
      workspaceId: workspace.id,
      tabId: res.tab!.id,
      action: 'close',
    });
  }
  assert.equal([...descriptors.values()].filter((d) => d.alive).length, MAX_SESSIONS);
  await assert.rejects(
    () => coordinator.createNative({
      type: 'agency.session.create',
      requestId: 'cap-overflow',
      workspaceId: workspace.id,
      kind: 'terminal',
      cols: 80,
      rows: 24,
    }),
  );

  // Explicitly terminating evicted #0 frees a live slot immediately
  await coordinator.nativeAction({
    type: 'agency.tab.action',
    requestId: 'term-evicted-0',
    workspaceId: workspace.id,
    tabId: openedTabs[0]!.tabId,
    action: 'terminate',
  });
  await until(() => !descriptors.has(openedTabs[0]!.terminalId));
  const afterFree = await coordinator.createNative({
    type: 'agency.session.create',
    requestId: 'after-free',
    workspaceId: workspace.id,
    kind: 'terminal',
    cols: 80,
    rows: 24,
  });
  assert.ok(afterFree.tab && afterFree.terminalId);

  // Simulate backend restart reloading persisted SplitAgencySessionStore while detached PTY descriptors remain adopted in registry
  runtime.dispose();
  const runtimeReloaded = new AgencySessionRuntime({
    registry: registry as unknown as TerminalRegistry,
    store: new SplitAgencySessionStore(path.join(root, 'sessions.json')),
    profiles: { resolveLaunch: async () => { throw new Error('unused'); } },
    workspaces: {
      protectedDirectories: () => [],
      withSessionReservation: (id, work) => lock.runExclusive(id, () => work(workspaceStore.getWorkspace(id))),
    },
  });
  await runtimeReloaded.initialize();
  t.after(() => runtimeReloaded.dispose());
  const coordinatorReloaded = new AgencyTabCoordinator(runtimeReloaded, browser, workspaceStore, () => {}, layouts);
  const reloadedDetached = runtimeReloaded.list(workspace.id).find((s) => s.tab?.id === capFill[0]!.tabId);
  assert.ok(reloadedDetached && reloadedDetached.lifecycle === 'running' && reloadedDetached.tab?.closedAt);
  assert.ok(descriptors.get(reloadedDetached.terminalId!)?.pid);

  // Workspace deletion cleans up active & detached PTYs and closed history
  await coordinatorReloaded.shutdownWorkspace(workspace.id);
  assert.equal(descriptors.size, 0, 'workspace deletion must terminate all running/detached PTYs');
  assert.equal(coordinatorReloaded.listClosedHistory().filter((c) => c.workspaceId === workspace.id).length, 0);
});

test('SettingsStore & AppSettingsService: migrates legacy settings, validates shortcuts/closePolicy, and refuses remote mutations', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'wb18-amendment-settings-'));
  await mkdir(root, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const settingsPath = path.join(root, 'settings.json');
  // Legacy v1 settings file lacking terminalClosePolicy and shortcuts
  await writeFile(settingsPath, JSON.stringify({
    version: 1,
    vault: { enabled: false, dir: null, toolResultMaxChars: 64000 },
    remote: { enabled: false, port: 24837 },
    console: { shell: 'auto' },
    agents: { disabled: [] },
  }));

  const store = new SettingsStore(settingsPath, { platform: 'linux', log: { warn: () => {} } });
  await store.load();
  assert.equal(store.get().terminalClosePolicy, 'ask');
  assert.deepEqual(store.get().shortcuts, {});

  const svc = new AppSettingsService({
    settings: store,
    agents: { disabledIds: () => [] },
    shells: [],
    onShellChange: () => {},
  });

  // Persist close policy + valid shortcut override + null disabled action while invalid Ctrl+C / Escape are dropped
  const updated = await svc.update({
    terminalClosePolicy: 'keep',
    shortcuts: {
      'tabs.newBrowser': { key: 'b', code: 'KeyB', alt: true },
      'tabs.close': null,
      'tabs.newTerminal': { key: 'c', code: 'KeyC', primary: true },
      'general.openSettings': { key: 'Escape', code: 'Escape' },
    },
  });
  assert.equal(updated.terminalClosePolicy, 'keep');
  assert.deepEqual(updated.shortcuts, {
    'tabs.newBrowser': { key: 'b', code: 'KeyB', alt: true },
    'tabs.close': null,
  });

  // Reload from disk verifies persistence
  const store2 = new SettingsStore(settingsPath, { platform: 'linux', log: { warn: () => {} } });
  await store2.load();
  assert.equal(store2.get().terminalClosePolicy, 'keep');
  assert.deepEqual(store2.get().shortcuts, {
    'tabs.newBrowser': { key: 'b', code: 'KeyB', alt: true },
    'tabs.close': null,
  });
  const raw = JSON.parse(await readFile(settingsPath, 'utf8'));
  assert.equal(raw.terminalClosePolicy, 'keep');
});

test('F1 real PTY: bind terminate/close to expectedSessionId, block stale confirmation on replacement session, and preserve replacement PID', { skip: process.platform !== 'linux', timeout: 25000 }, async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'wb18-f1-expected-session-'));
  const workDir = path.join(root, 'repo');
  await mkdir(workDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const workspaceStore = new AgencyWorkspaceStore(path.join(root, 'workspaces.json'));
  await workspaceStore.load();
  const project = await workspaceStore.createProject('F1Project');
  const workspace = await workspaceStore.createWorkspace(project.id, 'Main', workDir);
  const lock = new WorkspaceMutex();

  const registry = new TerminalRegistry(
    new AgentRegistry([]),
    { file: '/bin/bash', args: ['--norc', '--noprofile', '-i'], name: 'bash' },
    new DisposableOpenTabsStore() as unknown as OpenTabsStore,
    undefined,
    undefined,
    undefined,
    { persistentPty: false },
  );
  t.after(() => registry.disposeAll());

  const runtime = new AgencySessionRuntime({
    registry,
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
  const editor = new EditorTabAdapter({ store: new EditorTabStore(path.join(root, 'editor.json')), workspaceStore });
  await editor.restore();
  const layouts = new AgencyLayoutStore(path.join(root, 'layouts.json'));
  await layouts.initialize();

  const coordinator = new AgencyTabCoordinator(runtime, browser, workspaceStore, () => {}, layouts, editor);

  // 1. Intended session termination succeeds with matching expectedSessionId
  const normalTab = await coordinator.createNative({
    type: 'agency.session.create',
    requestId: 'create-normal',
    workspaceId: workspace.id,
    kind: 'terminal',
    cols: 80,
    rows: 24,
  });
  assert.ok(normalTab.tab && normalTab.terminalId);
  await coordinator.nativeAction({
    type: 'agency.tab.action',
    requestId: 'terminate-normal',
    workspaceId: workspace.id,
    tabId: normalTab.tab.id,
    action: 'terminate',
    expectedSessionId: normalTab.id,
  });
  await until(() => !registry.has(normalTab.terminalId!));

  // 2. Replacement session on same tabId after resume is NOT terminated by stale confirmation
  const s1 = await coordinator.createNative({
    type: 'agency.session.create',
    requestId: 'create-s1',
    workspaceId: workspace.id,
    kind: 'terminal',
    cols: 80,
    rows: 24,
  });
  assert.ok(s1.tab && s1.terminalId);
  const sharedTabId = s1.tab.id;

  // Exit S1 so the tab becomes resumable while retaining the same tabId
  registry.close(s1.terminalId);
  await until(() => runtime.get(s1.id)?.lifecycle === 'exited');

  await coordinator.nativeAction({
    type: 'agency.tab.action',
    requestId: 'resume-s2',
    workspaceId: workspace.id,
    tabId: sharedTabId,
    action: 'resume',
  });
  const s2 = runtime.list(workspace.id).find((s) => s.tab?.id === sharedTabId && s.tab.current);
  assert.ok(s2 && s2.id !== s1.id && s2.terminalId && s2.lifecycle === 'running');
  const desc2 = registry.get(s2.terminalId);
  assert.ok(desc2 && desc2.alive && typeof desc2.pid === 'number' && desc2.pid > 0);
  const pid2 = desc2.pid;

  // Stale terminate carrying S1's session ID must fail with conflict and leave S2 untouched
  await assert.rejects(
    coordinator.nativeAction({
      type: 'agency.tab.action',
      requestId: 'stale-terminate-s1',
      workspaceId: workspace.id,
      tabId: sharedTabId,
      action: 'terminate',
      expectedSessionId: s1.id,
    }),
    (err) => err instanceof AgencyRuntimeError && err.code === 'conflict',
  );

  // Stale close carrying S1's session ID must also fail with conflict
  await assert.rejects(
    coordinator.nativeAction({
      type: 'agency.tab.action',
      requestId: 'stale-close-s1',
      workspaceId: workspace.id,
      tabId: sharedTabId,
      action: 'close',
      expectedSessionId: s1.id,
    }),
    (err) => err instanceof AgencyRuntimeError && err.code === 'conflict',
  );

  // Replacement process S2 retains exact PID and remains usable
  const s2After = runtime.get(s2.id);
  const desc2After = registry.get(s2.terminalId);
  assert.equal(s2After?.lifecycle, 'running');
  assert.equal(s2After?.tab?.current, true);
  assert.equal(s2After?.tab?.closedAt, null);
  assert.equal(desc2After?.alive, true);
  assert.equal(desc2After?.pid, pid2);
  let output2 = '';
  const onOutput2 = (id: TerminalId, chunk: string) => {
    if (id === s2.terminalId) output2 += chunk;
  };
  registry.on('output', onOutput2);
  t.after(() => { registry.off('output', onOutput2); });
  assert.equal(registry.write(s2.terminalId, 'echo WB18_F1_STILL_USABLE\n'), true);
  await until(() => output2.includes('WB18_F1_STILL_USABLE'));

  // 3. Concurrent termination (valid expectedSessionId) + stale request + reopen stay deterministic
  const [validTerm, staleConcurrent, reopenConcurrent] = await Promise.allSettled([
    coordinator.nativeAction({
      type: 'agency.tab.action',
      requestId: 'conc-valid-term',
      workspaceId: workspace.id,
      tabId: sharedTabId,
      action: 'terminate',
      expectedSessionId: s2.id,
    }),
    coordinator.nativeAction({
      type: 'agency.tab.action',
      requestId: 'conc-stale-term',
      workspaceId: workspace.id,
      tabId: sharedTabId,
      action: 'terminate',
      expectedSessionId: s1.id,
    }),
    coordinator.reopenTab({
      type: 'agency.tab.reopen',
      requestId: 'conc-reopen',
      workspaceId: workspace.id,
      tabId: sharedTabId,
    }),
  ]);
  assert.equal(validTerm.status, 'fulfilled');
  assert.equal(staleConcurrent.status, 'rejected');
  assert.ok(staleConcurrent.reason instanceof AgencyRuntimeError && staleConcurrent.reason.code === 'conflict');
  assert.equal(reopenConcurrent.status, 'rejected');
  assert.ok(reopenConcurrent.reason instanceof AgencyRuntimeError);
  await until(() => !registry.has(s2.terminalId!));
  assert.equal(runtime.get(s2.id)?.lifecycle, 'exited');
});
