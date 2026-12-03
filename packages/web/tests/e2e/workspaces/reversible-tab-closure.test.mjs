import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { WEB_ROOT } from '../../helpers/paths.mjs';

const WS_ID = '11111111-1111-4111-8111-111111111111';
const TAB_A = '11111111-aaaa-4111-8111-111111111111';
const TAB_B = '22222222-bbbb-4222-8222-222222222222';
const TAB_EXITED = '33333333-cccc-4333-8333-333333333333';
const TAB_EDITOR = '44444444-dddd-4444-8444-444444444444';

const fixture = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Terminal } from '@xterm/xterm';
import { WorkspaceView } from './src/features/workspaces/WorkspaceView.tsx';
import { editorDraftStore } from './src/features/editor/editorDraftStore.ts';
import { setTerminalTabShortcutPassthrough } from './src/features/terminals/terminal-shortcut-preference.ts';
import { getPaneNodes, reconcileLayout, restoreReopenedTabLayout } from '@anvilary/workbench-shared';
window.setTabShortcutPassthrough = setTerminalTabShortcutPassthrough;

const opened = [];
const origOpen = Terminal.prototype.open;
Terminal.prototype.open = function (element) {
  opened.push(this);
  window.terminals = opened;
  return origOpen.call(this, element);
};

window.sent = [];
window.terminalInputs = [];
window.reopenedIds = [];
window.nextCounter = 10;
window.requestDelayMs = 0;
window.failNextReopen = false;

const ws = '${WS_ID}';
const now = new Date().toISOString();
const workspace = { id: ws, projectId: '99999999-9999-4999-8999-999999999999', name: 'Workspace', status: 'active', cwd: '/fixture', createdAt: now, updatedAt: now };

function makeSession(id, tabId, name, terminalId, order, selected, lifecycle = 'running') {
  return {
    id, workspaceId: ws, kind: 'terminal', profileId: null,
    terminalId, lifecycle, activity: lifecycle === 'running' ? 'idle' : 'offline',
    exitCode: lifecycle === 'exited' ? 7 : null,
    nativeSessionId: null, selectedModel: null, selectedEffort: null,
    createdAt: now, updatedAt: now, startedAt: now,
    stoppedAt: lifecycle === 'exited' ? now : null,
    tab: { id: tabId, order, selected, current: true, closedAt: null, name, terminalNumber: order + 1 },
  };
}

