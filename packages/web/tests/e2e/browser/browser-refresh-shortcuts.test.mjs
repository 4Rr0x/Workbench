import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { WEB_ROOT } from '../../helpers/paths.mjs';

const WS_ACTIVE = '11111111-1111-4111-8111-111111111111';
const WS_HIDDEN = '99999999-9999-4999-8999-999999999999';
const WEB_CHATGPT = '11111111-aaaa-4111-8111-111111111111';
const WEB_OTHER = '22222222-bbbb-4222-8222-222222222222';
const TERM_TAB = '33333333-cccc-4333-8333-333333333333';
const EDITOR_TAB = '44444444-dddd-4444-8444-444444444444';
const WEB_HIDDEN = '55555555-eeee-4555-8555-555555555555';

const fixture = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Terminal } from '@xterm/xterm';
import { WorkspaceView } from './src/features/workspaces/WorkspaceView.tsx';

window.desktopCommands = [];
window.wsRequests = [];
window.terminalInputs = [];
window.pageUnloaded = false;
window.addEventListener('beforeunload', () => { window.pageUnloaded = true; });

const now = new Date().toISOString();
const wsActive = { id: '${WS_ACTIVE}', projectId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'ActiveWS', status: 'active', cwd: '/fixture', createdAt: now, updatedAt: now };
const wsHidden = { id: '${WS_HIDDEN}', projectId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'HiddenWS', status: 'active', cwd: '/fixture', createdAt: now, updatedAt: now };

const bridgeListeners = new Set();
window.workbench = {
  command: async (cmd) => {
    window.desktopCommands.push(cmd);
    return { ok: true };
  },
  subscribe: (fn) => {
    bridgeListeners.add(fn);
    return () => bridgeListeners.delete(fn);
  },
};
window.emitBridge = (event) => {
  for (const fn of bridgeListeners) fn(event);
};

const msgListeners = new Set();
const connection = {
  getStatus: () => 'open',
  onStatus: () => () => {},
  onReopen: () => () => {},
  onMessage(fn) { msgListeners.add(fn); return () => msgListeners.delete(fn); },
  send(message) {
    if (message.type === 'input') window.terminalInputs.push(message);
    if (message.type === 'file.preview') {
      for (const fn of msgListeners) {
        fn({
          type: 'file.preview',
          requestId: message.requestId,
          cwd: '/fixture',
          path: message.path,
          kind: 'text',
          name: 'app.ts',
          size: 20,
          content: 'export const x = 1;\\n',
          truncated: false,
          hash: 'h1',
        });
      }
    }
    return true;
  },
};

const initialLayout = {
  version: 1,
  workspaceId: '${WS_ACTIVE}',
  focusedPaneId: 'pane-1',
  maximizedPaneId: null,
  updatedAt: now,
  tree: {
    type: 'split',
    id: 'split-1',
    direction: 'row',
    ratio: 0.5,
    first: { type: 'pane', id: 'pane-1', tabIds: ['${WEB_CHATGPT}', '${EDITOR_TAB}'], selectedTabId: '${WEB_CHATGPT}' },
    second: { type: 'pane', id: 'pane-2', tabIds: ['${TERM_TAB}', '${WEB_OTHER}'], selectedTabId: '${TERM_TAB}' },
  },
};

