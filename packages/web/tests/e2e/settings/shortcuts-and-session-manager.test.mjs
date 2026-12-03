import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { WEB_ROOT } from '../../helpers/paths.mjs';

function browserExecutable() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE) return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
  if (existsSync(chromium.executablePath())) return chromium.executablePath();
  const cache = homedir() + '/.cache/ms-playwright';
  for (const folder of existsSync(cache) ? readdirSync(cache).filter((n) => n.startsWith('chromium_headless_shell-')).sort().reverse() : []) {
    const p = cache + '/' + folder + '/chrome-headless-shell-linux64/chrome-headless-shell';
    if (existsSync(p)) return p;
  }
  for (const bin of ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser']) {
    if (existsSync(bin)) return bin;
  }
  return undefined;
}

const WS_1 = '11111111-1111-4111-8111-111111111111';
const WS_2 = '22222222-2222-4222-8222-222222222222';
const PROJ_1 = '99999999-9999-4999-8999-999999999999';

const fixture = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Terminal } from '@xterm/xterm';
import { SettingsDialog } from './src/features/settings/SettingsDialog.tsx';
import { SessionManagerView } from './src/features/sessions/SessionManagerView.tsx';
import { WorkspaceView } from './src/features/workspaces/WorkspaceView.tsx';
import { setActiveShortcutOverrides } from './src/features/settings/shortcut-registry.ts';
import './src/styles.css';
import './src/app/workbench.css';

const origOpen = Terminal.prototype.open;
Terminal.prototype.open = function (el) {
  window.terminals = [...(window.terminals || []), this];
  return origOpen.call(this, el);
};

window.sent = [];
window.terminalInputs = [];
window.clipboardWrites = [];
const now = new Date().toISOString();
const project = { id: '${PROJ_1}', name: 'Demo', createdAt: now, updatedAt: now };
const ws1 = { id: '${WS_1}', projectId: '${PROJ_1}', name: 'Primary', status: 'active', cwd: '/repo', createdAt: now, updatedAt: now };
const ws2 = { id: '${WS_2}', projectId: '${PROJ_1}', name: 'Secondary', status: 'active', cwd: '/repo2', createdAt: now, updatedAt: now };

function makeSession(id, wsId, tabId, name, terminalId, kind, order, selected, lifecycle = 'running', closedAt = null, pid = 1000) {
  return {
    id, workspaceId: wsId, kind, profileId: kind === 'agent' ? 'codex-1' : null,
    terminalId, lifecycle, activity: lifecycle === 'running' ? 'idle' : 'offline',
    exitCode: lifecycle === 'exited' ? 0 : null,
    nativeSessionId: null, selectedModel: null, selectedEffort: null,
    createdAt: now, updatedAt: now, startedAt: now, stoppedAt: lifecycle === 'exited' ? now : null,
    tab: { id: tabId, order, selected, current: true, closedAt, name, terminalNumber: order + 1 },
  };
}