const listeners = new Set();
const connection = {
  getStatus: () => 'open',
  onStatus: () => () => {},
  onReopen: () => () => {},
  onMessage(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  send(message) {
    window.sent.push(message);
    if (message.type === 'input') window.terminalInputs.push(message);
    return true;
  },
  sendImmediate(message) { window.sent.push(message); return true; },
};

function Harness() {
  const [sessions, setSessions] = useState([
    makeSession('s-a', '${TAB_A}', 'Shell A', 'term-a', 0, true, 'running'),
    makeSession('s-b', '${TAB_B}', 'Shell B', 'term-b', 1, false, 'running'),
    makeSession('s-ex', '${TAB_EXITED}', 'Exited C', 'term-ex', 2, false, 'exited'),
  ]);
  const [editorTabs, setEditorTabs] = useState([
    { id: '${TAB_EDITOR}', workspaceId: ws, kind: 'editor', filePath: 'dirty.ts', title: 'dirty.ts', order: 3, selected: false, createdAt: now, updatedAt: now, closedAt: null },
  ]);
  const [webTabs, setWebTabs] = useState([]);
  const [closedTabs, setClosedTabs] = useState([]);
  const [savedLayout, setSavedLayout] = useState(undefined);
  const seqRef = React.useRef(0);
  const stateRef = React.useRef({ sessions, editorTabs, webTabs, closedTabs, savedLayout });
  stateRef.current = { sessions, editorTabs, webTabs, closedTabs, savedLayout };

  window.getClosedHistoryCount = () => stateRef.current.closedTabs.length;

  const request = async (message) => {
    window.sent.push(message);
    if (window.requestDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, window.requestDelayMs));
    }
    const snap = stateRef.current;
    if (message.type === 'agency.session.create') {
      const n = ++window.nextCounter;
      const newTabId = '55555555-5555-4555-8555-5555555555' + String(n).padStart(2, '0');
      const created = makeSession('s-' + n, newTabId, 'New Shell ' + n, 'term-' + n, n, true, 'running');
      const nextSessions = [
        ...snap.sessions.map((s) => s.tab ? { ...s, tab: { ...s.tab, selected: false } } : s),
        created,
      ];
      stateRef.current = { ...snap, sessions: nextSessions };
      setSessions(nextSessions);
      return { type: 'agency.session.created', requestId: message.requestId, session: created };
    }
    if (message.type === 'agency.webTab.create') {
      const n = ++window.nextCounter;
      const newTabId = '77777777-7777-4777-8777-7777777777' + String(n).padStart(2, '0');
      const created = {
        id: newTabId,
        workspaceId: ws,
        provider: message.provider || 'other',
        title: (message.title || 'Browser') + ' ' + n,
        url: message.url || 'https://duckduckgo.com/',
        order: n,
        selected: true,
        runtimeState: 'ready',
        createdAt: now,
        updatedAt: now,
        closedAt: null,
      };
      const nextSessions = snap.sessions.map((s) => s.tab ? { ...s, tab: { ...s.tab, selected: false } } : s);
      const nextEditors = snap.editorTabs.map((t) => ({ ...t, selected: false }));
      const nextWeb = [...snap.webTabs.map((w) => ({ ...w, selected: false })), created];
      stateRef.current = { ...snap, sessions: nextSessions, editorTabs: nextEditors, webTabs: nextWeb };
      setSessions(nextSessions);
      setEditorTabs(nextEditors);
      setWebTabs(nextWeb);
      return { type: 'agency.webTab.created', requestId: message.requestId, tab: created };
    }
    if (message.type === 'agency.webTab.close') {
      const closedAt = new Date().toISOString();
      const closedSeq = ++seqRef.current;
      const currentOpen = [
        ...snap.sessions.filter((s) => s.tab?.current && !s.tab.closedAt).map((s) => s.tab.id),
        ...snap.editorTabs.filter((t) => !t.closedAt).map((t) => t.id),
        ...snap.webTabs.filter((w) => !w.closedAt).map((w) => w.id),
      ];
      const preCloseLayout = reconcileLayout(snap.savedLayout, ws, currentOpen);
      let closedPaneId = preCloseLayout.focusedPaneId ?? 'pane-1';
      let closedPaneIndex = null;
      for (const p of getPaneNodes(preCloseLayout.tree)) {
        const idx = p.tabIds.indexOf(message.tabId);
        if (idx !== -1) {
          closedPaneId = p.id;
          closedPaneIndex = idx;
          break;
        }
      }
      let closedWeb = null;
      const nextWeb = snap.webTabs.map((w) => {
        if (w.id === message.tabId) {
          closedWeb = w;
          return { ...w, closedAt, selected: false, closedSeq, closedPaneId, closedPaneIndex };
        }
        return w;
      });
      let nextClosed = snap.closedTabs;
      if (closedWeb) {
        nextClosed = [
          {
            tabId: closedWeb.id, workspaceId: ws, kind: 'web', title: closedWeb.title,
            order: closedWeb.order, paneId: closedPaneId, paneIndex: closedPaneIndex,
            closedAt, closedSeq, url: closedWeb.url, provider: closedWeb.provider,
          },
          ...snap.closedTabs.filter((c) => c.tabId !== message.tabId),
        ].slice(0, 20);
        setClosedTabs(nextClosed);
      }
      stateRef.current = { ...snap, webTabs: nextWeb, closedTabs: nextClosed };
      setWebTabs(nextWeb);
      return { type: 'agency.webTab.closed', requestId: message.requestId, tab: closedWeb };
    }
    if (message.type === 'agency.editorTab.close') {
      const closedAt = new Date().toISOString();
      const closedSeq = ++seqRef.current;
      const currentOpen = [
        ...snap.sessions.filter((s) => s.tab?.current && !s.tab.closedAt).map((s) => s.tab.id),
        ...snap.editorTabs.filter((t) => !t.closedAt).map((t) => t.id),
        ...snap.webTabs.filter((w) => !w.closedAt).map((w) => w.id),
      ];
      const preCloseLayout = reconcileLayout(snap.savedLayout, ws, currentOpen);
      let closedPaneId = preCloseLayout.focusedPaneId ?? 'pane-1';
      let closedPaneIndex = null;
      for (const p of getPaneNodes(preCloseLayout.tree)) {
        const idx = p.tabIds.indexOf(message.tabId);
        if (idx !== -1) {
          closedPaneId = p.id;
          closedPaneIndex = idx;
          break;
        }
      }
      let closedEditor = null;
      const nextEditors = snap.editorTabs.map((t) => {
        if (t.id === message.tabId) {
          closedEditor = t;
          return { ...t, closedAt, selected: false, closedSeq };
        }
        return t;
      });
      if (closedEditor) {
        const nextClosed = [
          {
            tabId: closedEditor.id, workspaceId: ws, kind: 'editor', title: closedEditor.title,
            order: closedEditor.order, paneId: closedPaneId, paneIndex: closedPaneIndex,
            closedAt, closedSeq, filePath: closedEditor.filePath,
          },
          ...snap.closedTabs.filter((c) => c.tabId !== message.tabId),
        ].slice(0, 20);
        stateRef.current = { ...snap, editorTabs: nextEditors, closedTabs: nextClosed };
        setClosedTabs(nextClosed);
      } else {
        stateRef.current = { ...snap, editorTabs: nextEditors };
      }
      setEditorTabs(nextEditors);
      return { type: 'agency.editorTab.closed', requestId: message.requestId, tab: closedEditor };
    }
    if (message.type === 'agency.tab.action' && message.action === 'close') {
      const closedAt = new Date().toISOString();
      const closedSeq = ++seqRef.current;
      const currentOpen = [
        ...snap.sessions.filter((s) => s.tab?.current && !s.tab.closedAt).map((s) => s.tab.id),
        ...snap.editorTabs.filter((t) => !t.closedAt).map((t) => t.id),
        ...snap.webTabs.filter((w) => !w.closedAt).map((w) => w.id),
      ];
      const preCloseLayout = reconcileLayout(snap.savedLayout, ws, currentOpen);
      let closedPaneId = preCloseLayout.focusedPaneId ?? null;
      let closedPaneIndex = null;
      for (const p of getPaneNodes(preCloseLayout.tree)) {
        const idx = p.tabIds.indexOf(message.tabId);
        if (idx !== -1) {
          closedPaneId = p.id;
          closedPaneIndex = idx;
          break;
        }
      }
      let closedSession = null;
      const nextSessions = snap.sessions.map((s) => {
        if (s.tab?.id === message.tabId) {
          closedSession = s;
          return { ...s, tab: { ...s.tab, closedAt, selected: false, closedSeq } };
        }
        return s;
      });
      let nextLayout = snap.savedLayout;
      if (snap.savedLayout) {
        const remainingOpen = [
          ...nextSessions.filter((s) => s.tab?.current && !s.tab.closedAt).map((s) => s.tab.id),
          ...snap.editorTabs.filter((t) => !t.closedAt).map((t) => t.id),
          ...snap.webTabs.filter((w) => !w.closedAt).map((w) => w.id),
        ];
        nextLayout = reconcileLayout(snap.savedLayout, ws, remainingOpen);
        setSavedLayout(nextLayout);
      }
      let nextClosed = snap.closedTabs;
      if (closedSession) {
        nextClosed = [
          {
            tabId: closedSession.tab.id,
            workspaceId: ws,
            kind: closedSession.kind,
            title: closedSession.tab.name,
            terminalNumber: closedSession.tab.terminalNumber,
            order: closedSession.tab.order,
            paneId: closedPaneId,
            paneIndex: closedPaneIndex,
            closedAt,
            closedSeq,
            sessionId: closedSession.id,
            terminalId: closedSession.terminalId,
            lifecycle: closedSession.lifecycle,
            profileId: closedSession.profileId,
            cwd: workspace.cwd,
          },
          ...snap.closedTabs.filter((c) => c.tabId !== message.tabId),
        ].slice(0, 20);
        setClosedTabs(nextClosed);
      }
      stateRef.current = { ...snap, sessions: nextSessions, closedTabs: nextClosed, savedLayout: nextLayout };
      setSessions(nextSessions);
      return { type: 'agency.sessions.snapshot', requestId: message.requestId, sessions: [] };
    }
    if (message.type === 'agency.tab.action' && message.action === 'terminate') {
      const closedAt = new Date().toISOString();
      const nextSessions = snap.sessions.map((s) => (
        s.tab?.id === message.tabId
          ? { ...s, lifecycle: 'exited', terminalId: null, tab: { ...s.tab, closedAt, selected: false, closedSeq: null } }
          : s
      ));
      const nextClosed = snap.closedTabs.filter((c) => c.tabId !== message.tabId);
      stateRef.current = { ...snap, sessions: nextSessions, closedTabs: nextClosed };
      setSessions(nextSessions);
      setClosedTabs(nextClosed);
      return { type: 'agency.sessions.snapshot', requestId: message.requestId, sessions: [] };
    }
    if (message.type === 'agency.tab.reopen') {
      if (window.failNextReopen) {
        window.failNextReopen = false;
        throw new Error('Injected reopen failure');
      }
      const target = message.tabId ? snap.closedTabs.find((c) => c.tabId === message.tabId) : snap.closedTabs[0];
      if (!target) {
        return { type: 'agency.tab.reopened', requestId: message.requestId, workspaceId: ws, tabId: null };
      }
      window.reopenedIds.push(target.tabId);
      const nextClosed = snap.closedTabs.filter((c) => c.tabId !== target.tabId);
      const nextSessions = snap.sessions.map((s) => {
        if (!s.tab) return s;
        if (s.tab.id === target.tabId) {
          return { ...s, tab: { ...s.tab, closedAt: null, selected: true, closedSeq: null } };
        }
        return { ...s, tab: { ...s.tab, selected: false } };
      });
      const nextEditors = snap.editorTabs.map((t) => (
        t.id === target.tabId ? { ...t, closedAt: null, selected: true, closedSeq: null } : { ...t, selected: false }
      ));
      const nextWeb = snap.webTabs.map((w) => (
        w.id === target.tabId ? { ...w, closedAt: null, selected: true, closedSeq: null } : { ...w, selected: false }
      ));
      const nextOpen = [
        ...nextSessions.filter((s) => s.tab?.current && !s.tab.closedAt).map((s) => s.tab.id),
        ...nextEditors.filter((t) => !t.closedAt).map((t) => t.id),
        ...nextWeb.filter((w) => !w.closedAt).map((w) => w.id),
      ];
      const nextLayout = restoreReopenedTabLayout(reconcileLayout(snap.savedLayout, ws, nextOpen), target.tabId, target.paneId, target.paneIndex);
      stateRef.current = { ...snap, sessions: nextSessions, editorTabs: nextEditors, webTabs: nextWeb, closedTabs: nextClosed, savedLayout: nextLayout };
      setClosedTabs(nextClosed);
      setSessions(nextSessions);
      setEditorTabs(nextEditors);
      setWebTabs(nextWeb);
      setSavedLayout(nextLayout);
      return {
        type: 'agency.tab.reopened',
        requestId: message.requestId,
        workspaceId: ws,
        tabId: target.tabId,
        kind: target.kind,
        paneId: target.paneId,
        paneIndex: target.paneIndex,
        ...(nextLayout ? { layout: nextLayout } : {}),
      };
    }
    return {};
  };

  window.seedEvictedRunningSession = () => {
    const id = '66666666-6666-4666-8666-666666666666';
    setSessions((prev) => [
      ...prev,
      {
        ...makeSession('s-evicted', id, 'Evicted Running', 'term-evicted', 99, false, 'running'),
        tab: { id, order: 99, selected: false, current: true, closedAt: now, name: 'Evicted Running', terminalNumber: 99 },
      },
    ]);
  };
  window.markEditorDirty = () => {
    editorDraftStore.setDraft('${TAB_EDITOR}', {
      mode: 'edit',
      scrollTop: 0,
      edit: {
        filePath: 'dirty.ts',
        text: 'const changed = true;',
        opened: 'const changed = false;',
        baseHash: 'h1',
        saving: false,
        conflict: null,
        pending: null,
        failure: null,
      },
    });
  };

  return React.createElement(WorkspaceView, {
    workspace, profiles: [], sessions, webTabs, editorTabs, closedTabs,
    connection, request,
    online: true, terminalClosePolicy: 'keep', onDone() {},
    savedLayout,
    onSaveLayout: async (_wsId, layout) => { setSavedLayout(layout); },
  });
}

