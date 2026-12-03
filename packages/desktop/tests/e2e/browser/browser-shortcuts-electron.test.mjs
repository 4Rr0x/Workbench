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

function makeWebTab(id, title, url, order, selected, provider = 'other') {
  return {
    id, workspaceId: ws, provider, title, url, order, selected,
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
      const created = makeWebTab(newTabId, (message.title || 'Browser') + ' ' + n, message.url || (window.__TARGET_ORIGIN + '/page-new-' + n), n, true, message.provider || 'other');
      const nextSessions = snap.sessions.map((s) => s.tab ? { ...s, tab: { ...s.tab, selected: false } } : s);
      const nextWeb = [...snap.webTabs.map((w) => ({ ...w, selected: false })), created];
      window.createdWebTabs = [...(window.createdWebTabs || []), created];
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

test('createDesktopShortcut handles single-combo defaults, custom overrides, AltGraph, and autoRepeat', () => {
  const sent = [];
  const calls = [];
  const shortcut = createDesktopShortcut({
    win: { isFullScreen: () => false, setFullScreen: () => {} },
    send: (msg) => sent.push(msg),
  });
  const mkEvent = () => ({ preventDefault: () => calls.push('prevent') });

  // Single-combination defaults from WebContentsView
  shortcut(mkEvent(), { type: 'keyDown', key: 't', code: 'KeyT', control: true, shift: false, alt: false, meta: false, isAutoRepeat: false, modifiers: ['control'] });
  shortcut(mkEvent(), { type: 'keyDown', key: 'B', code: 'KeyB', control: true, shift: true, alt: false, meta: false, isAutoRepeat: false, modifiers: ['control', 'shift'] });
  shortcut(mkEvent(), { type: 'keyDown', key: 'T', code: 'KeyT', control: true, shift: true, alt: false, meta: false, isAutoRepeat: false, modifiers: ['control', 'shift'] });
  shortcut(mkEvent(), { type: 'keyDown', key: 'w', code: 'KeyW', control: true, shift: false, alt: false, meta: false, isAutoRepeat: false, modifiers: ['control'] });
  assert.deepEqual(sent, [
    { type: 'shortcut-action', actionId: 'tabs.newTerminal' },
    { type: 'shortcut-action', actionId: 'tabs.newBrowser' },
    { type: 'shortcut-action', actionId: 'tabs.reopenClosed' },
    { type: 'shortcut-action', actionId: 'tabs.close' },
  ]);

  // Custom override replaces default for tabs.newBrowser
  sent.length = 0;
  shortcut.setOverrides({ 'tabs.newBrowser': { key: 'B', code: 'KeyB', alt: true, primary: false, shift: false } });
  shortcut(mkEvent(), { type: 'keyDown', key: 'B', code: 'KeyB', control: true, shift: true, alt: false, meta: false, isAutoRepeat: false, modifiers: ['control', 'shift'] });
  assert.equal(sent.length, 0);
  shortcut(mkEvent(), { type: 'keyDown', key: 'b', code: 'KeyB', control: false, shift: false, alt: true, meta: false, isAutoRepeat: false, modifiers: ['alt'] });
  assert.deepEqual(sent, [{ type: 'shortcut-action', actionId: 'tabs.newBrowser' }]);
  shortcut.setOverrides({});

  // AltGr / autoRepeat must not dispatch
  sent.length = 0;
  shortcut(mkEvent(), { type: 'keyDown', key: 't', code: 'KeyT', control: true, shift: false, alt: false, meta: false, isAutoRepeat: false, modifiers: ['control', 'altgraph'] });
  shortcut(mkEvent(), { type: 'keyDown', key: 't', code: 'KeyT', control: true, shift: false, alt: false, meta: false, isAutoRepeat: true, modifiers: ['control'] });
  assert.equal(sent.length, 0);
});

test('Electron runtime: F5/Ctrl+R/Ctrl+F5/Ctrl+Shift+R reload active WebContentsView only, Ctrl+T & repeated Ctrl+Shift+T work across WebContentsView focus, and OSC 52 copies to OS clipboard', { timeout: 90000 }, async (t) => {
  const targetRequests = [];
  const targetServer = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    targetRequests.push({
      path: url.pathname,
      pragma: req.headers.pragma || '',
      cacheControl: req.headers['cache-control'] || '',
      cookie: req.headers.cookie || '',
    });
    if (url.pathname === '/cached.js') {
      res.setHeader('Content-Type', 'application/javascript');
      res.setHeader('Cache-Control', 'public, max-age=3600');
      res.end('window.__cachedLoaded = (window.__cachedLoaded || 0) + 1;');
      return;
    }
    if (url.pathname === '/auth-login') {
      res.setHeader('Content-Type', 'text/html');
      res.setHeader('Set-Cookie', 'wb_session=persisted_ok; Path=/; HttpOnly');
      res.end('<!doctype html><html><body>logged-in</body></html>');
      return;
    }
    if (url.pathname === '/auth-check') {
      res.setHeader('Content-Type', 'text/html');
      res.end(`<!doctype html><html><body>cookie=${req.headers.cookie || ''}</body></html>`);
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
      .wb-pane-browser-picker-overlay{position:absolute;inset:0;z-index:50;display:flex;align-items:center;justify-content:center}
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

  const waitForNativeBrowserView = async ({
    urlIncludes,
    excludeIds = [],
    requireLoaded = false,
    requireFocused = true,
    timeoutMs = 8000,
  } = {}) => {
    const deadline = Date.now() + timeoutMs;
    let lastDiagnostic = 'not yet evaluated';
    do {
      const result = await desktop.evaluate(({ webContents, BrowserWindow }, opts) => {
        const win = BrowserWindow.getAllWindows()[0];
        if (!win || win.isDestroyed()) {
          return { ready: false, diagnostic: 'BrowserWindow does not exist or is destroyed' };
        }
        const attached = win.contentView.children.filter(
          (v) => v?.webContents && !v.webContents.isDestroyed() && !opts.excludeIds.includes(v.webContents.id),
        );
        if (attached.length === 0) {
          return { ready: false, diagnostic: 'no non-destroyed matching WebContentsView attached to BrowserWindow.contentView.children' };
        }
        const urls = attached.map((v) => `${v.webContents.id}:${v.webContents.getURL()}`);
        const view = opts.urlIncludes
          ? attached.find((v) => v.webContents.getURL().includes(opts.urlIncludes))
          : attached.at(-1);
        if (!view) {
          return {
            ready: false,
            diagnostic: `no attached WebContentsView matching url substring "${opts.urlIncludes}" (attached: ${urls.join(', ')})`,
          };
        }
        if (opts.requireLoaded && view.webContents.isLoading()) {
          return {
            ready: false,
            diagnostic: `target WebContentsView id=${view.webContents.id} (${view.webContents.getURL()}) is still loading`,
          };
        }
        if (opts.requireFocused) {
          const focused = webContents.getFocusedWebContents();
          if (!focused || focused.isDestroyed()) {
            return {
              ready: false,
              diagnostic: `no focused WebContents while waiting for view id=${view.webContents.id} (${view.webContents.getURL()})`,
            };
          }
          if (focused.id !== view.webContents.id) {
            return {
              ready: false,
              diagnostic: `keyboard focus held by WebContents id=${focused.id} (${focused.getURL()}), expected view id=${view.webContents.id} (${view.webContents.getURL()})`,
            };
          }
        }
        return { ready: true, webContentsId: view.webContents.id };
      }, { urlIncludes, excludeIds, requireLoaded, requireFocused });
      if (result.ready) return result.webContentsId;
      lastDiagnostic = result.diagnostic;
      if (Date.now() >= deadline) break;
      await new Promise((r) => setTimeout(r, 40));
    } while (true);
    assert.fail(`Timed out waiting for native WebContentsView readiness: ${lastDiagnostic}`);
  };

  const getAttachedBrowserViewIds = () => desktop.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    if (!win || win.isDestroyed()) return [];
    return win.contentView.children
      .filter((v) => v?.webContents && !v.webContents.isDestroyed())
      .map((v) => v.webContents.id);
  });

  const sendKeyToFocusedWebContents = async (keyEvent, options = {}) => {
    const { urlIncludes, requireLoaded = false, timeoutMs = 8000 } = options;
    const expectedId = await waitForNativeBrowserView({ urlIncludes, requireLoaded, requireFocused: true, timeoutMs });
    await desktop.evaluate(({ webContents, BrowserWindow }, { ev, id }) => {
      const win = BrowserWindow.getAllWindows()[0];
      if (!win || win.isDestroyed()) {
        throw new Error('Expected active BrowserWindow before sending keyboard input');
      }
      const attached = win.contentView.children.filter((v) => v?.webContents && !v.webContents.isDestroyed());
      const view = attached.find((v) => v.webContents.id === id);
      if (!view) {
        throw new Error(`Target native WebContentsView id=${id} is no longer attached`);
      }
      const focused = webContents.getFocusedWebContents();
      if (!focused || focused.isDestroyed() || focused.id !== view.webContents.id) {
        throw new Error(`Expected focused native WebContentsView id=${view.webContents.id}, got id=${focused?.id ?? 'none'}`);
      }
      focused.sendInputEvent({ ...ev, type: 'keyDown' });
      focused.sendInputEvent({ ...ev, type: 'keyUp' });
    }, { ev: keyEvent, id: expectedId });
  };

  const countPath = (pathname) => targetRequests.filter((r) => r.path === pathname).length;
  const countPage1 = () => countPath('/page-1');
  const countCachedJs = () => countPath('/cached.js');

  // 1. Focus inside embedded Browser 1 WebContentsView and test F5, Ctrl+R, Ctrl+F5, Ctrl+Shift+R
  await waitForNativeBrowserView({ urlIncludes: '/page-1', requireFocused: false });
  await desktop.evaluate(({ BrowserWindow }) => {
    const view = BrowserWindow.getAllWindows()[0].contentView.children.find((v) => v?.webContents && !v.webContents.isDestroyed() && v.webContents.getURL().includes('/page-1'));
    view.webContents.focus();
  });
  await waitForNativeBrowserView({ urlIncludes: '/page-1', requireLoaded: true, requireFocused: true });

  const beforeReloads = await countPage1();
  const waitLoaded = () => waitForNativeBrowserView({ urlIncludes: '/page-1', requireLoaded: true, requireFocused: false });
  await waitLoaded();
  const cachedHitsInitial = await countCachedJs();
  assert.equal(cachedHitsInitial, 1, 'initial load must cache /cached.js once');

  await sendKeyToFocusedWebContents({ keyCode: 'F5', modifiers: [] }, { urlIncludes: '/page-1', requireLoaded: true });
  await eventually(async () => (await countPage1()) === beforeReloads + 1, 'F5 reload in WebContentsView');
  await waitLoaded();

  await sendKeyToFocusedWebContents({ keyCode: 'R', modifiers: ['control'] }, { urlIncludes: '/page-1', requireLoaded: true });
  await eventually(async () => (await countPage1()) === beforeReloads + 2, 'Ctrl+R reload in WebContentsView');
  await waitLoaded();
  assert.equal(await countCachedJs(), 1, 'normal F5 / Ctrl+R must reuse cached /cached.js');

  await sendKeyToFocusedWebContents({ keyCode: 'F5', modifiers: ['control'] }, { urlIncludes: '/page-1', requireLoaded: true });
  await eventually(async () => (await countPage1()) === beforeReloads + 3, 'Ctrl+F5 cache-bypass reload');
  await waitLoaded();
  assert.equal(await countCachedJs(), 2, 'Ctrl+F5 must bypass HTTP cache for /cached.js');

  await sendKeyToFocusedWebContents({ keyCode: 'R', modifiers: ['control', 'shift'] }, { urlIncludes: '/page-1', requireLoaded: true });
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
  await waitForNativeBrowserView({ urlIncludes: '/page-1', requireFocused: false });
  await desktop.evaluate(({ BrowserWindow }) => {
    const view = BrowserWindow.getAllWindows()[0].contentView.children.find((v) => v?.webContents && !v.webContents.isDestroyed() && v.webContents.getURL().includes('/page-1'));
    view.webContents.focus();
  });
  await sendKeyToFocusedWebContents({ keyCode: 'T', modifiers: ['control'] }, { urlIncludes: '/page-1' });
  await page.getByRole('tab', { name: /New Shell 11/ }).waitFor();

  // 4. Close New Shell 11 (confirms Keep running via safe close dialog), Browser 1, and Browser 2, then press Ctrl+Shift+T three times (even as browser restoration moves focus into WebContentsView!)
  await page.getByRole('button', { name: 'Close New Shell 11', exact: true }).click();
  await page.locator('[data-close-keep-running]').click();
  await page.getByRole('tab', { name: /New Shell 11/ }).waitFor({ state: 'detached' });
  await page.getByRole('button', { name: 'Close Browser 1', exact: true }).click();
  await page.getByRole('tab', { name: /Browser 1/ }).waitFor({ state: 'detached' });
  await page.getByRole('button', { name: 'Close Browser 2', exact: true }).click();
  await page.getByRole('tab', { name: /Browser 2/ }).waitFor({ state: 'detached' });

  // Fire Ctrl+Shift+T across all 3 closed tabs, waiting for each reopened native WebContentsView to attach and take focus
  await page.keyboard.press('Control+Shift+T');
  await page.getByRole('tab', { name: /Browser 2/ }).waitFor();

  await sendKeyToFocusedWebContents({ keyCode: 'T', modifiers: ['control', 'shift'] }, { urlIncludes: '/page-2' });
  await page.getByRole('tab', { name: /Browser 1/ }).waitFor();

  await sendKeyToFocusedWebContents({ keyCode: 'T', modifiers: ['control', 'shift'] }, { urlIncludes: '/page-1' });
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

  // 6. Terminal focus: Ctrl+Shift+B opens browser page selection menu (0 tabs created, no PTY leak), Escape dismisses cleanly
  await page.getByRole('tab', { name: /New Shell 11/ }).click();
  await page.locator('.wb-session-pane:not([hidden]) .xterm-helper-textarea').focus();
  const termsBeforeNewBrowser = await page.evaluate(() => window.sent.filter((m) => m.type === 'agency.session.create').length);
  const websBeforeNewBrowser = await page.evaluate(() => window.sent.filter((m) => m.type === 'agency.webTab.create').length);
  await page.keyboard.press('Control+Shift+B');
  await page.locator('.wb-browser-dest-picker').waitFor();
  await page.waitForTimeout(80);
  assert.equal(await page.evaluate(() => window.sent.filter((m) => m.type === 'agency.webTab.create').length), websBeforeNewBrowser, 'Ctrl+Shift+B must not create a browser tab before page selection');
  assert.equal(await page.evaluate(() => window.sent.filter((m) => m.type === 'agency.session.create').length), termsBeforeNewBrowser, 'Ctrl+Shift+B must not create a terminal');
  assert.equal(
    await page.evaluate(() => window.terminalInputs.some((m) => m.data.includes('\x17') || m.data.includes('\x14') || m.data.includes('\x02'))),
    false,
    'Ctrl+T / Ctrl+Shift+B / Ctrl+W must not leak control characters into terminal PTY',
  );
  await page.keyboard.press('Escape');
  await page.locator('.wb-browser-dest-picker').waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => window.sent.filter((m) => m.type === 'agency.webTab.create').length), websBeforeNewBrowser, 'Escape on picker must not create a tab');

  // 7. Embedded WebContentsView focus: Ctrl+Shift+B opens picker, detaches covered view & restores OS focus so Escape dismisses cleanly; confirming creates tab; custom shortcut override synced via set-shortcuts rebinds WebContentsView dispatch!
  await page.getByRole('tab', { name: /Browser 1/ }).click();
  await waitForNativeBrowserView({ urlIncludes: '/page-1', requireFocused: false });
  await desktop.evaluate(({ BrowserWindow }) => {
    const view = BrowserWindow.getAllWindows()[0].contentView.children.find((v) => v?.webContents && !v.webContents.isDestroyed() && v.webContents.getURL().includes('/page-1'));
    view?.webContents.focus();
  });
  const idsBeforeViewCreate = await getAttachedBrowserViewIds();
  const createdBeforeView = await page.evaluate(() => (window.createdWebTabs || []).length);
  const termsBeforeView = await page.evaluate(() => window.sent.filter((m) => m.type === 'agency.session.create').length);
  await sendKeyToFocusedWebContents({ keyCode: 'B', modifiers: ['control', 'shift'] }, { urlIncludes: '/page-1' });
  await page.locator('.wb-browser-dest-picker').waitFor();
  await eventually(async () => desktop.evaluate(({ BrowserWindow }) => {
    return BrowserWindow.getAllWindows()[0].contentView.children.filter((v) => v?.webContents && !v.webContents.isDestroyed()).length === 0;
  }), 'covered WebContentsView detached for picker overlay');
  await page.waitForTimeout(80);
  assert.equal(await page.evaluate(() => (window.createdWebTabs || []).length), createdBeforeView, 'Ctrl+Shift+B from WebContentsView must not create tab before selection');
  assert.equal(await page.evaluate(() => window.sent.filter((m) => m.type === 'agency.session.create').length), termsBeforeView, 'Ctrl+Shift+B from WebContentsView must not create a terminal');
  await page.keyboard.press('Escape');
  await page.locator('.wb-browser-dest-picker').waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => (window.createdWebTabs || []).length), createdBeforeView, 'cancelling picker from WebContentsView must create 0 tabs');

  // Re-trigger Ctrl+Shift+B from WebContentsView and confirm a local destination
  await waitForNativeBrowserView({ urlIncludes: '/page-1', requireFocused: false });
  await desktop.evaluate(({ BrowserWindow }) => {
    const view = BrowserWindow.getAllWindows()[0].contentView.children.find((v) => v?.webContents && !v.webContents.isDestroyed() && v.webContents.getURL().includes('/page-1'));
    view?.webContents.focus();
  });
  await sendKeyToFocusedWebContents({ keyCode: 'B', modifiers: ['control', 'shift'] }, { urlIncludes: '/page-1' });
  await page.locator('.wb-browser-dest-picker').waitFor();
  await page.locator('#maw-other-inline-input').fill(`${targetOrigin}/page-7`);
  await page.locator('.wb-browser-dest-other-form .wb-browser-dest-go-btn').click();
  await eventually(async () => page.evaluate((n) => (window.createdWebTabs || []).length === n + 1, createdBeforeView), 'Ctrl+Shift+B from WebContentsView creates browser tab after confirmation');
  const view7Id = await waitForNativeBrowserView({
    urlIncludes: '/page-7',
    excludeIds: idsBeforeViewCreate,
    requireFocused: true,
  });
  assert.equal(await page.evaluate(() => window.sent.filter((m) => m.type === 'agency.session.create').length), termsBeforeView, 'Ctrl+Shift+B from WebContentsView must not create a terminal');

  // Rebind tabs.newBrowser to Alt+B via desktop bridge set-shortcuts, verify old binding stops firing and Alt+B opens picker from WebContentsView
  await page.evaluate(async () => {
    await window.workbench?.command?.({
      type: 'set-shortcuts',
      overrides: {
        'tabs.newBrowser': { key: 'B', code: 'KeyB', primary: false, alt: true, shift: false },
      },
    });
  });
  await page.waitForTimeout(40);
  const createdBeforeCustom = await page.evaluate(() => (window.createdWebTabs || []).length);
  await sendKeyToFocusedWebContents({ keyCode: 'B', modifiers: ['control', 'shift'] }, { urlIncludes: '/page-7' });
  await page.waitForTimeout(60);
  assert.equal(await page.locator('.wb-browser-dest-picker').count(), 0, 'unbound Ctrl+Shift+B must not open picker after override');
  assert.equal(await page.evaluate(() => (window.createdWebTabs || []).length), createdBeforeCustom, 'unbound Ctrl+Shift+B must not open browser tab after override');
  await sendKeyToFocusedWebContents({ keyCode: 'B', modifiers: ['alt'] }, { urlIncludes: '/page-7' });
  await page.locator('.wb-browser-dest-picker').waitFor();
  await page.locator('#maw-other-inline-input').fill(`${targetOrigin}/page-custom`);
  await page.locator('.wb-browser-dest-other-form .wb-browser-dest-go-btn').click();
  await eventually(async () => page.evaluate((n) => (window.createdWebTabs || []).length === n + 1, createdBeforeCustom), 'custom Alt+B from WebContentsView opens browser tab after confirmation');
  await waitForNativeBrowserView({
    urlIncludes: '/page-custom',
    excludeIds: [...idsBeforeViewCreate, view7Id],
    requireFocused: true,
  });
  await page.evaluate(async () => {
    await window.workbench?.command?.({ type: 'set-shortcuts', overrides: {} });
  });
  await page.waitForTimeout(40);

  // 7b. Real Electron cookie persistence & partition parity across manual "+" -> "Web Page" and Ctrl+Shift+B
  // Custom URL cookie persistence (other -> persist:workbench-browser)
  await page.getByRole('button', { name: 'Add tab', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Web Page', exact: true }).click();
  await page.locator('.wb-browser-dest-picker').waitFor();
  await page.locator('#maw-other-inline-input').fill(`${targetOrigin}/auth-login`);
  await page.locator('.wb-browser-dest-other-form .wb-browser-dest-go-btn').click();
  await eventually(async () => targetRequests.some((r) => r.path === '/auth-login'), 'manual auth-login navigation');

  await page.keyboard.press('Control+Shift+B');
  await page.locator('.wb-browser-dest-picker').waitFor();
  await page.locator('#maw-other-inline-input').fill(`${targetOrigin}/auth-check`);
  await page.locator('.wb-browser-dest-other-form .wb-browser-dest-go-btn').click();
  await eventually(async () => targetRequests.some((r) => r.path === '/auth-check'), 'Ctrl+Shift+B auth-check navigation');
  const authCheckReq = targetRequests.find((r) => r.path === '/auth-check');
  assert.ok(authCheckReq.cookie.includes('wb_session=persisted_ok'), `Ctrl+Shift+B tab must share auth cookie, got "${authCheckReq.cookie}"`);

  // Predefined page provider & partition parity (GitHub -> persist:workbench-github)
  await page.getByRole('button', { name: 'Add tab', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Web Page', exact: true }).click();
  await page.locator('.wb-browser-dest-picker').waitFor();
  await page.getByRole('menuitem', { name: 'GitHub' }).click();
  await page.locator('.wb-browser-dest-preview .wb-browser-dest-btn-primary').click();
  await eventually(async () => page.evaluate(() => window.sent.some((m) => m.type === 'agency.webTab.create' && m.provider === 'github')), 'manual GitHub webTab.create');
  const manualGithubCreate = await page.evaluate(() => window.sent.filter((m) => m.type === 'agency.webTab.create' && m.provider === 'github').at(-1));
  await eventually(async () => desktop.evaluate(({ webContents, session }) => {
    const githubSess = session.fromPartition('persist:workbench-github');
    return webContents.getAllWebContents().filter((wc) => wc.session === githubSess).length >= 1;
  }), 'manual GitHub WebContentsView uses persist:workbench-github');

  await page.keyboard.press('Control+Shift+B');
  await page.locator('.wb-browser-dest-picker').waitFor();
  await page.getByRole('menuitem', { name: 'GitHub' }).click();
  await page.locator('.wb-browser-dest-preview .wb-browser-dest-btn-primary').click();
  await eventually(async () => page.evaluate(() => window.sent.filter((m) => m.type === 'agency.webTab.create' && m.provider === 'github').length >= 2), 'Ctrl+Shift+B GitHub webTab.create');
  const shortcutGithubCreate = await page.evaluate(() => window.sent.filter((m) => m.type === 'agency.webTab.create' && m.provider === 'github').at(-1));
  assert.deepEqual(
    { url: shortcutGithubCreate.url, provider: shortcutGithubCreate.provider, title: shortcutGithubCreate.title, targetPaneId: shortcutGithubCreate.targetPaneId },
    { url: manualGithubCreate.url, provider: manualGithubCreate.provider, title: manualGithubCreate.title, targetPaneId: manualGithubCreate.targetPaneId },
    'Ctrl+Shift+B and manual GitHub selection must create identical tabs',
  );
  await eventually(async () => desktop.evaluate(({ webContents, session }) => {
    const githubSess = session.fromPartition('persist:workbench-github');
    return webContents.getAllWebContents().filter((wc) => wc.session === githubSess).length >= 2;
  }), 'Ctrl+Shift+B GitHub WebContentsView shares persist:workbench-github');

  // 8. Close all tabs (confirming Keep running when prompted for active terminals) -> empty workspace -> Ctrl+Shift+B opens picker (cancelling creates 0, confirming creates browser tab), Ctrl+T opens terminal
  for (;;) {
    const cnt = await page.locator('.wb-pane-tabs [data-close]').count();
    if (cnt === 0) break;
    await page.locator('.wb-pane-tabs [data-close]').first().click();
    const keepBtn = page.locator('[data-close-keep-running]');
    if (await keepBtn.isVisible().catch(() => false)) {
      await keepBtn.click();
    }
    await page.waitForTimeout(20);
  }
  await page.locator('.wb-empty-pane-chooser').waitFor();
  await eventually(
    () => desktop.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      return !win || win.isDestroyed() || win.contentView.children.every((v) => !v?.webContents);
    }),
    'all native browser views detached in empty workspace',
  );
  // Missing native WebContentsView must reject explicitly without falling back to BrowserWindow.webContents
  await assert.rejects(
    () => sendKeyToFocusedWebContents({ keyCode: 'T', modifiers: ['control'] }, { timeoutMs: 120 }),
    /Timed out waiting for native WebContentsView readiness/,
  );

  const createdBeforeEmpty = await page.evaluate(() => (window.createdWebTabs || []).length);
  await page.keyboard.press('Control+Shift+B');
  await page.locator('.wb-browser-dest-picker').waitFor();
  assert.equal(await page.evaluate(() => (window.createdWebTabs || []).length), createdBeforeEmpty);
  await page.keyboard.press('Escape');
  await page.locator('.wb-browser-dest-picker').waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => (window.createdWebTabs || []).length), createdBeforeEmpty);

  await page.keyboard.press('Control+Shift+B');
  await page.locator('.wb-browser-dest-picker').waitFor();
  await page.locator('#maw-other-inline-input').fill(`${targetOrigin}/page-empty`);
  await page.locator('.wb-browser-dest-other-form .wb-browser-dest-go-btn').click();
  await eventually(
    async () => page.evaluate((n) => (window.createdWebTabs || []).length === n + 1, createdBeforeEmpty),
    'Ctrl+Shift+B in empty workspace creates browser tab after confirmation',
  );
  await eventually(async () => targetRequests.some((r) => r.path === '/page-empty'), 'empty workspace browser page loaded');
  const createdTabEmpty = await page.evaluate(() => (window.createdWebTabs || []).at(-1));
  const createdOriginEmpty = new URL(createdTabEmpty.url).origin;
  await page.locator('.wb-pane-tabs [role="tab"][aria-selected="true"]').waitFor();
  await sendKeyToFocusedWebContents(
    { keyCode: 'T', modifiers: ['control'] },
    { urlIncludes: createdOriginEmpty },
  );
  await page.getByRole('tab', { name: /New Shell/ }).waitFor();
});
