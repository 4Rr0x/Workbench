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
import { getPaneNodes, reconcileLayout, restoreReopenedTabLayout } from '@anvilary/workbench-shared';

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
      const nextWeb = [...snap.webTabs.map((w) => ({ ...w, selected: false })), created];
      stateRef.current = { ...snap, sessions: nextSessions, webTabs: nextWeb };
      setSessions(nextSessions);
      setWebTabs(nextWeb);
      return { type: 'agency.webTab.created', requestId: message.requestId, tab: created };
    }
    if (message.type === 'agency.editorTab.close') {
      const closedAt = new Date().toISOString();
      const closedSeq = ++seqRef.current;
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
            order: closedEditor.order, paneId: snap.savedLayout?.focusedPaneId ?? 'pane-1', paneIndex: closedEditor.order,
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
      const nextOpen = [
        ...nextSessions.filter((s) => s.tab?.current && !s.tab.closedAt).map((s) => s.tab.id),
        ...nextEditors.filter((t) => !t.closedAt).map((t) => t.id),
        ...snap.webTabs.filter((w) => !w.closedAt).map((w) => w.id),
      ];
      const nextLayout = restoreReopenedTabLayout(reconcileLayout(snap.savedLayout, ws, nextOpen), target.tabId, target.paneId, target.paneIndex);
      stateRef.current = { ...snap, sessions: nextSessions, editorTabs: nextEditors, closedTabs: nextClosed, savedLayout: nextLayout };
      setClosedTabs(nextClosed);
      setSessions(nextSessions);
      setEditorTabs(nextEditors);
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
    online: true, onDone() {},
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

  // 8. Ctrl+T+W from terminal focus -> opens 1 browser tab, 0 new terminals, no PTY leak
  await page.locator('.xterm-helper-textarea').last().focus();
  const termsBefore = await page.evaluate(() => window.sent.filter((m) => m.type === 'agency.session.create').length);
  await page.keyboard.down('Control');
  await page.keyboard.down('t');
  await page.keyboard.down('w');
  await page.keyboard.up('w');
  await page.keyboard.up('t');
  await page.keyboard.up('Control');
  await page.getByRole('tab', { name: /DuckDuckGo 16/ }).waitFor();
  await page.waitForTimeout(40);
  assert.equal(await page.evaluate(() => window.sent.filter((m) => m.type === 'agency.session.create').length), termsBefore, 'Ctrl+T+W must not create a terminal');
  assert.equal(
    await page.evaluate(() => window.terminalInputs.some((m) => m.data.includes('\x17') || m.data.includes('\x14'))),
    false,
    'Ctrl+T+W must not leak control bytes into terminal input',
  );

  // 9. Ctrl+T+W from tab bar focus (releasing Control BEFORE T and W), then empty workspace Ctrl+T+W
  await page.getByRole('tab', { name: /New Shell 15/ }).focus();
  await page.keyboard.down('Control');
  await page.keyboard.down('t');
  await page.keyboard.down('w');
  await page.keyboard.up('Control');
  await page.keyboard.up('t');
  await page.keyboard.up('w');
  await page.getByRole('tab', { name: /DuckDuckGo 17/ }).waitFor();
  assert.equal(await page.evaluate(() => window.sent.filter((m) => m.type === 'agency.session.create').length), termsBefore);

  // 10. Focus switch mid-chord cancels Ctrl+T cleanly (no unintended terminal or close)
  await page.getByRole('tab', { name: /New Shell 15/ }).click();
  await page.locator('.xterm-helper-textarea').last().focus();
  await page.keyboard.down('Control');
  await page.keyboard.down('t');
  await page.getByRole('tab', { name: /DuckDuckGo 16/ }).focus();
  await page.keyboard.up('t');
  await page.keyboard.up('Control');
  await page.waitForTimeout(40);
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