createRoot(document.getElementById('root')).render(React.createElement(Harness));
`;

function browserExecutable() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE) return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
  if (existsSync(chromium.executablePath())) return chromium.executablePath();
  const cache = homedir() + '/.cache/ms-playwright';
  for (const folder of existsSync(cache) ? readdirSync(cache).filter((name) => name.startsWith('chromium_headless_shell-')).sort().reverse() : []) {
    const candidate = cache + '/' + folder + '/chrome-headless-shell-linux64/chrome-headless-shell';
    if (existsSync(candidate)) return candidate;
  }
  for (const bin of ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser']) {
    if (existsSync(bin)) return bin;
  }
  return undefined;
}

test('Chrome-style reversible tab closure: immediate close, Ctrl+W/Ctrl+T/Ctrl+Shift+T, LIFO order, exited state, dirty guard, and explicit terminate', { timeout: 60000 }, async (t) => {
  const executablePath = browserExecutable();
  if (!executablePath) {
    t.skip('Chromium is not installed');
    return;
  }

  const bundle = await build({
    stdin: { contents: fixture, loader: 'tsx', resolveDir: WEB_ROOT },
    bundle: true,
    write: false,
    format: 'esm',
    jsx: 'automatic',
    loader: { '.css': 'empty' },
    logLevel: 'silent',
  });
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/bundle.js') {
      res.setHeader('Content-Type', 'text/javascript');
      res.end(bundle.outputFiles[0].text);
      return;
    }
    res.setHeader('Content-Type', 'text/html');
    res.end(`<!doctype html><html><head><style>
      html,body,#root{height:100%;margin:0}
      .agency-workspace-view{display:flex;flex-direction:column;height:100%}
      .wb-split-workspace-content{flex:1;display:flex;min-height:0}
      .wb-split-container{display:flex;flex:1;min-width:0;min-height:0}
      .wb-split-pane{display:flex;flex-direction:column;flex:1;min-width:0;min-height:0}
      .wb-pane-body{flex:1;display:flex;min-height:0;min-width:0;position:relative}
      .wb-session-holder{display:flex;flex:1;flex-direction:column;min-width:0;min-height:0}
      .wb-session-holder[hidden],.wb-session-pane[hidden],.wb-terminal-park{display:none !important}
      .agency-modal-backdrop{position:fixed;inset:0;z-index:120;display:flex;align-items:center;justify-content:center;background:#090b10bb}
    </style></head><body><div id="root"></div><script type="module" src="/bundle.js"></script></body></html>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ headless: true, executablePath });
  t.after(async () => {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  });

  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await page.goto('http://127.0.0.1:' + server.address().port);
  await page.waitForFunction(() => window.terminals?.length === 1);

  // 1. Empty history Ctrl+Shift+T is a clean no-op
  await page.keyboard.press('Control+Shift+T');
  await page.waitForFunction(() => window.sent.some((m) => m.type === 'agency.tab.reopen'));
  assert.equal(await page.locator('[role="alert"]').count(), 0);

  // 2. X button closes running tab immediately with zero confirmation dialog
  await page.getByRole('button', { name: 'Close Shell A', exact: true }).click();
  await page.getByRole('tab', { name: /Shell A/ }).waitFor({ state: 'detached' });
  assert.equal(await page.locator('.agency-modal-backdrop').count(), 0);

  // 3. Focus terminal inside Shell B and press Ctrl+W -> closes immediately without sending ^W (\x17) to PTY
  await page.getByRole('tab', { name: /Shell B/ }).click();
  await page.waitForFunction(() => window.terminals?.length === 2);
  await page.locator('.xterm-helper-textarea').last().focus();
  await page.keyboard.press('Control+w');
  await page.getByRole('tab', { name: /Shell B/ }).waitFor({ state: 'detached' });
  assert.equal(await page.locator('.agency-modal-backdrop').count(), 0);

  // 4. Close Exited C as well
  await page.getByRole('button', { name: 'Close Exited C', exact: true }).click();
  await page.getByRole('tab', { name: /Exited C/ }).waitFor({ state: 'detached' });

  // 5. Repeat Ctrl+Shift+T -> restores in exact reverse LIFO order: Exited C -> Shell B -> Shell A
  await page.keyboard.press('Control+Shift+T');
  await page.getByRole('tab', { name: /Exited C/ }).waitFor();
  assert.equal(await page.evaluate(() => window.sent.filter((m) => m.type === 'agency.session.create').length), 0, 'restoring exited session must not create a new session');

  await page.keyboard.press('Control+Shift+T');
  await page.getByRole('tab', { name: /Shell B/ }).waitFor();

  await page.keyboard.press('Control+Shift+T');
  await page.getByRole('tab', { name: /Shell A/ }).waitFor();

  // Verify original order restored: Shell A, Shell B, Exited C, dirty.ts
  const restoredNames = await page.locator('.wb-pane-tabs [role="tab"]').allTextContents();
  assert.equal(restoredNames[0].includes('Shell A'), true, 'Expected Shell A first, got: ' + JSON.stringify(restoredNames));
  assert.equal(restoredNames[1].includes('Shell B'), true, 'Expected Shell B second, got: ' + JSON.stringify(restoredNames));
  assert.equal(restoredNames[2].includes('Exited C'), true, 'Expected Exited C third, got: ' + JSON.stringify(restoredNames));

  // 6. Inline rename blocks Ctrl+W / Ctrl+T / Ctrl+Shift+T
  await page.waitForTimeout(50);
  await page.getByRole('tab', { name: /Shell A/ }).focus();
  await page.getByRole('tab', { name: /Shell A/ }).press('F2');
  await page.locator('.wb-tab-name-input').waitFor();
  const countBeforeRenameShortcut = await page.evaluate(() => window.sent.length);
  await page.keyboard.press('Control+t');
  await page.keyboard.press('Control+w');
  await page.waitForTimeout(80);
  const countAfterRenameShortcut = await page.evaluate(() => window.sent.length);
  assert.equal(countAfterRenameShortcut, countBeforeRenameShortcut);
  await page.keyboard.press('Escape');
  await page.locator('.wb-tab-name-input').waitFor({ state: 'detached' });

  // 7. Ctrl+T creates a new terminal tab cleanly
  await page.keyboard.press('Control+t');
  await page.getByRole('tab', { name: /New Shell 11/ }).waitFor();
  assert.equal(
    await page.evaluate(() => window.terminalInputs.some((m) => m.data.includes('\x17') || m.data.includes('\x14'))),
    false,
    'Ctrl+W/Ctrl+T/Ctrl+Shift+T must never leak ^W/^T into terminal input',
  );

  // 8. Dirty editor tab still triggers unsaved confirmation
  await page.evaluate(() => window.markEditorDirty());
  await page.getByRole('tab', { name: /dirty\.ts/ }).click();
  await page.keyboard.press('Control+w');
  await page.waitForSelector('.agency-modal-backdrop');
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  await page.waitForSelector('.agency-modal-backdrop', { state: 'detached' });

  // 9. Explicit terminate from tab context menu on Shell A
  await page.getByRole('tab', { name: /Shell A/ }).click({ button: 'right' });
  await page.locator(`[data-terminate-tab="${TAB_A}"]`).click();
  await page.waitForFunction((tabA) => window.sent.some((m) => m.type === 'agency.tab.action' && m.action === 'terminate' && m.tabId === tabA), TAB_A);

  // 10. Explicit terminate of an evicted detached running session via Recently Closed / Detached menu
  await page.evaluate(() => window.seedEvictedRunningSession());
  await page.locator('[data-closed-tabs-trigger]').click();
  await page.locator('[data-terminate-detached="66666666-6666-4666-8666-666666666666"]').click();
  await page.waitForFunction(() => window.sent.some((m) => m.type === 'agency.tab.action' && m.action === 'terminate' && m.tabId === '66666666-6666-4666-8666-666666666666'));
  await page.keyboard.press('Escape');

  // 11. Open [role="menu"] blocks Ctrl+W / Ctrl+T / Ctrl+Shift+T, and AltGr combos do not trigger shortcuts
  await page.getByRole('button', { name: 'Pane actions' }).click();
  await page.locator('[role="menu"]').waitFor();
  const sentBeforeMenu = await page.evaluate(() => window.sent.length);
  await page.keyboard.press('Control+t');
  await page.keyboard.press('Control+w');
  await page.waitForTimeout(60);
  assert.equal(await page.evaluate(() => window.sent.length), sentBeforeMenu, 'open menu must block tab shortcuts');
  await page.keyboard.press('Escape');
  await page.locator('[role="menu"]').waitFor({ state: 'detached' });

  // Simulate Control+Alt (AltGr) keypress — must not dispatch tab close or new tab
  const sentBeforeAltGr = await page.evaluate(() => window.sent.length);
  await page.keyboard.press('Control+Alt+w');
  await page.keyboard.press('Control+Alt+t');
  await page.waitForTimeout(60);
  assert.equal(await page.evaluate(() => window.sent.length), sentBeforeAltGr, 'AltGr combinations must not trigger tab shortcuts');

  assert.deepEqual(errors, []);
});

