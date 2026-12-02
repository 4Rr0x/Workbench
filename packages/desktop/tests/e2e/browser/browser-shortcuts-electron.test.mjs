// Real Electron integration tests for browser refresh shortcuts (F5, Ctrl+R, Ctrl+F5, Ctrl+Shift+R),
// Ctrl+T / Ctrl+Shift+T / Ctrl+W across WebContentsView & renderer focus, and terminal OSC 52 -> OS clipboard.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';
import { _electron as electron } from 'playwright';
import { createDesktopShortcut } from '../../../src/app/shell-shortcuts.mjs';
import { DESKTOP_ROOT, WEB_ROOT } from '../../helpers/paths.mjs';

const require = createRequire(import.meta.url);
const here = DESKTOP_ROOT;
const electronExecutable = process.env.WORKBENCH_ELECTRON_EXECUTABLE
  || (existsSync('/opt/workbench-electron/45.2.0/electron') ? '/opt/workbench-electron/45.2.0/electron' : require('electron'));

const WS_ID = '11111111-1111-4111-8111-111111111111';
const TAB_TERM_1 = '11111111-aaaa-4111-8111-111111111111';
const TAB_WEB_1 = '22222222-bbbb-4222-8222-222222222222';
const TAB_WEB_2 = '33333333-cccc-4333-8333-333333333333';

const rendererFixture = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Terminal } from '@xterm/xterm';
import { WorkspaceView } from './src/features/workspaces/WorkspaceView.tsx';
import { useNativeBrowserTabs } from './src/features/browser/useNativeBrowserTabs.ts';
import { getPaneNodes, reconcileLayout, restoreReopenedTabLayout } from '@anvilary/workbench-shared';

const opened = [];
const origOpen = Terminal.prototype.open;
Terminal.prototype.open = function (element) {
  opened.push(this);
  window.terminals = opened;
  return origOpen.call(this, element);
};

window.sent = [];
window.nextCounter = 10;
window.terminalInputs = [];

const ws = '${WS_ID}';
const now = new Date().toISOString();
const workspace = {
  id: ws,
  projectId: '99999999-9999-4999-8999-999999999999',
  name: 'Electron Shortcuts Workspace',
  status: 'active',
  cwd: '/fixture',
  browserProfileId: 'main',
  createdAt: now,
  updatedAt: now,
};
const project = {
  id: '99999999-9999-4999-8999-999999999999',
  name: 'Project',
  status: 'active',
  createdAt: now,
  updatedAt: now,
};

function makeSession(id, tabId, name, terminalId, order, selected) {
  return {
    id, workspaceId: ws, kind: 'terminal', profileId: null,
    terminalId, lifecycle: 'running', activity: 'idle', exitCode: null,
    nativeSessionId: null, selectedModel: null, selectedEffort: null,
    createdAt: now, updatedAt: now, startedAt: now, stoppedAt: null,
    tab: { id: tabId, order, selected, current: true, closedAt: null, name, terminalNumber: order + 1 },
  };
}