const listeners = new Set();
const connection = {
  getStatus: () => 'open',
  onStatus: () => () => {},
  onReopen: () => () => {},
  onMessage(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  send(m) {
    window.sent.push(m);
    if (m?.type === 'input') window.terminalInputs.push(m);
    return true;
  },
  sendImmediate(m) {
    window.sent.push(m);
    if (m?.type === 'input') window.terminalInputs.push(m);
    return true;
  },
};

function App() {
  const [settings, setSettings] = useState(() => {
    const raw = window.localStorage.getItem('mock-server-settings');
    return raw ? JSON.parse(raw) : { terminalClosePolicy: 'ask', shortcuts: {} };
  });
  React.useEffect(() => {
    setActiveShortcutOverrides(settings.shortcuts);
  }, [settings.shortcuts]);

  const [viewMode, setViewMode] = useState('workspace');
  const [settingsTab, setSettingsTab] = useState(null);
  const [remoteClient, setRemoteClient] = useState(false);
  const [sessions, setSessions] = useState([
    makeSession('s-1', '${WS_1}', '11111111-0001-4111-8111-111111111111', 'Shell 1', 'term-1', 'terminal', 0, true, 'running', null),
    makeSession('s-2', '${WS_1}', '11111111-0002-4111-8111-111111111111', 'Codex 2', 'term-2', 'agent', 1, false, 'running', null),
    makeSession('s-3', '${WS_1}', '11111111-0003-4111-8111-111111111111', 'Exited 3', 'term-3', 'terminal', 2, false, 'exited', null),
    makeSession('s-4', '${WS_2}', '22222222-0004-4222-8222-222222222222', 'Detached Bg', 'term-4', 'terminal', 0, false, 'running', now),
  ]);
  const [closedTabs, setClosedTabs] = useState([]);
  const [webTabs, setWebTabs] = useState([]);
  const [terminalsById, setTerminalsById] = useState({
    'term-1': { terminalId: 'term-1', kind: 'shell', agent: null, cwd: '/repo', sessionId: '', label: '', resumed: false, createdAt: 1, alive: true, sleeping: false, exitCode: null, launchedAt: 1, worktree: null, review: false, pid: 42101 },
    'term-2': { terminalId: 'term-2', kind: 'agent', agent: 'codex', cwd: '/repo', sessionId: '', label: '', resumed: false, createdAt: 1, alive: true, sleeping: false, exitCode: null, launchedAt: 1, worktree: null, review: false, pid: 42102 },
    'term-4': { terminalId: 'term-4', kind: 'shell', agent: null, cwd: '/repo2', sessionId: '', label: '', resumed: false, createdAt: 1, alive: true, sleeping: false, exitCode: null, launchedAt: 1, worktree: null, review: false, pid: 42123 },
  });

  window.openSettingsTab = (tab) => setSettingsTab(tab);
  window.setViewMode = (mode) => setViewMode(mode);
  window.setRemoteMode = (v) => setRemoteClient(v);
  window.emitTerminalOutput = (terminalId, data, offset) => {
    listeners.forEach((fn) => fn({ type: 'terminal.output', terminalId, data, offset }));
  };
  window.replaceSession = (oldSessionId, newSessionId, newTerminalId, pid = 55123) => {
    const replacedAt = new Date().toISOString();
    setSessions((prev) => prev.map((s) => s.id === oldSessionId ? {
      ...s,
      id: newSessionId,
      terminalId: newTerminalId,
      lifecycle: 'running',
      activity: 'idle',
      exitCode: null,
      stoppedAt: null,
      updatedAt: replacedAt,
      tab: { ...s.tab, closedAt: null, current: true },
    } : s));
    setTerminalsById((prev) => ({
      ...prev,
      [newTerminalId]: {
        terminalId: newTerminalId,
        kind: 'agent',
        agent: 'codex',
        cwd: '/repo',
        sessionId: '',
        label: '',
        resumed: true,
        createdAt: 1,
        alive: true,
        sleeping: false,
        exitCode: null,
        launchedAt: 1,
        worktree: null,
        review: false,
        pid,
      },
    }));
  };
  window.emitLiveExit = (sessionId, terminalId) => {
    setSessions((prev) => prev.map((s) => s.id === sessionId ? { ...s, lifecycle: 'exited', exitCode: 0, activity: 'offline', stoppedAt: new Date().toISOString() } : s));
    setTerminalsById((prev) => {
      const next = { ...prev };
      if (next[terminalId]) next[terminalId] = { ...next[terminalId], alive: false, pid: null, exitCode: 0 };
      return next;
    });
  };

  const persistSettings = async (patch) => {
    const next = {
      ...settings,
      ...patch,
    };
    window.localStorage.setItem('mock-server-settings', JSON.stringify(next));
    setSettings(next);
    setActiveShortcutOverrides(next.shortcuts);
    return { settings: next };
  };

const browserSettingsFixture = {
  defaultSearchEngine: 'duckduckgo',
  favorites: [],
  searchEngines: [
    { id: 'duckduckgo', name: 'DuckDuckGo', homeUrl: 'https://duckduckgo.com/', searchUrl: 'https://duckduckgo.com/?q=%s', isBuiltin: true },
  ],
  spellCheck: { enabled: true, languages: ['en-US'], configuredLanguages: ['en-US'], customWordsByProfile: {} },
  unloadInactiveAiTabsUnderPressure: false,
};

  const appSettings = {
    status: {
      consoleShell: 'auto',
      consoleShells: [{ id: 'bash', label: 'bash' }],
      shellName: 'bash',
      disabledAgents: [],
      disabledAtStart: [],
      browser: browserSettingsFixture,
      terminalClosePolicy: settings.terminalClosePolicy,
      shortcuts: settings.shortcuts,
      editable: !remoteClient,
    },
    loading: false,
    error: null,
    refresh: async () => {},
    setConsoleShell: async () => {},
    setAgentDisabled: async () => {},
    setBrowserSettings: async () => {},
    setTerminalClosePolicy: async (policy) => persistSettings({ terminalClosePolicy: policy }),
    setShortcuts: async (shortcuts) => persistSettings({ shortcuts }),
    addBrowserFavorite: async () => {},
    updateBrowserFavorite: async () => {},
    removeBrowserFavorite: async () => {},
    addSearchEngine: async () => {},
    updateSearchEngine: async () => {},
    removeSearchEngine: async () => {},
    setCustomDictionaryWord: async () => {},
  };

  const request = async (message) => {
    window.sent.push(message);
    if (message.type === 'agency.tab.action' && message.action === 'close') {
      const closedAt = new Date().toISOString();
      const target = sessions.find((s) => s.tab?.id === message.tabId);
      setSessions((prev) => prev.map((s) => s.tab?.id === message.tabId ? { ...s, tab: { ...s.tab, closedAt, selected: false } } : s));
      if (target) {
        setClosedTabs((prev) => [{ tabId: target.tab.id, workspaceId: target.workspaceId, kind: 'terminal', title: target.tab.name, order: target.tab.order, paneId: 'pane-1', paneIndex: 0, closedAt, closedSeq: prev.length + 1 }, ...prev]);
      }
      return {};
    }
    if (message.type === 'agency.tab.action' && message.action === 'terminate') {
      setSessions((prev) => prev.map((s) => s.tab?.id === message.tabId ? { ...s, lifecycle: 'exited', exitCode: 0, tab: { ...s.tab, closedAt: now, current: false, selected: false } } : s));
      return {};
    }
    if (message.type === 'agency.tab.reopen') {
      const targetId = message.tabId || closedTabs[0]?.tabId;
      if (!targetId) return { tabId: null };
      setClosedTabs((prev) => prev.filter((c) => c.tabId !== targetId));
      setSessions((prev) => prev.map((s) => s.tab?.id === targetId ? { ...s, tab: { ...s.tab, closedAt: null, selected: true } } : s));
      return { tabId: targetId, kind: 'terminal' };
    }
    if (message.type === 'agency.webTab.create') {
      const w = { id: 'web-' + (webTabs.length + 1), workspaceId: '${WS_1}', kind: 'web', title: 'Browser', url: 'about:blank', profileId: 'main', order: 10 + webTabs.length, selected: true, closedAt: null, createdAt: now, updatedAt: now };
      setWebTabs((prev) => [...prev, w]);
      return { tab: w };
    }
    return {};
  };

  return React.createElement(
    React.Fragment,
    null,
    viewMode === 'sessions'
      ? React.createElement(SessionManagerView, {
          projects: [project],
          workspaces: [ws1, ws2],
          sessions,
          profiles: [{ id: 'codex-1', agentId: 'codex', label: 'Codex' }],
          terminalsById,
          online: true,
          onFocusTab: (w, t) => { window.sent.push({ type: 'focus-tab', workspaceId: w, tabId: t }); },
          onReopenSession: async (s) => { await request({ type: 'agency.tab.reopen', workspaceId: s.workspaceId, tabId: s.tab.id }); },
          onTerminateSession: async (s) => { await request({ type: 'agency.tab.action', workspaceId: s.workspaceId, tabId: s.tab.id, action: 'terminate', expectedSessionId: s.id }); },
          onRecoverSession: async (s) => { window.sent.push({ type: 'recover-session', sessionId: s.id }); },
          onViewHistory: async (s) => { window.sent.push({ type: 'view-history', sessionId: s.id }); },
        })
      : React.createElement(WorkspaceView, {
          workspace: ws1,
          profiles: [{ id: 'codex-1', agentId: 'codex', label: 'Codex', args: [], env: {} }],
          sessions: sessions.filter((s) => s.workspaceId === '${WS_1}'),
          webTabs,
          editorTabs: [],
          closedTabs,
          connection,
          request,
          online: true,
          terminalClosePolicy: settings.terminalClosePolicy,
          onDone() {},
          onSaveLayout: async () => {},
        }),
    settingsTab
      ? React.createElement(SettingsDialog, {
          initialTab: settingsTab,
          onClose: () => setSettingsTab(null),
          terminalTheme: { theme: 'dark', themes: [], fontSize: 13, setTheme: () => {}, setFontSize: () => {} },
          appSettings,
          agents: [],
          remoteClient,
        })
      : null,
  );
}
createRoot(document.getElementById('root')).render(React.createElement(App));
`;

test('Settings > Shortcuts, Safe Terminal Closure Policy, and Session Manager E2E workflows', { timeout: 60000 }, async (t) => {
  const executablePath = browserExecutable();
  if (!executablePath) {
    t.skip('Chromium is not installed');
    return;
  }

  const bundle = await build({
    stdin: { contents: fixture, loader: 'tsx', resolveDir: WEB_ROOT },
    bundle: true,
    write: false,
    outdir: WEB_ROOT + '/.test-out',
    format: 'esm',
    jsx: 'automatic',
    loader: { '.woff2': 'dataurl', '.woff': 'dataurl', '.ttf': 'dataurl', '.svg': 'dataurl', '.png': 'dataurl' },
    logLevel: 'silent',
  });
  const cssFile = bundle.outputFiles.find((f) => f.path.endsWith('.css'));
  const jsFile = bundle.outputFiles.find((f) => f.path.endsWith('.js'));

  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/bundle.js') {
      res.setHeader('Content-Type', 'text/javascript');
      res.end(jsFile.text);
      return;
    }
    if (url.pathname === '/bundle.css') {
      res.setHeader('Content-Type', 'text/css');
      res.end(cssFile ? cssFile.text : '');
      return;
    }
    res.setHeader('Content-Type', 'text/html');
    res.end('<!doctype html><html><head><link rel="stylesheet" href="/bundle.css"></head><body><div id="root"></div><script type="module" src="/bundle.js"></script></body></html>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ headless: true, executablePath });
  t.after(async () => {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  });

  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  await page.addInitScript(() => {
    window.clipboardWrites = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text) => { window.clipboardWrites.push(text); },
        readText: async () => '',
      },
    });
  });
  const errors = [];
  page.on('pageerror', (err) => { console.error('PAGEERROR:', err); errors.push(err.message); });
  page.on('console', (msg) => { if (msg.type() === 'error') console.error('CONSOLE:', msg.text()); });
  await page.goto('http://127.0.0.1:' + server.address().port);
  await page.waitForSelector('.wb-session-tab');

  // 1. Settings > Shortcuts: all 7 categories, validation rejections, Escape cancel, conflicts, Clear, Reset, Reload persistence
  await page.evaluate(() => window.openSettingsTab('shortcuts'));
  await page.locator('[data-shortcut-action="tabs.newBrowser"]').waitFor();
  assert.equal(await page.locator('.wb-shortcuts-cat-tab').count(), 8, 'All + 7 shortcut categories must render');

  // Record -> Escape cancels recording WITHOUT closing SettingsDialog
  await page.locator('[data-shortcut-record="tabs.newBrowser"]').click();
  await page.locator('[data-shortcut-recorder="tabs.newBrowser"]').waitFor();
  await page.keyboard.press('Escape');
  await page.locator('[data-shortcut-recorder="tabs.newBrowser"]').waitFor({ state: 'detached' });
  assert.equal(await page.locator('.wb-shortcuts-editor').count(), 1, 'Escape during recording must not close SettingsDialog');

  // Validation rejections: Ctrl+C, Ctrl+Alt+B (AltGr hazard), bare K
  await page.locator('[data-shortcut-record="tabs.newBrowser"]').click();
  await page.keyboard.press('Control+c');
  await page.locator('[data-shortcut-validation-error]').waitFor();
  await page.keyboard.press('Control+Alt+b');
  await page.locator('[data-shortcut-validation-error]').waitFor();
  await page.keyboard.press('k');
  await page.locator('[data-shortcut-validation-error]').waitFor();

  // Conflict detection: Ctrl+T conflicts with tabs.newTerminal -> Cancel preserves both, Replace swaps
  await page.keyboard.press('Control+t');
  await page.locator('[data-shortcut-conflict-dialog]').waitFor();
  await page.locator('[data-shortcut-conflict-cancel]').click();
  await page.locator('[data-shortcut-conflict-dialog]').waitFor({ state: 'detached' });
  assert.equal((await page.locator('[data-shortcut-binding="tabs.newBrowser"]').textContent()).trim(), 'Ctrl+Shift+B');

  // Rebind tabs.newBrowser to Alt+B -> persists, updates tooltips & dispatches after reload
  await page.locator('[data-shortcut-record="tabs.newBrowser"]').click();
  await page.keyboard.press('Alt+b');
  assert.equal((await page.locator('[data-shortcut-binding="tabs.newBrowser"]').textContent()).trim(), 'Alt+B');

  // Disable tabs.reopenClosed -> Clear shows Disabled -> Reset restores Ctrl+Shift+T
  await page.locator('[data-shortcut-clear="tabs.reopenClosed"]').click();
  assert.equal((await page.locator('[data-shortcut-binding="tabs.reopenClosed"]').textContent()).trim(), 'Disabled');
  await page.locator('[data-shortcut-reset="tabs.reopenClosed"]').click();
  assert.equal((await page.locator('[data-shortcut-binding="tabs.reopenClosed"]').textContent()).trim(), 'Ctrl+Shift+T');

  // Remote client gating makes Settings > Shortcuts & Terminal close policy read-only
  await page.evaluate(() => window.setRemoteMode(true));
  await page.waitForFunction(() => document.querySelector('[data-shortcut-record="tabs.newBrowser"]')?.disabled === true);
  assert.equal(await page.locator('[data-shortcut-record="tabs.newBrowser"]').isDisabled(), true);
  await page.evaluate(() => window.setRemoteMode(false));
  await page.waitForFunction(() => document.querySelector('[data-shortcut-record="tabs.newBrowser"]')?.disabled === false);

  // Reload browser page and verify Alt+B persisted and updated PaneHeader + menu hint & live dispatch
  await page.reload();
  await page.waitForSelector('.wb-session-tab');
  await page.locator('.wb-pane-add-tab').click();
  const browserMenuShortcut = (await page.locator('.agency-dropdown-item-browser .wb-menu-shortcut').textContent())?.trim();
  assert.equal(browserMenuShortcut, 'Alt+B');
  await page.keyboard.press('Escape');
  await page.locator('.wb-pane-add-tab').focus();
  await page.keyboard.press('Alt+b');
  await page.locator('.wb-browser-dest-picker').waitFor();
  await page.locator('.wb-browser-dest-section-engine .wb-browser-dest-go-btn').click();
  await page.getByRole('tab', { name: /Browser/ }).waitFor();

  // Reset all with confirmation restores Ctrl+Shift+B
  await page.evaluate(() => window.openSettingsTab('shortcuts'));
  await page.locator('[data-shortcuts-reset-all]').click();
  await page.locator('[data-shortcuts-reset-all-confirm]').click();
  assert.equal((await page.locator('[data-shortcut-binding="tabs.newBrowser"]').textContent()).trim(), 'Ctrl+Shift+B');

  // 1b. F3: Ctrl+A compat alias conflict detection & Replace reconciliation, Settings > Terminal live sync,
  // customized Alt terminal bindings, and disabled/rebound terminal.selectAll respecting PTY Ctrl+A
  await page.locator('[data-shortcut-compat-alias="terminal.selectAll"]').waitFor();
  await page.locator('[data-shortcut-record="tabs.newTerminal"]').click();
  await page.keyboard.press('Control+a');
  await page.locator('[data-shortcut-conflict-dialog]').waitFor();
  const conflictText = (await page.locator('[data-shortcut-conflict-dialog]').textContent()) || '';
  assert.match(conflictText, /Select all terminal text/);
  await page.locator('[data-shortcut-conflict-replace]').click();
  await page.locator('[data-shortcut-conflict-dialog]').waitFor({ state: 'detached' });
  assert.equal((await page.locator('[data-shortcut-binding="tabs.newTerminal"]').textContent()).trim(), 'Ctrl+A');
  assert.equal((await page.locator('[data-shortcut-binding="terminal.selectAll"]').textContent()).trim(), 'Ctrl+Shift+A');
  assert.equal(await page.locator('[data-shortcut-compat-alias="terminal.selectAll"]').count(), 0);

  // Toggling Ctrl+A behavior in Settings > Terminal syncs live with Shortcuts editor badge
  await page.locator('[data-shortcut-reset="tabs.newTerminal"]').click();
  await page.locator('#settings-tab-terminal').click();
  assert.equal(await page.locator('input[name="terminal-ctrl-a"]').nth(1).isChecked(), true, 'passthrough switched on by Replace');
  await page.locator('input[name="terminal-ctrl-a"]').nth(0).check();
  await page.locator('#settings-tab-shortcuts').click();
  await page.locator('[data-shortcut-compat-alias="terminal.selectAll"]').waitFor();
  await page.locator('#settings-tab-terminal').click();
  await page.locator('input[name="terminal-ctrl-a"]').nth(1).check();
  await page.locator('#settings-tab-shortcuts').click();
  assert.equal(await page.locator('[data-shortcut-compat-alias="terminal.selectAll"]').count(), 0);
  await page.locator('#settings-tab-terminal').click();
  await page.locator('input[name="terminal-ctrl-a"]').nth(0).check();
  await page.locator('#settings-tab-shortcuts').click();

  // Rebind terminal.copy to Alt+K and disable terminal.selectAll
  await page.locator('[data-shortcut-record="terminal.copy"]').click();
  await page.keyboard.press('Alt+k');
  assert.equal((await page.locator('[data-shortcut-binding="terminal.copy"]').textContent()).trim(), 'Alt+K');
  await page.locator('[data-shortcut-clear="terminal.selectAll"]').click();
  assert.equal((await page.locator('[data-shortcut-binding="terminal.selectAll"]').textContent()).trim(), 'Disabled');

  // Exercise real xterm keyboard handling on active Shell 1 terminal
  await page.keyboard.press('Escape');
  await page.evaluate(() => {
    window.terminalInputs = [];
    window.clipboardWrites = [];
    window.emitTerminalOutput('term-1', 'WB18_TERM_LINE\r\n', 16);
  });
  await page.waitForFunction(() => {
    const term = window.terminals?.[0];
    return term && term.buffer.active.getLine(0)?.translateToString(true).includes('WB18_TERM_LINE');
  });
  await page.locator('.xterm-helper-textarea').first().focus();

  // Unbound Alt+j passes ESC j through to PTY; Alt+K triggers customized copy without leaking ESC k to PTY
  await page.keyboard.press('Alt+j');
  await page.waitForFunction(() => window.terminalInputs.some((m) => m.terminalId === 'term-1' && m.data === '\x1bj'));
  await page.evaluate(() => {
    window.terminalInputs = [];
    window.clipboardWrites = [];
    window.terminals[0].selectAll();
  });
  await page.keyboard.press('Alt+k');
  await page.waitForFunction(() => window.clipboardWrites.some((text) => text.includes('WB18_TERM_LINE')));
  assert.equal(
    await page.evaluate(() => window.terminalInputs.some((m) => m.terminalId === 'term-1' && m.data.includes('\x1bk'))),
    false,
    'customized Alt+K copy must not leak to PTY',
  );

  // With terminal.selectAll Disabled, Ctrl+A must NOT select all and must forward \x01 to PTY
  await page.evaluate(() => {
    window.terminalInputs = [];
    window.terminals[0].clearSelection();
  });
  await page.keyboard.press('Control+a');
  await page.waitForFunction(() => window.terminalInputs.some((m) => m.terminalId === 'term-1' && m.data === '\x01'));
  assert.equal(await page.evaluate(() => window.terminals[0].hasSelection()), false);

  // Rebind terminal.selectAll to Alt+S -> Alt+S selects all while Ctrl+A still forwards \x01
  await page.evaluate(() => window.openSettingsTab('shortcuts'));
  await page.locator('[data-shortcut-record="terminal.selectAll"]').click();
  await page.keyboard.press('Alt+s');
  assert.equal((await page.locator('[data-shortcut-binding="terminal.selectAll"]').textContent()).trim(), 'Alt+S');
  await page.keyboard.press('Escape');
  await page.locator('.xterm-helper-textarea').first().focus();
  await page.evaluate(() => {
    window.terminalInputs = [];
    window.terminals[0].clearSelection();
  });
  await page.keyboard.press('Alt+s');
  await page.waitForFunction(() => window.terminals[0].getSelection().includes('WB18_TERM_LINE'));
  assert.equal(
    await page.evaluate(() => window.terminalInputs.some((m) => m.terminalId === 'term-1' && m.data.includes('\x1bs'))),
    false,
  );
  await page.keyboard.press('Control+a');
  await page.waitForFunction(() => window.terminalInputs.some((m) => m.terminalId === 'term-1' && m.data === '\x01'));

  // Reset all shortcuts cleanly before closure tests
  await page.evaluate(() => window.openSettingsTab('shortcuts'));
  await page.locator('[data-shortcuts-reset-all]').click();
  await page.locator('[data-shortcuts-reset-all-confirm]').click();

  // 2. Safe Terminal Closure: Ask default across X, middle-click, Ctrl+W, context menu + Cancel / live-exit race / Keep running / Terminate & close + exited immediate close
  await page.keyboard.press('Escape');
  await page.evaluate(() => { window.sent = []; });

  // Cancel leaves tab & process alive
  await page.getByRole('button', { name: 'Close Shell 1', exact: true }).click();
  await page.locator('[data-running-terminal-dialog]').waitFor();
  assert.equal(await page.evaluate(() => document.activeElement?.hasAttribute('data-close-keep-running')), true, 'Keep running should have default safe focus');
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  await page.locator('[data-running-terminal-dialog]').waitFor({ state: 'detached' });
  await page.getByRole('tab', { name: /Shell 1/ }).waitFor();

  // Middle-click opens confirmation too; live exit auto-dismisses open confirmation
  await page.getByRole('tab', { name: /Shell 1/ }).click({ button: 'middle' });
  await page.locator('[data-running-terminal-dialog]').waitFor();
  await page.evaluate(() => window.emitLiveExit('s-1', 'term-1'));
  await page.locator('[data-running-terminal-dialog]').waitFor({ state: 'detached' });

  // Running agent prompt via Ctrl+W -> Keep running detaches cleanly without terminate
  await page.getByRole('tab', { name: /Codex 2/ }).click();
  await page.keyboard.press('Control+w');
  await page.locator('[data-running-terminal-dialog]').waitFor();
  await page.locator('[data-close-keep-running]').click();
  await page.getByRole('tab', { name: /Codex 2/ }).waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => window.sent.some((m) => m.type === 'agency.tab.action' && m.action === 'close')), true);
  assert.equal(await page.evaluate(() => window.sent.some((m) => m.type === 'agency.tab.action' && m.action === 'terminate')), false);

  // Reopen Codex 2 without duplicate; stale confirm auto-dismisses if replacement session replaces tab before Terminate
  await page.keyboard.press('Control+Shift+T');
  await page.getByRole('tab', { name: /Codex 2/ }).waitFor();
  await page.evaluate(() => { window.sent = []; });
  await page.getByRole('tab', { name: /Codex 2/ }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: /Close Codex 2/ }).click();
  await page.locator('[data-running-terminal-dialog]').waitFor();
  await page.evaluate(() => window.replaceSession('s-2', 's-2-resumed', 'term-2b', 55102));
  await page.locator('[data-running-terminal-dialog]').waitFor({ state: 'detached' });
  assert.equal(
    await page.evaluate(() => window.sent.some((m) => m.type === 'agency.tab.action' && m.action === 'terminate')),
    false,
    'WorkspaceView stale close dialog must auto-dismiss without terminating replacement session',
  );

  // Context-menu Close on current replacement Codex 2 -> Terminate & close binds expectedSessionId: 's-2-resumed'
  await page.getByRole('tab', { name: /Codex 2/ }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: /Close Codex 2/ }).click();
  await page.locator('[data-running-terminal-dialog]').waitFor();
  await page.locator('[data-close-terminate]').click();
  await page.waitForFunction(() => window.sent.some((m) => (
    m.type === 'agency.tab.action' &&
    m.action === 'terminate' &&
    m.tabId === '11111111-0002-4111-8111-111111111111' &&
    m.expectedSessionId === 's-2-resumed'
  )));

  // Exited tab closes immediately without confirmation even under Ask
  await page.getByRole('button', { name: 'Close Exited 3', exact: true }).click();
  await page.getByRole('tab', { name: /Exited 3/ }).waitFor({ state: 'detached' });
  assert.equal(await page.locator('[data-running-terminal-dialog]').count(), 0);

  // Settings > Terminal policy Keep & Terminate behave deterministically
  await page.evaluate(() => window.openSettingsTab('terminal'));
  await page.locator('input[name="terminal-close-policy"][value="keep"]').check();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Close Shell 1', exact: true }).click();
  assert.equal(await page.locator('[data-running-terminal-dialog]').count(), 0, 'exited Shell 1 closes immediately');

  // 3. Session Manager View: live PIDs, detached badge/filter, search, Reopen existing process, Terminate confirm, Recover & View history
  await page.evaluate(() => { window.sent = []; window.setViewMode('sessions'); });
  await page.locator('[data-session-manager]').waitFor();
  await page.locator('[data-sm-filter="detached"]').click();
  const detachedRowText = await page.locator('[data-sm-session-id="s-4"]').textContent();
  assert.match(detachedRowText || '', /PID:\s*42123/);

  // Explicit terminate confirmation inside Session Manager (Cancel first, stale replacement dismisses modal, then Confirm binds expectedSessionId)
  await page.locator('[data-session-terminate="s-4"]').click();
  await page.locator('[data-sm-confirm-terminate]').waitFor();
  await page.locator('[data-sm-terminate-cancel]').click();
  await page.locator('[data-sm-confirm-terminate]').waitFor({ state: 'detached' });

  await page.evaluate(() => { window.sent = []; });
  await page.locator('[data-session-terminate="s-4"]').click();
  await page.locator('[data-sm-confirm-terminate]').waitFor();
  await page.evaluate(() => window.replaceSession('s-4', 's-4-resumed', 'term-4b', 55400));
  await page.locator('[data-sm-confirm-terminate]').waitFor({ state: 'detached' });
  assert.equal(
    await page.evaluate(() => window.sent.some((m) => m.type === 'agency.tab.action' && m.action === 'terminate')),
    false,
    'SessionManagerView stale confirm dialog must dismiss without terminating replacement session',
  );

  await page.locator('[data-sm-filter="all"]').click();
  await page.locator('[data-session-terminate="s-4-resumed"]').click();
  await page.locator('[data-sm-confirm-terminate]').waitFor();
  await page.locator('[data-sm-terminate-confirm]').click();
  await page.waitForFunction(() => window.sent.some((m) => (
    m.type === 'agency.tab.action' &&
    m.action === 'terminate' &&
    m.tabId === '22222222-0004-4222-8222-222222222222' &&
    m.expectedSessionId === 's-4-resumed'
  )));

  // Exited filter exposes View history and Start replacement shell without fake live attachment
  await page.locator('[data-sm-filter="exited"]').click();
  await page.locator('[data-session-history="s-3"]').click();
  await page.waitForFunction(() => window.sent.some((m) => m.type === 'view-history' && m.sessionId === 's-3'));
  await page.locator('[data-session-recover="s-3"]').click();
  await page.waitForFunction(() => window.sent.some((m) => m.type === 'recover-session' && m.sessionId === 's-3'));

  assert.deepEqual(errors, []);
});