test('Rapid consecutive Ctrl+Shift+T / Ctrl+T, focus contexts (terminal, editor, tab bar, empty workspace), and failed reopen history preservation', { timeout: 60000 }, async (t) => {
  const executablePath = browserExecutable();
  if (!executablePath) {
    t.skip('Chromium is not installed');
    return;
  }

  const bundle = await build({
    stdin: { contents: fixture, loader: 'tsx', resolveDir: WEB_ROOT },
    bundle: true,
    write: false,
    format: 'esm',
    jsx: 'automatic',
    loader: { '.css': 'empty' },
    logLevel: 'silent',
  });
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/bundle.js') {
      res.setHeader('Content-Type', 'text/javascript');
      res.end(bundle.outputFiles[0].text);
      return;
    }
    res.setHeader('Content-Type', 'text/html');
    res.end(`<!doctype html><html><head><style>
      html,body,#root{height:100%;margin:0}
      .agency-workspace-view{display:flex;flex-direction:column;height:100%}
      .wb-split-workspace-content{flex:1;display:flex;min-height:0}
      .wb-split-container{display:flex;flex:1;min-width:0;min-height:0}
      .wb-split-pane{display:flex;flex-direction:column;flex:1;min-width:0;min-height:0}
      .wb-pane-body{flex:1;display:flex;min-height:0;min-width:0;position:relative}
      .wb-session-holder{display:flex;flex:1;flex-direction:column;min-width:0;min-height:0}
      .wb-session-holder[hidden],.wb-session-pane[hidden],.wb-terminal-park{display:none !important}
    </style></head><body><div id="root"></div><script type="module" src="/bundle.js"></script></body></html>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ headless: true, executablePath });
  t.after(async () => {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  });

  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await page.goto('http://127.0.0.1:' + server.address().port);
  await page.waitForFunction(() => window.terminals?.length === 1);

  // Enable realistic async WebSocket latency so consecutive presses overlap in-flight RPCs
  await page.evaluate(() => { window.requestDelayMs = 45; });

  // 1. Rapid consecutive Ctrl+T x2 -> must open BOTH New Shell 11 and New Shell 12 (never drop)
  await page.locator('.xterm-helper-textarea').last().focus();
  await page.keyboard.press('Control+t');
  await page.keyboard.press('Control+t');
  await page.getByRole('tab', { name: /New Shell 11/ }).waitFor();
  await page.getByRole('tab', { name: /New Shell 12/ }).waitFor();

  // 2. Ctrl+T from editor tab focus
  await page.getByRole('tab', { name: /dirty\.ts/ }).click();
  await page.getByRole('tab', { name: /dirty\.ts/ }).focus();
  await page.keyboard.press('Control+t');
  await page.getByRole('tab', { name: /New Shell 13/ }).waitFor();

  // 3. Ctrl+T from tab bar button focus
  await page.getByRole('tab', { name: /Shell A/ }).focus();
  await page.keyboard.press('Control+t');
  await page.getByRole('tab', { name: /New Shell 14/ }).waitFor();

  // 4. Close 5 tabs (Shell A, Shell B, Exited C, dirty.ts, New Shell 11) sequentially
  for (const name of ['Close Shell A', 'Close Shell B', 'Close Exited C', 'Close dirty.ts', 'Close New Shell 11']) {
    await page.getByRole('button', { name, exact: true }).click();
  }
  await page.waitForFunction(() => window.getClosedHistoryCount() === 5);

  // 5. Failed reopen preserves history, then retry succeeds
  await page.evaluate(() => { window.failNextReopen = true; });
  await page.keyboard.press('Control+Shift+T');
  await page.locator('[role="alert"]').waitFor();
  assert.equal(await page.evaluate(() => window.getClosedHistoryCount()), 5, 'failed reopen must preserve closed tab history');

  // 6. Fire 5 rapid consecutive Ctrl+Shift+T presses WITHOUT awaiting between presses
  await page.evaluate(() => { window.reopenedIds = []; });
  for (let i = 0; i < 5; i += 1) {
    await page.keyboard.press('Control+Shift+T');
  }
  await page.getByRole('tab', { name: /New Shell 11/ }).waitFor();
  await page.getByRole('tab', { name: /dirty\.ts/ }).waitFor();
  await page.getByRole('tab', { name: /Exited C/ }).waitFor();
  await page.getByRole('tab', { name: /Shell B/ }).waitFor();
  await page.getByRole('tab', { name: /Shell A/ }).waitFor();
  assert.equal(await page.evaluate(() => window.getClosedHistoryCount()), 0, 'all 5 closed tabs must be restored');

  // Assert exact LIFO order of reopen requests (reverse of Close Shell A, B, Exited C, dirty.ts, New Shell 11)
  const reopenedOrder = await page.evaluate(() => window.reopenedIds);
  assert.equal(reopenedOrder.length, 5, 'must issue 5 sequential reopens');
  assert.equal(reopenedOrder[1], TAB_EDITOR);
  assert.equal(reopenedOrder[2], TAB_EXITED);
  assert.equal(reopenedOrder[3], TAB_B);
  assert.equal(reopenedOrder[4], TAB_A);

  // 7. Close ALL remaining open tabs -> empty workspace (<EmptyPaneChooser>) -> Ctrl+T opens New Shell 15
  await page.evaluate(() => { window.requestDelayMs = 0; });
  for (;;) {
    const count = await page.locator('.wb-pane-tabs [data-close]').count();
    if (count === 0) break;
    await page.locator('.wb-pane-tabs [data-close]').first().click();
    await page.waitForTimeout(20);
  }
  await page.locator('.wb-empty-pane-chooser').waitFor();
  await page.locator('.wb-empty-pane-chooser').focus().catch(() => {});
  await page.keyboard.press('Control+t');
  await page.getByRole('tab', { name: /New Shell 15/ }).waitFor();

  // 8. Ctrl+Shift+B (independent New browser tab shortcut) from terminal focus -> opens browser page selection menu (0 tabs created until confirmed, no PTY leak)
  await page.locator('.xterm-helper-textarea').last().focus();
  const termsBefore = await page.evaluate(() => window.sent.filter((m) => m.type === 'agency.session.create').length);
  const websBefore = await page.evaluate(() => window.sent.filter((m) => m.type === 'agency.webTab.create').length);
  await page.keyboard.press('Control+Shift+B');
  await page.locator('.wb-browser-dest-picker').waitFor();
  await page.waitForTimeout(40);
  assert.equal(await page.evaluate(() => window.sent.filter((m) => m.type === 'agency.webTab.create').length), websBefore, 'Ctrl+Shift+B must not create a browser tab before selection');
  assert.equal(await page.evaluate(() => window.sent.filter((m) => m.type === 'agency.session.create').length), termsBefore, 'Ctrl+Shift+B must not create a terminal');
  assert.equal(
    await page.evaluate(() => window.terminalInputs.some((m) => m.data.includes('\x17') || m.data.includes('\x14') || m.data.includes('\x02'))),
    false,
    'Ctrl+Shift+B must not leak control bytes into terminal input',
  );

  // Dismissing picker with Escape creates no tabs
  await page.keyboard.press('Escape');
  await page.locator('.wb-browser-dest-picker').waitFor({ state: 'detached' });
  await page.waitForTimeout(40);
  assert.equal(await page.evaluate(() => window.sent.filter((m) => m.type === 'agency.webTab.create').length), websBefore, 'dismissing picker must not create a browser tab');
  assert.equal(await page.evaluate(() => window.sent.filter((m) => m.type === 'agency.session.create').length), termsBefore);

  // Re-trigger Ctrl+Shift+B and select predefined ChatGPT favorite -> creates ChatGPT tab with identical payload to + -> Web Page
  await page.locator('.xterm-helper-textarea').last().focus();
  await page.keyboard.press('Control+Shift+B');
  await page.locator('.wb-browser-dest-picker').waitFor();
  await page.getByRole('menuitem', { name: 'ChatGPT' }).click();
  await page.locator('.wb-browser-dest-preview .wb-browser-dest-btn-primary').click();
  await page.getByRole('tab', { name: /ChatGPT 16/ }).waitFor();
  const shortcutCreatePayload = await page.evaluate(() => window.sent.filter((m) => m.type === 'agency.webTab.create').at(-1));
  assert.equal(shortcutCreatePayload.url, 'https://chatgpt.com/');
  assert.equal(shortcutCreatePayload.provider, 'chatgpt');
  assert.equal(shortcutCreatePayload.title, 'ChatGPT');

  // Compare with manual "+" -> "Web Page" -> "ChatGPT" -> "Open"
  await page.getByRole('button', { name: 'Add tab', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Web Page', exact: true }).click();
  await page.locator('.wb-browser-dest-picker').waitFor();
  await page.getByRole('menuitem', { name: 'ChatGPT' }).click();
  await page.locator('.wb-browser-dest-preview .wb-browser-dest-btn-primary').click();
  await page.getByRole('tab', { name: /ChatGPT 17/ }).waitFor();
  const manualCreatePayload = await page.evaluate(() => window.sent.filter((m) => m.type === 'agency.webTab.create').at(-1));
  assert.deepEqual(
    { url: shortcutCreatePayload.url, provider: shortcutCreatePayload.provider, title: shortcutCreatePayload.title, targetPaneId: shortcutCreatePayload.targetPaneId },
    { url: manualCreatePayload.url, provider: manualCreatePayload.provider, title: manualCreatePayload.title, targetPaneId: manualCreatePayload.targetPaneId },
    'Ctrl+Shift+B and manual + -> Web Page must produce identical webTab.create payloads for predefined pages',
  );

  // 9. Ctrl+Shift+B from tab bar focus: close button dismisses, then Search Engine creates tab
  const websBeforeTabBar = await page.evaluate(() => window.sent.filter((m) => m.type === 'agency.webTab.create').length);
  await page.getByRole('tab', { name: /New Shell 15/ }).focus();
  await page.keyboard.press('Control+Shift+B');
  await page.locator('.wb-browser-dest-picker').waitFor();
  assert.equal(await page.evaluate(() => window.sent.filter((m) => m.type === 'agency.webTab.create').length), websBeforeTabBar);
  await page.locator('.wb-browser-dest-close').click();
  await page.locator('.wb-browser-dest-picker').waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => window.sent.filter((m) => m.type === 'agency.webTab.create').length), websBeforeTabBar);

  await page.getByRole('tab', { name: /New Shell 15/ }).focus();
  await page.keyboard.press('Control+Shift+B');
  await page.locator('.wb-browser-dest-picker').waitFor();
  await page.locator('.wb-browser-dest-section-engine .wb-browser-dest-go-btn').click();
  await page.getByRole('tab', { name: /DuckDuckGo 18/ }).waitFor();
  assert.equal(await page.evaluate(() => window.sent.filter((m) => m.type === 'agency.session.create').length), termsBefore);

  assert.deepEqual(errors, []);
});

test('Detached running terminals history menu X button renders without overlap, clipping, or accidental reopen across themes and viewport sizes', { timeout: 60000 }, async (t) => {
  const executablePath = browserExecutable();
  if (!executablePath) {
    t.skip('Chromium is not installed');
    return;
  }

  const styledFixture = `
import './src/styles.css';
import './src/app/workbench.css';
${fixture}
`;

  const bundle = await build({
    stdin: { contents: styledFixture, loader: 'tsx', resolveDir: WEB_ROOT },
    bundle: true,
    write: false,
    outdir: WEB_ROOT + '/.test-out',
    format: 'esm',
    jsx: 'automatic',
    loader: { '.woff2': 'dataurl', '.woff': 'dataurl', '.ttf': 'dataurl', '.svg': 'dataurl', '.png': 'dataurl' },
    logLevel: 'silent',
  });
  const jsFile = bundle.outputFiles.find((f) => f.path.endsWith('.js'));
  const cssFile = bundle.outputFiles.find((f) => f.path.endsWith('.css'));
  assert.ok(jsFile && cssFile, 'esbuild must emit JS and CSS bundles');

  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/bundle.js') {
      res.setHeader('Content-Type', 'text/javascript');
      res.end(jsFile.text);
      return;
    }
    if (url.pathname === '/bundle.css') {
      res.setHeader('Content-Type', 'text/css');
      res.end(cssFile.text);
      return;
    }
    res.setHeader('Content-Type', 'text/html');
    res.end('<!doctype html><html data-theme="dark"><head><link rel="stylesheet" href="/bundle.css"></head><body><div id="root"></div><script type="module" src="/bundle.js"></script></body></html>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ headless: true, executablePath });
  t.after(async () => {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  });

  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await page.goto('http://127.0.0.1:' + server.address().port);
  await page.waitForFunction(() => window.terminals?.length === 1);

  // Close Shell A (stays in closedTabs) and seed an evicted detached running terminal
  await page.getByRole('button', { name: 'Close Shell A', exact: true }).click();
  await page.waitForFunction(() => window.getClosedHistoryCount() === 1);
  await page.evaluate(() => window.seedEvictedRunningSession());
  await page.locator('[data-closed-tabs-trigger]').click();
  await page.locator('.wb-closed-tabs-section-label').waitFor();

  const assertGeometry = async (label) => {
    const diag = await page.evaluate(() => {
      const menu = document.querySelector('.wb-pane-menu');
      const menuRect = menu.getBoundingClientRect();
      const rows = [...document.querySelectorAll('.wb-closed-tab-row')].map((row) => {
        const reopen = row.querySelector('.wb-closed-tab-reopen');
        const term = row.querySelector('.wb-closed-tab-terminate');
        const title = row.querySelector('.agency-dropdown-label');
        const badge = row.querySelector('.wb-closed-tab-badge');
        const cs = term ? getComputedStyle(term) : null;
        return {
          rowRect: row.getBoundingClientRect(),
          reopenRect: reopen.getBoundingClientRect(),
          titleRect: title.getBoundingClientRect(),
          badgeRect: badge?.getBoundingClientRect() ?? null,
          termRect: term?.getBoundingClientRect() ?? null,
          termTitle: term?.getAttribute('title') ?? null,
          termAriaLabel: term?.getAttribute('aria-label') ?? null,
          termDisplay: cs?.display ?? null,
          termPadding: cs?.padding ?? null,
        };
      });
      return { menuRect, rows };
    });

    assert.equal(diag.rows.length, 2, `${label}: expected closed row + evicted detached row`);
    for (const r of diag.rows) {
      assert.ok(r.termRect, `${label}: expected terminate button in detached row`);
      assert.ok(r.reopenRect.width > 80, `${label}: reopen button squashed (${r.reopenRect.width})`);
      assert.equal(Math.round(r.termRect.width), 24, `${label}: terminate width must be 24px`);
      assert.equal(Math.round(r.termRect.height), 24, `${label}: terminate height must be 24px`);
      assert.equal(r.termPadding, '0px', `${label}: terminate padding must not inherit menu button padding`);
      assert.ok(r.termDisplay === 'inline-flex' || r.termDisplay === 'flex', `${label}: terminate display must stay flex (${r.termDisplay})`);
      assert.ok(r.reopenRect.right <= r.termRect.left, `${label}: reopen must not overlap terminate`);
      assert.ok(r.termRect.right <= diag.menuRect.right, `${label}: terminate clipped past menu right edge`);
      assert.ok(r.termRect.top >= r.rowRect.top && r.termRect.bottom <= r.rowRect.bottom, `${label}: terminate vertically misaligned`);
      assert.ok(r.termTitle && r.termTitle.startsWith('Terminate '), `${label}: missing tooltip`);
      assert.equal(r.termAriaLabel, r.termTitle, `${label}: aria-label must match tooltip`);
      if (r.badgeRect) {
        assert.ok(r.titleRect.right <= r.badgeRect.left, `${label}: title overlaps badge`);
      }
    }
  };

  await assertGeometry('dark-1280');

  // Verify hover changes background cleanly on terminate button
  const detachedBtn = page.locator('[data-terminate-detached="66666666-6666-4666-8666-666666666666"]');
  const bgBeforeHover = await detachedBtn.evaluate((el) => getComputedStyle(el).backgroundColor);
  await detachedBtn.hover();
  await page.waitForTimeout(150);
  const bgOnHover = await detachedBtn.evaluate((el) => getComputedStyle(el).backgroundColor);
  assert.notEqual(bgOnHover, bgBeforeHover, 'hover state must update terminate button background');

  // Verify light theme and narrow viewport layout
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
  await page.setViewportSize({ width: 360, height: 540 });
  await page.waitForTimeout(80);
  await assertGeometry('light-360');

  // Verify keyboard navigation reaches X terminate button inside the menu and activates without reopening
  await page.evaluate(() => { window.sent = []; });
  const closedTermBtn = page.locator(`[data-terminate-closed="${TAB_A}"]`);
  for (let i = 0; i < 6; i += 1) {
    if (await closedTermBtn.evaluate((el) => document.activeElement === el)) break;
    await page.keyboard.press('ArrowDown');
  }
  assert.equal(await closedTermBtn.evaluate((el) => document.activeElement === el), true, 'ArrowDown must reach X terminate button');
  await page.keyboard.press('Enter');
  await closedTermBtn.waitFor({ state: 'detached' });

  // Verify clicking X terminates without reopening
  await page.evaluate(() => { window.sent = []; });
  await detachedBtn.click();
  await detachedBtn.waitFor({ state: 'detached' });
  const sent = await page.evaluate(() => window.sent.map((m) => `${m.type}:${m.action || ''}`));
  assert.equal(sent.includes('agency.tab.reopen:'), false, 'clicking X must not reopen the terminal');
  assert.equal(sent.includes('agency.tab.action:terminate'), true, 'clicking X must emit explicit terminate');

  assert.deepEqual(errors, []);
});

test('Middle-mouse tab closure: closes active/inactive terminal, browser, and editor tabs across split panes without selecting, autoscrolling, or interfering with content', { timeout: 60000 }, async (t) => {
  const executablePath = browserExecutable();
  if (!executablePath) {
    t.skip('Chromium is not installed');
    return;
  }

  const bundle = await build({
    stdin: { contents: fixture, loader: 'tsx', resolveDir: WEB_ROOT },
    bundle: true,
    write: false,
    format: 'esm',
    jsx: 'automatic',
    loader: { '.css': 'empty' },
    logLevel: 'silent',
  });
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/bundle.js') {
      res.setHeader('Content-Type', 'text/javascript');
      res.end(bundle.outputFiles[0].text);
      return;
    }
    res.setHeader('Content-Type', 'text/html');
    res.end('<!doctype html><html><head><style>html,body,#root{height:100%;margin:0}.agency-workspace-view{display:flex;flex-direction:column;height:100%}.wb-split-workspace-content{flex:1;display:flex;min-height:0}.wb-split-container{display:flex;flex:1;min-width:0;min-height:0}.wb-split-pane{display:flex;flex-direction:column;flex:1;min-width:0;min-height:0}.wb-pane-header{display:flex;align-items:center}.wb-pane-tabs{display:flex;overflow-x:auto}.wb-session-tab,.wb-tab-rename-row{display:flex;align-items:center}.wb-tab-name-input{width:64px;min-width:0}.wb-pane-body{flex:1;display:flex;min-height:0;min-width:0;position:relative}.wb-session-holder{display:flex;flex:1;flex-direction:column;min-width:0;min-height:0}.wb-session-holder[hidden],.wb-session-pane[hidden],.wb-terminal-park{display:none !important}</style></head><body><div id="root"></div><script type="module" src="/bundle.js"></script></body></html>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ headless: true, executablePath });
  t.after(async () => {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  });

  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await page.goto('http://127.0.0.1:' + server.address().port);
  await page.waitForFunction(() => window.terminals?.length === 1);

  // Capture middle-mouse events directly so we can inspect e.defaultPrevented after dispatch even when propagation is stopped
  await page.evaluate(() => {
    window.middleDownEvents = [];
    window.middleAuxEvents = [];
    document.addEventListener('mousedown', (e) => {
      if (e.button === 1) {
        window.middleDownEvents.push({
          event: e,
          inTab: Boolean(e.target instanceof Element && e.target.closest('.wb-session-tab')),
          inInput: Boolean(e.target instanceof Element && e.target.closest('input')),
        });
      }
    }, true);
    document.addEventListener('auxclick', (e) => {
      if (e.button === 1) {
        window.middleAuxEvents.push({
          event: e,
          inTab: Boolean(e.target instanceof Element && e.target.closest('.wb-session-tab')),
        });
      }
    }, true);
  });

  // Create a browser tab (DuckDuckGo 11) via Ctrl+Shift+B -> picker, then re-focus Shell A terminal
  await page.locator('.xterm-helper-textarea').last().focus();
  await page.keyboard.press('Control+Shift+B');
  await page.locator('.wb-browser-dest-picker').waitFor();
  await page.locator('.wb-browser-dest-section-engine .wb-browser-dest-go-btn').click();
  const webTabBtn = page.getByRole('tab', { name: /DuckDuckGo 11/ });
  await webTabBtn.waitFor();
  await page.getByRole('tab', { name: /Shell A/ }).click();
  await page.waitForFunction(() => document.querySelectorAll('.xterm-helper-textarea').length >= 1);
  await page.locator('.xterm-helper-textarea').last().focus();

  // 1. Middle-click INACTIVE terminal Shell B without selecting or focusing it first
  await page.evaluate(() => { window.sent = []; window.middleDownEvents = []; });
  const shellBTab = page.getByRole('tab', { name: /Shell B/ });
  const scrollBefore = await page.locator('.wb-pane-tabs').first().evaluate((el) => el.scrollLeft);
  await shellBTab.click({ button: 'middle' });
  await shellBTab.waitFor({ state: 'detached' });

  assert.equal(await page.getByRole('tab', { name: /Shell A/ }).getAttribute('aria-selected'), 'true', 'Shell A must remain selected');
  assert.equal(
    await page.evaluate(() => Boolean(document.activeElement?.classList.contains('xterm-helper-textarea'))),
    true,
    'Shell A terminal textarea must retain focus when closing inactive Shell B via middle-click',
  );
  const sentOnShellB = await page.evaluate(() => window.sent.map((m) => `${m.type}:${m.action || ''}:${m.tabId || ''}`));
  assert.equal(sentOnShellB.some((s) => s.includes(':select:')), false, 'middle-click must not select inactive tab first');
  assert.deepEqual(
    sentOnShellB.filter((s) => s.startsWith('agency.tab.action:')),
    [`agency.tab.action:close:${TAB_B}`],
    'middle-click must emit exactly one non-destructive close action (never terminate)',
  );
  const downInfo = await page.evaluate(() => window.middleDownEvents.map((x) => ({
    inTab: x.inTab,
    inInput: x.inInput,
    defaultPrevented: x.event.defaultPrevented,
  })));
  const auxInfo = await page.evaluate(() => window.middleAuxEvents.map((x) => ({
    inTab: x.inTab,
    defaultPrevented: x.event.defaultPrevented,
  })));
  assert.equal(downInfo.length, 1, 'mousedown inside tab must run once');
  assert.equal(downInfo[0].inTab, true);
  assert.equal(downInfo[0].defaultPrevented, true, 'middle mousedown on tab must prevent default autoscroll');
  assert.equal(auxInfo.length, 1, 'auxclick inside tab must run once');
  assert.equal(auxInfo[0].defaultPrevented, true, 'middle auxclick on tab must prevent default');
  assert.equal(await page.locator('.wb-pane-tabs').first().evaluate((el) => el.scrollLeft), scrollBefore);

  // 2. Middle-click INACTIVE browser tab DuckDuckGo 11 -> closes once without selecting
  await page.evaluate(() => { window.sent = []; });
  await webTabBtn.click({ button: 'middle' });
  await webTabBtn.waitFor({ state: 'detached' });
  const sentOnWeb = await page.evaluate(() => window.sent.map((m) => `${m.type}:${m.tabId || ''}`));
  assert.equal(sentOnWeb.filter((s) => s.startsWith('agency.webTab.close:')).length, 1, 'middle-click must close browser tab once');
  assert.equal(sentOnWeb.some((s) => s.includes('select')), false, 'middle-click on inactive browser tab must not select it');
  assert.equal(await page.getByRole('tab', { name: /Shell A/ }).getAttribute('aria-selected'), 'true');

  // 3. Middle-click clean editor tab dirty.ts -> closes once immediately without confirmation dialog
  await page.evaluate(() => { window.sent = []; });
  const editorTab = page.getByRole('tab', { name: /dirty\.ts/ });
  await editorTab.click({ button: 'middle' });
  await editorTab.waitFor({ state: 'detached' });
  assert.equal(await page.locator('.agency-modal-backdrop').count(), 0);
  const sentOnCleanEd = await page.evaluate(() => window.sent.map((m) => `${m.type}:${m.tabId || ''}`));
  assert.deepEqual(sentOnCleanEd.filter((s) => s.startsWith('agency.editorTab.')), [`agency.editorTab.close:${TAB_EDITOR}`]);

  // 4. Ctrl+Shift+T restores middle-closed editor, browser, and terminal tabs in LIFO order
  await page.keyboard.press('Control+Shift+T');
  await editorTab.waitFor();
  await page.keyboard.press('Control+Shift+T');
  await webTabBtn.waitFor();
  await page.keyboard.press('Control+Shift+T');
  await shellBTab.waitFor();

  // 5. Dirty editor safeguard preserved on middle-click
  await page.getByRole('tab', { name: /Shell A/ }).click();
  await page.evaluate(() => { window.markEditorDirty(); window.sent = []; });
  await editorTab.click({ button: 'middle' });
  await page.waitForSelector('.agency-modal-backdrop');
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  await page.waitForSelector('.agency-modal-backdrop', { state: 'detached' });
  await editorTab.waitFor({ state: 'visible' });
  assert.equal(await page.evaluate(() => window.sent.some((m) => m.type === 'agency.editorTab.close')), false, 'cancelling dirty guard must keep editor open');

  // 6. Middle-click ACTIVE running terminal Shell A -> closes immediately & stays detached-running in history menu
  await page.evaluate(() => { window.sent = []; });
  await page.getByRole('tab', { name: /Shell A/ }).click({ button: 'middle' });
  await page.getByRole('tab', { name: /Shell A/ }).waitFor({ state: 'detached' });
  assert.equal(
    await page.evaluate(() => window.sent.some((m) => m.type === 'agency.tab.action' && m.action === 'terminate')),
    false,
    'middle-click must never terminate running terminal',
  );
  await page.locator('[data-closed-tabs-trigger]').click();
  await page.locator(`[data-reopen-tab="${TAB_A}"] .wb-closed-tab-badge`).waitFor();
  await page.keyboard.press('Escape');

  // Reopen Shell A, then create a split pane and open two tabs inside the second pane
  await page.keyboard.press('Control+Shift+T');
  await page.getByRole('tab', { name: /Shell A/ }).waitFor();
  await page.getByRole('button', { name: 'Pane actions' }).first().click();
  await page.getByRole('menuitem', { name: /Split vertically/i }).click();
  await page.waitForFunction(() => document.querySelectorAll('.wb-split-pane').length === 2);
  // Create New Shell 12 and 13 inside focused Pane 2, then switch focus back to Pane 1
  await page.keyboard.press('Control+t');
  await page.getByRole('tab', { name: /New Shell 12/ }).waitFor();
  await page.keyboard.press('Control+t');
  await page.getByRole('tab', { name: /New Shell 13/ }).waitFor();
  await page.locator('.wb-split-pane').first().locator('[role="tab"]').first().click();
  await page.waitForFunction(() => document.querySelectorAll('.wb-pane-header')[0]?.classList.contains('is-focused'));

  // 7. Middle-click inactive tab (New Shell 12) and selected tab (New Shell 13) in INACTIVE Pane 2 without stealing focus
  const pane2Tab12 = page.locator('.wb-split-pane').nth(1).getByRole('tab', { name: /New Shell 12/ });
  await pane2Tab12.click({ button: 'middle' });
  await pane2Tab12.waitFor({ state: 'detached' });
  assert.equal(
    await page.evaluate(() => document.querySelectorAll('.wb-pane-header')[0]?.classList.contains('is-focused')),
    true,
    'middle-clicking tab in inactive split pane must not steal pane focus',
  );
  const pane2Tab13 = page.locator('.wb-split-pane').nth(1).getByRole('tab', { name: /New Shell 13/ });
  await pane2Tab13.waitFor();
  await pane2Tab13.click({ button: 'middle' });
  await pane2Tab13.waitFor({ state: 'detached' });
  assert.equal(
    await page.evaluate(() => document.querySelectorAll('.wb-pane-header')[0]?.classList.contains('is-focused')),
    true,
    'middle-clicking selected tab in inactive split pane must still preserve Pane 1 focus',
  );

  // 8. Do NOT interfere with middle-click inside inline rename <input> OR inside terminal body
  await page.waitForTimeout(50);
  const firstTab = page.locator('.wb-split-pane').first().getByRole('tab', { name: /Shell A/ });
  await firstTab.focus();
  await firstTab.press('F2');
  const renameInput = page.locator('.wb-tab-name-input');
  await renameInput.waitFor();
  await page.evaluate(() => { window.middleDownEvents = []; window.middleAuxEvents = []; window.sent = []; });
  await renameInput.click({ button: 'middle' });
  await page.waitForTimeout(50);
  await renameInput.waitFor({ state: 'visible' });
  assert.equal(await page.evaluate(() => window.sent.some((m) => m.action === 'close')), false, 'middle-click in rename input must not close tab');
  assert.equal(await page.evaluate(() => window.middleDownEvents[0]?.event.defaultPrevented), false, 'middle-click in rename input must preserve default paste behavior');
  assert.equal(await page.evaluate(() => window.middleAuxEvents[0]?.event.defaultPrevented), false, 'auxclick in rename input must preserve default behavior');
  await page.keyboard.press('Escape');
  await renameInput.waitFor({ state: 'detached' });

  await page.evaluate(() => { window.middleDownEvents = []; window.middleAuxEvents = []; window.sent = []; });
  await page.locator('.wb-split-pane').first().locator('.wb-pane-body').click({ button: 'middle' });
  await page.waitForTimeout(50);
  assert.equal(await page.evaluate(() => window.sent.some((m) => m.action === 'close')), false, 'middle-click in pane body must not close tab');
  assert.equal(await page.evaluate(() => window.middleDownEvents[0]?.inTab), false, 'middle-click inside pane body must not target tab header');
  assert.equal(await page.evaluate(() => window.middleAuxEvents[0]?.event.defaultPrevented), false, 'auxclick inside pane body must not be prevented by tab header');

  // 9. IME composition suppresses Ctrl+T / Ctrl+W, and terminalTabShortcutPassthrough lets Ctrl+T/W reach PTY while Ctrl+Shift+T still reopens
  await page.locator('.wb-split-pane').first().locator('.wb-session-pane:not([hidden]) .xterm-helper-textarea').focus();
  await page.evaluate(() => {
    window.sent = [];
    window.terminalInputs = [];
    const target = document.activeElement || document.body;
    target.dispatchEvent(new KeyboardEvent('keydown', { key: 't', code: 'KeyT', ctrlKey: true, isComposing: true, bubbles: true, cancelable: true }));
    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'w', code: 'KeyW', ctrlKey: true, isComposing: true, bubbles: true, cancelable: true }));
  });
  await page.waitForTimeout(50);
  assert.equal(await page.evaluate(() => window.sent.some((m) => m.type === 'agency.session.create' || (m.type === 'agency.tab.action' && m.action === 'close'))), false, 'IME composition must suppress global tab shortcuts');

  // Enable terminal tab shortcut passthrough: Ctrl+T / Ctrl+W go to PTY instead of Workbench, while Ctrl+Shift+T still reopens
  await page.evaluate(() => {
    window.setTabShortcutPassthrough(true);
    window.sent = [];
    window.terminalInputs = [];
  });
  await page.locator('.wb-split-pane').first().locator('.wb-session-pane:not([hidden]) .xterm-helper-textarea').focus();
  await page.keyboard.press('Control+t');
  await page.waitForTimeout(50);
  assert.equal(await page.evaluate(() => window.sent.some((m) => m.type === 'agency.session.create')), false, 'Ctrl+T inside terminal must pass through when terminalTabShortcutPassthrough is enabled');
  assert.equal(await page.evaluate(() => window.terminalInputs.some((m) => m.data === '\x14')), true, 'Ctrl+T must reach terminal PTY when passthrough is enabled');

  await page.keyboard.press('Control+Shift+T');
  await page.getByRole('tab', { name: /New Shell 13/ }).waitFor();

  await page.evaluate(() => {
    window.setTabShortcutPassthrough(false);
  });

  assert.deepEqual(errors, []);
});