function Harness() {
  const [sessions, setSessions] = useState([
    {
      id: 's-term', workspaceId: '${WS_ACTIVE}', kind: 'terminal', profileId: null,
      terminalId: 'term-1', lifecycle: 'running', activity: 'idle', exitCode: null,
      nativeSessionId: null, selectedModel: null, selectedEffort: null,
      createdAt: now, updatedAt: now, startedAt: now, stoppedAt: null,
      tab: { id: '${TERM_TAB}', order: 2, selected: false, current: true, closedAt: null, name: 'Shell', terminalNumber: 1 },
    },
  ]);
  const [webTabs, setWebTabs] = useState([
    {
      id: '${WEB_CHATGPT}', workspaceId: '${WS_ACTIVE}', kind: 'web', title: 'ChatGPT',
      url: 'https://chatgpt.com/', provider: 'chatgpt', order: 0, selected: true,
      closedAt: null, createdAt: now, updatedAt: now, runtimeState: 'client-managed', targetRef: null, cleanupRequired: false,
    },
    {
      id: '${WEB_OTHER}', workspaceId: '${WS_ACTIVE}', kind: 'web', title: 'Local App',
      url: 'http://127.0.0.1:4173/', provider: 'other', order: 3, selected: false,
      closedAt: null, createdAt: now, updatedAt: now, runtimeState: 'client-managed', targetRef: null, cleanupRequired: false,
    },
    {
      id: '${WEB_HIDDEN}', workspaceId: '${WS_HIDDEN}', kind: 'web', title: 'Hidden Page',
      url: 'https://github.com/openai', provider: 'github', order: 0, selected: true,
      closedAt: null, createdAt: now, updatedAt: now, runtimeState: 'client-managed', targetRef: null, cleanupRequired: false,
    },
  ]);
  const [editorTabs, setEditorTabs] = useState([
    { id: '${EDITOR_TAB}', workspaceId: '${WS_ACTIVE}', kind: 'editor', filePath: 'app.ts', title: 'app.ts', order: 1, selected: false, createdAt: now, updatedAt: now, closedAt: null },
  ]);

  const request = async (message) => {
    window.wsRequests.push(message);
    return {};
  };

  return React.createElement(React.Fragment, null,
    React.createElement('div', { className: 'agency-workspace-slot' },
      React.createElement(WorkspaceView, {
        workspace: wsActive, activeWorkspace: true, profiles: [], sessions, webTabs, editorTabs,
        connection, request, online: true, onDone() {},
        savedLayout: initialLayout, onSaveLayout: async () => {},
      }),
    ),
    React.createElement('div', { className: 'agency-workspace-slot', hidden: true },
      React.createElement(WorkspaceView, {
        workspace: wsHidden, activeWorkspace: false, profiles: [], sessions: [], webTabs, editorTabs: [],
        connection, request, online: true, onDone() {},
      }),
    ),
  );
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

test('browser refresh shortcuts reload and hard-reload only active browser tab across split panes without affecting terminal/editor/Workbench', { timeout: 60000 }, async (t) => {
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
      .wb-browser-pane,.wb-browser-viewer{flex:1;display:flex;flex-direction:column;min-height:0}
    </style></head><body><div id="root"></div><script type="module" src="/bundle.js"></script></body></html>`);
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
  await page.getByRole('tab', { name: /ChatGPT/ }).waitFor();

  const browserActions = () => page.evaluate(() =>
    window.desktopCommands.filter((c) => c.type === 'browser-action').map((c) => [c.id, c.action]),
  );
  const clearCommands = () => page.evaluate(() => { window.desktopCommands = []; });

  // 1. Focus Pane 1 ChatGPT tab and test all 4 shortcuts -> reload once each, targeted to WEB_CHATGPT only
  await clearCommands();
  await page.getByRole('tab', { name: /ChatGPT/ }).click();
  await page.keyboard.press('F5');
  await page.keyboard.press('Control+r');
  await page.keyboard.press('Control+F5');
  await page.keyboard.press('Control+Shift+r');
  assert.deepEqual(await browserActions(), [
    [WEB_CHATGPT, 'reload'],
    [WEB_CHATGPT, 'reload'],
    [WEB_CHATGPT, 'reload-ignoring-cache'],
    [WEB_CHATGPT, 'reload-ignoring-cache'],
  ]);

  // 2. Focus Pane 2 Local App ('other' provider) -> shortcuts target WEB_OTHER cleanly
  await clearCommands();
  await page.getByRole('tab', { name: /Local App/ }).click();
  await page.keyboard.press('F5');
  await page.keyboard.press('Control+Shift+r');
  assert.deepEqual(await browserActions(), [
    [WEB_OTHER, 'reload'],
    [WEB_OTHER, 'reload-ignoring-cache'],
  ]);

  // 3. Simulated error state on active browser tab recovers via F5 ('open' command + clears error alert)
  await clearCommands();
  await page.evaluate((id) => window.emitBridge({ type: 'error', id, message: 'Network interrupted' }), WEB_OTHER);
  await page.getByRole('alert').waitFor();
  await page.keyboard.press('F5');
  await page.getByRole('alert').waitFor({ state: 'detached' });
  const opens = await page.evaluate(() => window.desktopCommands.filter((c) => c.type === 'open').map((c) => c.id));
  assert.deepEqual(opens, [WEB_OTHER]);

  // 4. Switch Pane 2 to Terminal -> F5, Ctrl+R, Ctrl+F5, Ctrl+Shift+R must NOT reload any browser tab; Ctrl+R reaches PTY
  await clearCommands();
  await page.getByRole('tab', { name: /Shell/ }).click();
  await page.locator('.xterm-helper-textarea').focus();
  await page.keyboard.press('F5');
  await page.keyboard.press('Control+r');
  await page.keyboard.press('Control+F5');
  await page.keyboard.press('Control+Shift+r');
  assert.deepEqual(await browserActions(), []);
  assert.equal(
    await page.evaluate(() => window.terminalInputs.some((m) => m.terminalId === 'term-1' && m.data === '\x12')),
    true,
    'Ctrl+R must reach the active terminal PTY intact',
  );

  // 5. Switch Pane 1 to Editor -> refresh shortcuts must NOT reload any browser tab
  await clearCommands();
  await page.getByRole('tab', { name: /app\.ts/ }).click();
  await page.keyboard.press('F5');
  await page.keyboard.press('Control+r');
  await page.keyboard.press('Control+F5');
  await page.keyboard.press('Control+Shift+r');
  assert.deepEqual(await browserActions(), []);

  // 6. Focus back on Pane 1 ChatGPT, open a menu or AltGr combo -> blocked cleanly
  await page.getByRole('tab', { name: /ChatGPT/ }).click();
  await clearCommands();
  await page.keyboard.press('Control+Alt+r');
  assert.deepEqual(await browserActions(), []);

  await page.locator('.wb-split-pane').first().getByRole('button', { name: 'Pane actions' }).click();
  await page.locator('[role="menu"]').waitFor();
  await page.keyboard.press('F5');
  await page.keyboard.press('Control+r');
  assert.deepEqual(await browserActions(), []);
  await page.keyboard.press('Escape');

  // 7. Verify hidden workspace browser tab was never targeted and Workbench never reloaded
  assert.equal(
    await page.evaluate((hiddenId) => window.desktopCommands.some((c) => c.id === hiddenId), WEB_HIDDEN),
    false,
  );
  assert.equal(await page.evaluate(() => window.pageUnloaded), false);
  assert.deepEqual(errors, []);
});