function makeWebTab(id, title, url, order, selected) {
  return {
    id, workspaceId: ws, provider: 'other', title, url, order, selected,
    runtimeState: 'client-managed', createdAt: now, updatedAt: now, closedAt: null,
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
window.emit = (message) => { for (const fn of listeners) fn(message); };

function Harness() {
  const [sessions, setSessions] = useState([
    makeSession('s-1', '${TAB_TERM_1}', 'Shell 1', 'term-1', 0, false),
  ]);
  const [webTabs, setWebTabs] = useState([
    makeWebTab('${TAB_WEB_1}', 'Browser 1', window.__TARGET_ORIGIN + '/page-1', 1, true),
    makeWebTab('${TAB_WEB_2}', 'Browser 2', window.__TARGET_ORIGIN + '/page-2', 2, false),
  ]);
  const [closedTabs, setClosedTabs] = useState([]);
  const [savedLayout, setSavedLayout] = useState(undefined);
  const seqRef = React.useRef(0);
  const ref = React.useRef({ sessions, webTabs, closedTabs, savedLayout });
  ref.current = { sessions, webTabs, closedTabs, savedLayout };

  const request = async (message) => {
    window.sent.push(message);
    await new Promise((r) => setTimeout(r, 25));
    const snap = ref.current;
    if (message.type === 'agency.webTabs.retain') {
      return { type: 'agency.webTabs.retain', requestId: message.requestId };
    }
    if (message.type === 'agency.session.create') {
      const n = ++window.nextCounter;
      const newTabId = '55555555-5555-4555-8555-5555555555' + String(n).padStart(2, '0');
      const created = makeSession('s-' + n, newTabId, 'New Shell ' + n, 'term-' + n, n, true);
      const nextSessions = [
        ...snap.sessions.map((s) => s.tab ? { ...s, tab: { ...s.tab, selected: false } } : s),
        created,
      ];
      const nextWeb = snap.webTabs.map((w) => ({ ...w, selected: false }));
      ref.current = { ...snap, sessions: nextSessions, webTabs: nextWeb };
      setSessions(nextSessions);
      setWebTabs(nextWeb);
      return { type: 'agency.session.created', requestId: message.requestId, session: created };
    }
    if (message.type === 'agency.tab.action' && message.action === 'select') {
      const nextSessions = snap.sessions.map((s) => s.tab ? { ...s, tab: { ...s.tab, selected: s.tab.id === message.tabId } } : s);
      const nextWeb = snap.webTabs.map((w) => ({ ...w, selected: false }));
      ref.current = { ...snap, sessions: nextSessions, webTabs: nextWeb };
      setSessions(nextSessions);
      setWebTabs(nextWeb);
      return { type: 'agency.sessions.snapshot', requestId: message.requestId, sessions: nextSessions };
    }
    if (message.type === 'agency.webTab.select') {
      const nextSessions = snap.sessions.map((s) => s.tab ? { ...s, tab: { ...s.tab, selected: false } } : s);
      const nextWeb = snap.webTabs.map((w) => ({ ...w, selected: w.id === message.tabId }));
      ref.current = { ...snap, sessions: nextSessions, webTabs: nextWeb };
      setSessions(nextSessions);
      setWebTabs(nextWeb);
      return { type: 'agency.webTab.updated', requestId: message.requestId, tab: nextWeb.find((w) => w.id === message.tabId) };
    }
    if (message.type === 'agency.webTab.create') {
      const n = ++window.nextCounter;
      const newTabId = '77777777-7777-4777-8777-7777777777' + String(n).padStart(2, '0');
      const created = makeWebTab(newTabId, (message.title || 'Browser') + ' ' + n, message.url || (window.__TARGET_ORIGIN + '/page-new-' + n), n, true);
      const nextSessions = snap.sessions.map((s) => s.tab ? { ...s, tab: { ...s.tab, selected: false } } : s);
      const nextWeb = [...snap.webTabs.map((w) => ({ ...w, selected: false })), created];
      ref.current = { ...snap, sessions: nextSessions, webTabs: nextWeb };
      setSessions(nextSessions);
      setWebTabs(nextWeb);
      return { type: 'agency.webTab.created', requestId: message.requestId, tab: created };
    }
    if (message.type === 'agency.tab.action' && message.action === 'close') {
      const closedAt = new Date().toISOString();
      const closedSeq = ++seqRef.current;
      let closedSession = null;
      const nextSessions = snap.sessions.map((s) => {
        if (s.tab?.id === message.tabId) {
          closedSession = s;
          return { ...s, tab: { ...s.tab, closedAt, selected: false, closedSeq } };
        }
        return s;
      });
      const nextClosed = closedSession
        ? [{ tabId: closedSession.tab.id, workspaceId: ws, kind: closedSession.kind, title: closedSession.tab.name, order: closedSession.tab.order, paneId: 'pane-1', paneIndex: 0, closedAt, closedSeq }, ...snap.closedTabs]
        : snap.closedTabs;
      const remainingOpen = [
        ...nextSessions.filter((s) => s.tab?.current && !s.tab.closedAt).map((s) => s.tab.id),
        ...snap.webTabs.filter((w) => !w.closedAt).map((w) => w.id),
      ];
      const nextLayout = snap.savedLayout ? reconcileLayout(snap.savedLayout, ws, remainingOpen) : snap.savedLayout;
      ref.current = { ...snap, sessions: nextSessions, closedTabs: nextClosed, savedLayout: nextLayout };
      setSessions(nextSessions);
      setClosedTabs(nextClosed);
      if (nextLayout) setSavedLayout(nextLayout);
      return { type: 'agency.sessions.snapshot', requestId: message.requestId, sessions: nextSessions };
    }
    if (message.type === 'agency.webTab.close') {
      const closedAt = new Date().toISOString();
      const closedSeq = ++seqRef.current;
      let closedWeb = null;
      const nextWeb = snap.webTabs.map((w) => {
        if (w.id === message.tabId) {
          closedWeb = w;
          return { ...w, closedAt, selected: false, closedSeq };
        }
        return w;
      });
      const nextClosed = closedWeb
        ? [{ tabId: closedWeb.id, workspaceId: ws, kind: 'web', title: closedWeb.title, order: closedWeb.order, paneId: 'pane-1', paneIndex: 0, closedAt, closedSeq }, ...snap.closedTabs]
        : snap.closedTabs;
      const remainingOpen = [
        ...snap.sessions.filter((s) => s.tab?.current && !s.tab.closedAt).map((s) => s.tab.id),
        ...nextWeb.filter((w) => !w.closedAt).map((w) => w.id),
      ];
      const nextLayout = snap.savedLayout ? reconcileLayout(snap.savedLayout, ws, remainingOpen) : snap.savedLayout;
      ref.current = { ...snap, webTabs: nextWeb, closedTabs: nextClosed, savedLayout: nextLayout };
      setWebTabs(nextWeb);
      setClosedTabs(nextClosed);
      if (nextLayout) setSavedLayout(nextLayout);
      return { type: 'agency.webTab.closed', requestId: message.requestId, tab: closedWeb };
    }
    if (message.type === 'agency.tab.reopen') {
      const target = snap.closedTabs[0];
      if (!target) return { type: 'agency.tab.reopened', requestId: message.requestId, workspaceId: ws, tabId: null };
      const nextClosed = snap.closedTabs.filter((c) => c.tabId !== target.tabId);
      const nextSessions = snap.sessions.map((s) => (
        !s.tab ? s : s.tab.id === target.tabId ? { ...s, tab: { ...s.tab, closedAt: null, selected: true, closedSeq: null } } : { ...s, tab: { ...s.tab, selected: false } }
      ));
      const nextWeb = snap.webTabs.map((w) => (
        w.id === target.tabId ? { ...w, closedAt: null, selected: true, closedSeq: null } : { ...w, selected: false }
      ));
      const nextOpen = [
        ...nextSessions.filter((s) => s.tab?.current && !s.tab.closedAt).map((s) => s.tab.id),
        ...nextWeb.filter((w) => !w.closedAt).map((w) => w.id),
      ];
      const nextLayout = restoreReopenedTabLayout(reconcileLayout(snap.savedLayout, ws, nextOpen), target.tabId, target.paneId, target.paneIndex);
      ref.current = { sessions: nextSessions, webTabs: nextWeb, closedTabs: nextClosed, savedLayout: nextLayout };
      setClosedTabs(nextClosed);
      setSessions(nextSessions);
      setWebTabs(nextWeb);
      setSavedLayout(nextLayout);
      return { type: 'agency.tab.reopened', requestId: message.requestId, workspaceId: ws, tabId: target.tabId, kind: target.kind, paneId: target.paneId, paneIndex: target.paneIndex, layout: nextLayout };
    }
    return {};
  };

  useNativeBrowserTabs(webTabs, true, request, [project], [workspace], [{ id: 'main', name: 'Main', isDefault: true, createdAt: now }]);

  return React.createElement(WorkspaceView, {
    workspace, profiles: [], sessions, webTabs, editorTabs: [], closedTabs,
    connection, request,
    online: true, onDone() {}, savedLayout,
    onSaveLayout: async (_wsId, layout) => { setSavedLayout(layout); },
  });
}

window.startHarness = () => {
  createRoot(document.getElementById('root')).render(React.createElement(Harness));
};
`;

async function eventually(check, message = 'condition') {
  for (let n = 0; n < 200; n += 1) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.fail('Timed out waiting for ' + message);
}

test('createDesktopShortcut handles Ctrl+T on release, Ctrl+T+W chord, AltGraph, and autoRepeat', () => {
  const sent = [];
  const calls = [];
  const shortcut = createDesktopShortcut({
    win: { isFullScreen: () => false, setFullScreen: () => {} },
    send: (msg) => sent.push(msg),
  });
  const mkEvent = () => ({ preventDefault: () => calls.push('prevent') });

  // Normal Ctrl+T (fires on keyUp), Ctrl+T+W (fires browser tab on W keyDown without terminal), Ctrl+Shift+T, Ctrl+W
  shortcut(mkEvent(), { type: 'keyDown', key: 't', code: 'KeyT', control: true, shift: false, alt: false, meta: false, isAutoRepeat: false, modifiers: ['control'] });
  shortcut(mkEvent(), { type: 'keyUp', key: 't', code: 'KeyT', control: true, shift: false, alt: false, meta: false, isAutoRepeat: false, modifiers: ['control'] });
  shortcut(mkEvent(), { type: 'keyDown', key: 't', code: 'KeyT', control: true, shift: false, alt: false, meta: false, isAutoRepeat: false, modifiers: ['control'] });
  shortcut(mkEvent(), { type: 'keyDown', key: 'w', code: 'KeyW', control: true, shift: false, alt: false, meta: false, isAutoRepeat: false, modifiers: ['control'] });
  shortcut(mkEvent(), { type: 'keyUp', key: 'w', code: 'KeyW', control: true, shift: false, alt: false, meta: false, isAutoRepeat: false, modifiers: ['control'] });
  shortcut(mkEvent(), { type: 'keyUp', key: 't', code: 'KeyT', control: true, shift: false, alt: false, meta: false, isAutoRepeat: false, modifiers: ['control'] });
  shortcut(mkEvent(), { type: 'keyDown', key: 'T', code: 'KeyT', control: true, shift: true, alt: false, meta: false, isAutoRepeat: false, modifiers: ['control', 'shift'] });
  shortcut(mkEvent(), { type: 'keyUp', key: 'T', code: 'KeyT', control: true, shift: true, alt: false, meta: false, isAutoRepeat: false, modifiers: ['control', 'shift'] });
  shortcut(mkEvent(), { type: 'keyDown', key: 'w', code: 'KeyW', control: true, shift: false, alt: false, meta: false, isAutoRepeat: false, modifiers: ['control'] });
  shortcut(mkEvent(), { type: 'keyUp', key: 'w', code: 'KeyW', control: true, shift: false, alt: false, meta: false, isAutoRepeat: false, modifiers: ['control'] });
  assert.deepEqual(sent.map((m) => m.type), ['new-tab-shortcut', 'new-browser-tab-shortcut', 'reopen-tab-shortcut', 'close-shortcut']);

  // AltGr / autoRepeat must not dispatch
  shortcut(mkEvent(), { type: 'keyDown', key: 't', code: 'KeyT', control: true, shift: false, alt: false, meta: false, isAutoRepeat: false, modifiers: ['control', 'altgraph'] });
  shortcut(mkEvent(), { type: 'keyUp', key: 't', code: 'KeyT', control: true, shift: false, alt: false, meta: false, isAutoRepeat: false, modifiers: ['control', 'altgraph'] });
  shortcut(mkEvent(), { type: 'keyDown', key: 't', code: 'KeyT', control: true, shift: false, alt: false, meta: false, isAutoRepeat: true, modifiers: ['control'] });
  assert.equal(sent.length, 4);
});

test('Electron runtime: F5/Ctrl+R/Ctrl+F5/Ctrl+Shift+R reload active WebContentsView only, Ctrl+T & repeated Ctrl+Shift+T work across WebContentsView focus, and OSC 52 copies to OS clipboard', { timeout: 90000 }, async (t) => {
  const targetRequests = [];
  const targetServer = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    targetRequests.push({
      path: url.pathname,
      pragma: req.headers.pragma || '',
      cacheControl: req.headers['cache-control'] || '',
    });
    if (url.pathname === '/cached.js') {
      res.setHeader('Content-Type', 'application/javascript');
      res.setHeader('Cache-Control', 'public, max-age=3600');
      res.end('window.__cachedLoaded = (window.__cachedLoaded || 0) + 1;');
      return;
    }
    res.setHeader('Content-Type', 'text/html');
    res.setHeader('Cache-Control', 'no-cache');
    res.end(`<!doctype html><html><head><script src="/cached.js"></script></head><body data-path="${url.pathname}"><input id="q" value="initial"></body></html>`);
  });
  await new Promise((resolve) => targetServer.listen(0, '127.0.0.1', resolve));
  const targetOrigin = `http://127.0.0.1:${targetServer.address().port}`;

  const bundle = await build({
    stdin: { contents: rendererFixture, loader: 'tsx', resolveDir: WEB_ROOT },
    bundle: true,
    write: false,
    format: 'esm',
    jsx: 'automatic',
    loader: { '.css': 'empty' },
    logLevel: 'silent',
  });

  let shellLoadCount = 0;
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/bundle.js') {
      res.setHeader('Content-Type', 'text/javascript');
      res.end(bundle.outputFiles[0].text);
      return;
    }
    if (url.pathname === '/') {
      if (req.headers['sec-fetch-dest'] === 'document') {
        shellLoadCount += 1;
      }
      res.setHeader('Content-Type', 'text/html');
      res.end(`<!doctype html><html><head><style>
      html,body,#root{height:100%;margin:0}
      .agency-workspace-view{display:flex;flex-direction:column;height:100%}
      .wb-split-workspace-content{flex:1;display:flex;min-height:0}
      .wb-split-container{display:flex;flex:1;min-width:0;min-height:0}
      .wb-split-pane{display:flex;flex-direction:column;flex:1;min-width:0;min-height:0}
      .wb-pane-header{display:flex;height:36px;position:relative;z-index:2;background:#111}
      .wb-pane-body{flex:1;display:flex;min-height:0;min-width:0;position:relative;overflow:hidden}
      .wb-browser-pane,.wb-browser-viewer,.wb-session-holder,.wb-session-pane,.agency-agent-body{display:flex;flex:1;flex-direction:column;min-width:120px;min-height:120px;position:relative}
      .agency-xterm-host,.terminal-surface{position:absolute;inset:0;overflow:hidden}
      .xterm-char-measure-element{position:absolute;top:-9999px;left:-9999px;visibility:hidden;pointer-events:none}
      .wb-session-holder[hidden],.wb-session-pane[hidden],.wb-terminal-park{display:none !important}
    </style><script>window.__TARGET_ORIGIN=${JSON.stringify(targetOrigin)};</script></head><body><div id="root"></div><script type="module" src="/bundle.js"></script></body></html>`);
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  const dataDir = await mkdtemp(path.join(tmpdir(), 'workbench-electron-shortcuts-'));
  let desktop;
  t.after(async () => {
    try { await desktop?.close(); } finally {
      await new Promise((resolve) => server.close(resolve));
      await new Promise((resolve) => targetServer.close(resolve));
      await rm(dataDir, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  desktop = await electron.launch({
    chromiumSandbox: true,
    executablePath: electronExecutable,
    args: [here, '--ozone-platform=x11'],
    env: {
      ...process.env,
      WORKBENCH_DESKTOP_URL: `http://127.0.0.1:${server.address().port}/`,
      WORKBENCH_DESKTOP_DATA_DIR: dataDir,
    },
  });

  const page = await desktop.firstWindow();
  page.setDefaultTimeout(10000);
  await page.waitForFunction(() => typeof window.startHarness === 'function');
  await page.evaluate(() => window.startHarness());
  await page.waitForSelector('.wb-pane-tabs [role="tab"]');

  // Wait for Browser 1 WebContentsView to load initial page-1 and /cached.js
  await eventually(async () => targetRequests.some((r) => r.path === '/page-1'), 'initial Browser 1 navigation');

  const sendKeyToFocusedWebContents = async (keyEvent) => {
    await desktop.evaluate(({ webContents, BrowserWindow }, ev) => {
      const win = BrowserWindow.getAllWindows()[0];
      const view = win.contentView.children.find((v) => v.webContents);
      const focused = webContents.getFocusedWebContents() || view?.webContents;
      focused.sendInputEvent({ ...ev, type: 'keyDown' });
      focused.sendInputEvent({ ...ev, type: 'keyUp' });
    }, keyEvent);
  };

  const countPath = (pathname) => targetRequests.filter((r) => r.path === pathname).length;
  const countPage1 = () => countPath('/page-1');
  const countCachedJs = () => countPath('/cached.js');

  // 1. Focus inside embedded Browser 1 WebContentsView and test F5, Ctrl+R, Ctrl+F5, Ctrl+Shift+R
  await desktop.evaluate(({ BrowserWindow }) => {
    const view = BrowserWindow.getAllWindows()[0].contentView.children.find((v) => v.webContents);
    view.webContents.focus();
  });
  await eventually(async () => desktop.evaluate(({ webContents, BrowserWindow }) => {
    const view = BrowserWindow.getAllWindows()[0].contentView.children.find((v) => v.webContents);
    return view && webContents.getFocusedWebContents()?.id === view.webContents.id;
  }), 'Browser 1 WebContentsView focus');

  const beforeReloads = await countPage1();
  const waitLoaded = () => eventually(async () => desktop.evaluate(({ BrowserWindow }) => {
    const view = BrowserWindow.getAllWindows()[0].contentView.children.find((v) => v.webContents);
    return view && !view.webContents.isLoading();
  }), 'WebContentsView idle after load');
  await waitLoaded();
  const cachedHitsInitial = await countCachedJs();
  assert.equal(cachedHitsInitial, 1, 'initial load must cache /cached.js once');

  await sendKeyToFocusedWebContents({ keyCode: 'F5', modifiers: [] });
  await eventually(async () => (await countPage1()) === beforeReloads + 1, 'F5 reload in WebContentsView');
  await waitLoaded();

  await sendKeyToFocusedWebContents({ keyCode: 'R', modifiers: ['control'] });
  await eventually(async () => (await countPage1()) === beforeReloads + 2, 'Ctrl+R reload in WebContentsView');
  await waitLoaded();
  assert.equal(await countCachedJs(), 1, 'normal F5 / Ctrl+R must reuse cached /cached.js');

  await sendKeyToFocusedWebContents({ keyCode: 'F5', modifiers: ['control'] });
  await eventually(async () => (await countPage1()) === beforeReloads + 3, 'Ctrl+F5 cache-bypass reload');
  await waitLoaded();
  assert.equal(await countCachedJs(), 2, 'Ctrl+F5 must bypass HTTP cache for /cached.js');

  await sendKeyToFocusedWebContents({ keyCode: 'R', modifiers: ['control', 'shift'] });
  await eventually(async () => (await countPage1()) === beforeReloads + 4, 'Ctrl+Shift+R cache-bypass reload');
  await waitLoaded();
  assert.equal(await countCachedJs(), 3, 'Ctrl+Shift+R must bypass HTTP cache for /cached.js');
  assert.equal(shellLoadCount, 1, 'Workbench shell must never reload on browser refresh shortcuts');

  // 2. Focus on tab bar button (renderer) while Browser 1 is active -> F5 still reloads Browser 1 only
  await page.getByRole('tab', { name: /Browser 1/ }).focus();
  await page.keyboard.press('F5');
  await eventually(async () => (await countPage1()) === beforeReloads + 5, 'F5 from renderer tab bar');
  assert.equal(shellLoadCount, 1);

  // 3. Focus back inside embedded Browser 1 WebContentsView -> Ctrl+T opens New Shell 11!
  await desktop.evaluate(({ BrowserWindow }) => {
    const view = BrowserWindow.getAllWindows()[0].contentView.children.find((v) => v.webContents);
    view.webContents.focus();
  });
  await sendKeyToFocusedWebContents({ keyCode: 'T', modifiers: ['control'] });
  await page.getByRole('tab', { name: /New Shell 11/ }).waitFor();

  // 4. Close New Shell 11, Browser 1, and Browser 2, then press Ctrl+Shift+T three times (even as browser restoration moves focus into WebContentsView!)
  await page.getByRole('button', { name: 'Close New Shell 11', exact: true }).click();
  await page.getByRole('tab', { name: /New Shell 11/ }).waitFor({ state: 'detached' });
  await page.getByRole('button', { name: 'Close Browser 1', exact: true }).click();
  await page.getByRole('tab', { name: /Browser 1/ }).waitFor({ state: 'detached' });
  await page.getByRole('button', { name: 'Close Browser 2', exact: true }).click();
  await page.getByRole('tab', { name: /Browser 2/ }).waitFor({ state: 'detached' });

  // Fire Ctrl+Shift+T from active WebContentsView or main window across all 3 closed tabs
  await page.keyboard.press('Control+Shift+T');
  await page.getByRole('tab', { name: /Browser 2/ }).waitFor();

  // Wait briefly for WebContentsView focus transfer, then send second Ctrl+Shift+T via focused WebContents!
  await eventually(async () => desktop.evaluate(({ BrowserWindow }) => {
    return BrowserWindow.getAllWindows()[0].contentView.children.some((v) => v.webContents);
  }), 'Browser 2 view attached after reopen');
  await sendKeyToFocusedWebContents({ keyCode: 'T', modifiers: ['control', 'shift'] });
  await page.getByRole('tab', { name: /Browser 1/ }).waitFor();

  await sendKeyToFocusedWebContents({ keyCode: 'T', modifiers: ['control', 'shift'] });
  await page.getByRole('tab', { name: /New Shell 11/ }).waitFor();

  // 5. Switch to Shell 1 terminal: Ctrl+R and F5 pass through (never reload browser or shell), OSC 52 writes to REAL OS clipboard!
  await page.getByRole('tab', { name: /^Shell 1/ }).click();
  await page.locator('.wb-session-pane:not([hidden]) .xterm-helper-textarea').focus();
  const pageCountBeforeTermCtrlR = await countPage1();
  await page.keyboard.press('Control+r');
  await page.keyboard.press('F5');
  await page.waitForTimeout(80);
  assert.equal(await countPage1(), pageCountBeforeTermCtrlR, 'Ctrl+R / F5 in terminal must not reload browser');
  assert.equal(shellLoadCount, 1);
  assert.equal(
    await page.evaluate(() => window.terminalInputs.some((m) => m.data.includes('\x12'))),
    true,
    'Ctrl+R must pass through to terminal PTY',
  );

  const agyClipboardText = 'AGY /copy Electron OS clipboard · 🚀 UTF-8';
  const b64 = Buffer.from(agyClipboardText, 'utf8').toString('base64');
  await page.evaluate((encoded) => {
    window.emit({ type: 'terminal.output', terminalId: 'term-1', data: '\x1b]52;c;' + encoded + '\x07', offset: 0 });
  }, b64);
  await eventually(async () => {
    const txt = await desktop.evaluate(({ clipboard }) => clipboard.readText());
    return txt === agyClipboardText;
  }, 'OSC 52 real Electron OS clipboard write');
  try {
    const xclipOut = execFileSync('xclip', ['-o', '-selection', 'clipboard'], { encoding: 'utf8', timeout: 3000 });
    assert.equal(xclipOut, agyClipboardText, 'OS clipboard via xclip must match OSC 52 text');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }

  // 6. Terminal focus: hold Ctrl+T and press W -> opens exactly 1 browser tab, 0 terminals, no PTY leak
  await page.getByRole('tab', { name: /New Shell 11/ }).click();
  await page.locator('.wb-session-pane:not([hidden]) .xterm-helper-textarea').focus();
  const termsBeforeChord = await page.evaluate(() => window.sent.filter((m) => m.type === 'agency.session.create').length);
  const websBeforeChord = await page.evaluate(() => window.sent.filter((m) => m.type === 'agency.webTab.create').length);
  await page.keyboard.down('Control');
  await page.keyboard.down('t');
  await page.waitForTimeout(40);
  await page.keyboard.down('w');
  await page.keyboard.up('w');
  await page.keyboard.up('t');
  await page.keyboard.up('Control');
  await eventually(async () => page.evaluate((n) => window.sent.filter((m) => m.type === 'agency.webTab.create').length === n + 1, websBeforeChord), 'Ctrl+T+W from terminal opens browser tab');
  await page.waitForTimeout(80);
  assert.equal(await page.evaluate(() => window.sent.filter((m) => m.type === 'agency.session.create').length), termsBeforeChord, 'Ctrl+T+W must not create a terminal');
  assert.equal(
    await page.evaluate(() => window.terminalInputs.some((m) => m.data.includes('\x17') || m.data.includes('\x14'))),
    false,
    'Ctrl+T / Ctrl+T+W / Ctrl+W must not leak control characters into terminal PTY',
  );

  // 7. Embedded WebContentsView focus: hold Ctrl+T (with autoRepeat), press W (with autoRepeat), release Control before W & T
  await eventually(async () => desktop.evaluate(({ BrowserWindow }) => {
    return BrowserWindow.getAllWindows()[0].contentView.children.some((v) => v.webContents);
  }), 'new browser WebContentsView attached');
  await desktop.evaluate(({ BrowserWindow }) => {
    const views = BrowserWindow.getAllWindows()[0].contentView.children.filter((v) => v.webContents);
    views.at(-1)?.webContents.focus();
  });
  await page.waitForTimeout(50);
  const websBeforeViewChord = await page.evaluate(() => window.sent.filter((m) => m.type === 'agency.webTab.create').length);
  const termsBeforeViewChord = await page.evaluate(() => window.sent.filter((m) => m.type === 'agency.session.create').length);
  await desktop.evaluate(({ webContents, BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    const views = win.contentView.children.filter((v) => v.webContents);
    const wc = webContents.getFocusedWebContents() || views.at(-1).webContents;
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'Control' });
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'T', modifiers: ['control'] });
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'T', modifiers: ['control', 'isAutoRepeat'] });
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'W', modifiers: ['control'] });
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'W', modifiers: ['control', 'isAutoRepeat'] });
    // Release Control BEFORE T and W
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'Control' });
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'T' });
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'W' });
  });
  await eventually(async () => page.evaluate((n) => window.sent.filter((m) => m.type === 'agency.webTab.create').length === n + 1, websBeforeViewChord), 'Ctrl+T+W from WebContentsView opens browser tab');
  await page.waitForTimeout(80);
  assert.equal(await page.evaluate(() => window.sent.filter((m) => m.type === 'agency.session.create').length), termsBeforeViewChord, 'Ctrl+T+W from WebContentsView must not create a terminal');

  // 8. Focus change during held Ctrl+T cancels chord without unintended terminal or close
  await page.getByRole('tab', { name: /^Shell 1/ }).click();
  await page.locator('.xterm-helper-textarea').last().focus();
  const termsBeforeFocusSwitch = await page.evaluate(() => window.sent.filter((m) => m.type === 'agency.session.create').length);
  const closesBeforeFocusSwitch = await page.evaluate(() => window.sent.filter((m) => m.type === 'agency.tab.action' && m.action === 'close').length);
  await page.keyboard.down('Control');
  await page.keyboard.down('t');
  await page.getByRole('tab', { name: /Browser 1/ }).focus();
  await page.keyboard.up('t');
  await page.keyboard.up('Control');
  await page.waitForTimeout(80);
  assert.equal(await page.evaluate(() => window.sent.filter((m) => m.type === 'agency.session.create').length), termsBeforeFocusSwitch, 'focus switch during chord must not open terminal');
  assert.equal(await page.evaluate(() => window.sent.filter((m) => m.type === 'agency.tab.action' && m.action === 'close').length), closesBeforeFocusSwitch, 'focus switch during chord must not close tab');

  // 9. Close all tabs -> empty workspace -> Ctrl+T+W opens browser tab, Ctrl+T opens terminal
  for (;;) {
    const cnt = await page.locator('.wb-pane-tabs [data-close]').count();
    if (cnt === 0) break;
    await page.locator('.wb-pane-tabs [data-close]').first().click();
    await page.waitForTimeout(20);
  }
  await page.locator('.wb-empty-pane-chooser').waitFor();
  const websEmptyBefore = await page.evaluate(() => window.sent.filter((m) => m.type === 'agency.webTab.create').length);
  await page.keyboard.down('Control');
  await page.keyboard.down('t');
  await page.keyboard.down('w');
  await page.keyboard.up('w');
  await page.keyboard.up('t');
  await page.keyboard.up('Control');
  await eventually(async () => page.evaluate((n) => window.sent.filter((m) => m.type === 'agency.webTab.create').length === n + 1, websEmptyBefore), 'Ctrl+T+W in empty workspace opens browser tab');
  await sendKeyToFocusedWebContents({ keyCode: 'T', modifiers: ['control'] });
  await page.getByRole('tab', { name: /New Shell/ }).waitFor();
});
