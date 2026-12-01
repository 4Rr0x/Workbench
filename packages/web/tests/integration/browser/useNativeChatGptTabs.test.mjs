import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { WEB_ROOT } from '../../helpers/paths.mjs';

const fixture = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { useNativeBrowserTabs } from './src/features/browser/useNativeBrowserTabs.ts';

window.ipcCommands = [];
window.navigateRequests = [];
window.failFilter = null;
window.navigateFailFilter = null;

window.workbench = {
  command(cmd) {
    if (window.failFilter && window.failFilter(cmd)) {
      return Promise.reject(new Error('Simulated bridge error: ' + cmd.type));
    }
    window.ipcCommands.push(JSON.parse(JSON.stringify(cmd)));
    return Promise.resolve({ ok: true });
  },
  subscribe(cb) {
    window.onBridgeState = cb;
    return () => {};
  },
};

function TestHarness() {
  const [tabs, setTabs] = useState([]);
  const [synchronized, setSynchronized] = useState(false);

  window.setTabs = (next) => setTabs(next);
  window.setSynchronized = (next) => setSynchronized(next);

  const mockRequest = (payload) => {
    window.navigateRequests.push(payload);
    if (window.navigateFailFilter && window.navigateFailFilter(payload)) {
      return Promise.reject(new Error('Simulated backend error: ' + payload.type));
    }
    return Promise.resolve({ ok: true });
  };

  useNativeBrowserTabs(tabs, synchronized, mockRequest);
  return React.createElement('div', { id: 'test-root' }, 'ready');
}

const root = createRoot(document.getElementById('root'));
root.render(React.createElement(TestHarness));
`;
const webRoot = WEB_ROOT;

function browserExecutable() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE) return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
  if (existsSync(chromium.executablePath())) return chromium.executablePath();
  const cache = homedir() + '/.cache/ms-playwright';
  for (const folder of existsSync(cache) ? readdirSync(cache).filter((name) => name.startsWith('chromium_headless_shell-')).sort().reverse() : []) {
    const path = cache + '/' + folder + '/chrome-headless-shell-linux64/chrome-headless-shell';
    if (existsSync(path)) return path;
  }
  for (const bin of ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser']) {
    if (existsSync(bin)) return bin;
  }
  return undefined;
}

test('useNativeBrowserTabs eliminates redundant update and retain IPC', { timeout: 60000 }, async (t) => {
  const executablePath = browserExecutable();
  if (!executablePath) {
    t.skip('Chromium is not installed; set PLAYWRIGHT_CHROMIUM_EXECUTABLE');
    return;
  }

  const bundle = await build({
    stdin: { contents: fixture, loader: 'tsx', resolveDir: webRoot },
    bundle: true,
    write: false,
    format: 'esm',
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
    res.end('<!doctype html><html><body><div id="root"></div><script type="module" src="/bundle.js"></script></body></html>');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ headless: true, executablePath });
  t.after(async () => {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  });

  const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await page.goto('http://127.0.0.1:' + server.address().port);
  await page.waitForFunction(() => typeof window.setTabs === 'function');

  // Step 1: Initial mount with 2 tabs while synchronized=true
  await page.evaluate(() => {
    window.ipcCommands = [];
    window.setTabs([
      { id: 'tab-1', workspaceId: 'ws-1', url: 'https://chatgpt.com/', title: 'ChatGPT Tab 1', runtimeState: 'client-managed', closedAt: null },
      { id: 'tab-2', workspaceId: 'ws-1', url: 'https://www.perplexity.ai/', title: 'Perplexity Tab 2', runtimeState: 'client-managed', closedAt: null },
    ]);
    window.setSynchronized(true);
  });

  await page.waitForFunction(() => window.ipcCommands.length === 3);
  let commands = await page.evaluate(() => window.ipcCommands);
  assert.equal(commands.length, 3, 'initial synchronization sends 2 updates and 1 retain');
  assert.equal(commands[0].type, 'update');
  assert.equal(commands[0].id, 'tab-1');
  assert.equal(commands[0].provider, 'chatgpt');
  assert.equal(commands[1].type, 'update');
  assert.equal(commands[1].id, 'tab-2');
  assert.equal(commands[1].provider, 'perplexity');
  assert.equal(commands[2].type, 'retain');
  assert.deepEqual(commands[2].ids.sort(), ['tab-1', 'tab-2']);

  // Step 2: Tab array reference changes due to title or metadata change (zero navigation changes)
  await page.evaluate(() => {
    window.ipcCommands = [];
    window.setTabs([
      { id: 'tab-1', workspaceId: 'ws-1', url: 'https://chatgpt.com/', title: 'Updated Title 1', runtimeState: 'client-managed', closedAt: null },
      { id: 'tab-2', workspaceId: 'ws-1', url: 'https://www.perplexity.ai/', title: 'Updated Title 2', runtimeState: 'client-managed', closedAt: null },
    ]);
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  commands = await page.evaluate(() => window.ipcCommands);
  assert.equal(commands.length, 0, 'metadata change produces ZERO redundant IPC commands');

  // Step 3: Navigation on tab-1
  await page.evaluate(() => {
    window.ipcCommands = [];
    window.setTabs([
      { id: 'tab-1', workspaceId: 'ws-1', url: 'https://chatgpt.com/g/g-abc', title: 'ChatGPT Custom', runtimeState: 'client-managed', closedAt: null },
      { id: 'tab-2', workspaceId: 'ws-1', url: 'https://www.perplexity.ai/', title: 'Updated Title 2', runtimeState: 'client-managed', closedAt: null },
    ]);
  });
  await page.waitForFunction(() => window.ipcCommands.length === 1);
  commands = await page.evaluate(() => window.ipcCommands);
  assert.equal(commands.length, 1, 'URL navigation sends only 1 update command and no redundant retain');
  assert.equal(commands[0].type, 'update');
  assert.equal(commands[0].id, 'tab-1');
  assert.equal(commands[0].url, 'https://chatgpt.com/g/g-abc');

  // Step 4: Adding a new tab (tab-3)
  await page.evaluate(() => {
    window.ipcCommands = [];
    window.setTabs([
      { id: 'tab-1', workspaceId: 'ws-1', url: 'https://chatgpt.com/g/g-abc', title: 'ChatGPT Custom', runtimeState: 'client-managed', closedAt: null },
      { id: 'tab-2', workspaceId: 'ws-1', url: 'https://www.perplexity.ai/', title: 'Updated Title 2', runtimeState: 'client-managed', closedAt: null },
      { id: 'tab-3', workspaceId: 'ws-1', url: 'https://chatgpt.com/', title: 'ChatGPT Tab 3', runtimeState: 'client-managed', closedAt: null },
    ]);
  });
  await page.waitForFunction(() => window.ipcCommands.length === 2);
  commands = await page.evaluate(() => window.ipcCommands);
  assert.equal(commands.length, 2, 'adding tab-3 sends 1 update for tab-3 and 1 retain');
  assert.equal(commands[0].type, 'update');
  assert.equal(commands[0].id, 'tab-3');
  assert.equal(commands[1].type, 'retain');
  assert.deepEqual(commands[1].ids.sort(), ['tab-1', 'tab-2', 'tab-3']);

  // Step 5: Closing tab-2
  await page.evaluate(() => {
    window.ipcCommands = [];
    window.setTabs([
      { id: 'tab-1', workspaceId: 'ws-1', url: 'https://chatgpt.com/g/g-abc', title: 'ChatGPT Custom', runtimeState: 'client-managed', closedAt: null },
      { id: 'tab-2', workspaceId: 'ws-1', url: 'https://www.perplexity.ai/', title: 'Updated Title 2', runtimeState: 'client-managed', closedAt: new Date().toISOString() },
      { id: 'tab-3', workspaceId: 'ws-1', url: 'https://chatgpt.com/', title: 'ChatGPT Tab 3', runtimeState: 'client-managed', closedAt: null },
    ]);
  });
  await page.waitForFunction(() => window.ipcCommands.length === 1);
  commands = await page.evaluate(() => window.ipcCommands);
  assert.equal(commands.length, 1, 'closing a tab sends only 1 retain command');
  assert.equal(commands[0].type, 'retain');
  assert.deepEqual(commands[0].ids.sort(), ['tab-1', 'tab-3']);

  // Step 6: Backend reconnect resynchronization
  await page.evaluate(() => {
    window.ipcCommands = [];
    window.setSynchronized(false);
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  await page.evaluate(() => {
    window.setSynchronized(true);
  });
  await page.waitForFunction(() => window.ipcCommands.length === 3);
  commands = await page.evaluate(() => window.ipcCommands);
  assert.equal(commands.length, 3, 'reconnect triggers clean resynchronization of all active tabs');
  assert.deepEqual(commands.map((c) => c.id).filter(Boolean).sort(), ['tab-1', 'tab-3']);

  // Step 7: Committed navigation pre-synchronization
  await page.evaluate(() => {
    window.ipcCommands = [];
    window.onBridgeState({ type: 'committed', id: 'tab-3', url: 'https://chatgpt.com/c/chat-session-xyz' });
  });
  await page.waitForFunction(() => window.navigateRequests.length === 1);
  const navigateRequests = await page.evaluate(() => window.navigateRequests);
  assert.equal(navigateRequests.length, 1);
  assert.equal(navigateRequests[0].tabId, 'tab-3');
  assert.equal(navigateRequests[0].url, 'https://chatgpt.com/c/chat-session-xyz');

  // When store updates with that committed URL, zero redundant IPC is sent
  await page.evaluate(() => {
    window.ipcCommands = [];
    window.setTabs([
      { id: 'tab-1', workspaceId: 'ws-1', url: 'https://chatgpt.com/g/g-abc', title: 'ChatGPT Custom', runtimeState: 'client-managed', closedAt: null },
      { id: 'tab-3', workspaceId: 'ws-1', url: 'https://chatgpt.com/c/chat-session-xyz', title: 'Committed Chat', runtimeState: 'client-managed', closedAt: null },
    ]);
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  commands = await page.evaluate(() => window.ipcCommands);
  assert.equal(commands.length, 0, 'committed URL update does not send redundant update IPC');

  assert.equal(errors.length, 0, 'no page errors during execution');
});

test('useNativeBrowserTabs preserves committed navigation until durable checkpoint acknowledgement', { timeout: 60000 }, async (t) => {
  const executablePath = browserExecutable();
  if (!executablePath) {
    t.skip('Chromium is not installed');
    return;
  }

  const bundle = await build({
    stdin: { contents: fixture, loader: 'tsx', resolveDir: webRoot },
    bundle: true,
    write: false,
    format: 'esm',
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
    res.end('<!doctype html><html><body><div id="root"></div><script type="module" src="/bundle.js"></script></body></html>');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ headless: true, executablePath });
  t.after(async () => {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  });

  const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
  await page.goto('http://127.0.0.1:' + server.address().port);
  await page.waitForFunction(() => typeof window.setTabs === 'function');

  // Test Case A: Bridge update fails initially, retries automatically after recovery
  let failAttempts = 2;
  await page.evaluate(() => {
    window.ipcCommands = [];
    window.failFilter = (cmd) => {
      if (cmd.type === 'update' && cmd.id === 'tab-fail') {
        if (window.failCount === undefined) window.failCount = 0;
        window.failCount++;
        return window.failCount <= 2;
      }
      return false;
    };
    window.setTabs([
      { id: 'tab-fail', workspaceId: 'ws-1', url: 'https://chatgpt.com/', title: 'Failing Tab', runtimeState: 'client-managed', closedAt: null },
    ]);
    window.setSynchronized(true);
  });

  // Wait for retry to execute and succeed after the 2 failures
  await page.waitForFunction(() => window.ipcCommands.some((c) => c.type === 'update' && c.id === 'tab-fail'), { timeout: 10000 });
  let commands = await page.evaluate(() => window.ipcCommands);
  assert(commands.some((c) => c.type === 'update' && c.id === 'tab-fail'), 'update was retried and succeeded');

  // Test Case B: A failed durable checkpoint must not let a stale snapshot restore the old URL.
  await page.evaluate(() => {
    window.ipcCommands = [];
    window.navigateRequests = [];
    window.navigateFailFilter = () => true;
    window.onBridgeState({ type: 'committed', id: 'tab-fail', url: 'https://chatgpt.com/c/committed-nav' });
  });
  await page.waitForFunction(() => window.navigateRequests.length === 1);
  await page.evaluate(() => {
    window.ipcCommands = [];
    window.setTabs([
      { id: 'tab-fail', workspaceId: 'ws-1', url: 'https://chatgpt.com/', title: 'Stale snapshot', runtimeState: 'client-managed', closedAt: null },
    ]);
  });
  await page.waitForTimeout(50);
  commands = await page.evaluate(() => window.ipcCommands);
  assert(commands.every((c) => c.url !== 'https://chatgpt.com/'), 'stale store URL is never sent back to the desktop');

  // A newer committed page supersedes A while A has a retry pending.
  await page.evaluate(() => {
    window.navigateFailFilter = null;
    window.onBridgeState({ type: 'committed', id: 'tab-fail', url: 'https://chatgpt.com/c/newer-nav' });
  });
  await page.waitForFunction(() => window.navigateRequests.some(r => r.url.endsWith('/newer-nav')));
  const afterNewer = await page.evaluate(() => window.navigateRequests.length);
  await page.waitForTimeout(700);
  assert.equal(await page.evaluate(() => window.navigateRequests.length), afterNewer, 'superseded A retry cannot overwrite B');

  // Reconnect / retry completes checkpoint; pending committed URL remains desired until its snapshot arrives.
  await page.evaluate(() => { window.navigateFailFilter = null; });
  await page.waitForFunction(() => window.navigateRequests.length >= 2, { timeout: 10000 });
  await new Promise((resolve) => setTimeout(resolve, 50));
  await page.evaluate(() => {
    window.ipcCommands = [];
    window.setSynchronized(false);
  });
  await page.evaluate(() => window.setSynchronized(true));
  await new Promise((resolve) => setTimeout(resolve, 50));
  commands = await page.evaluate(() => window.ipcCommands);
  assert(commands.every((c) => c.url !== 'https://chatgpt.com/'), 'reconnect does not resurrect the obsolete checkpoint URL');
});

test('C-07: tab-shortcut and close-shortcut target focused .wb-pane-tabs strip', { timeout: 60000 }, async (t) => {
  const executablePath = browserExecutable();
  if (!executablePath) {
    t.skip('Chromium is not installed');
    return;
  }

  const bundle = await build({
    stdin: { contents: fixture, loader: 'tsx', resolveDir: webRoot },
    bundle: true,
    write: false,
    format: 'esm',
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
    res.end(`<!doctype html><html><body>
      <div class="agency-workspace-slot" hidden>
        <div class="wb-pane-header is-focused">
          <div class="wb-pane-tabs" role="tablist">
            <div class="wb-session-tab">
              <button type="button" role="tab" id="hidden-t1" aria-selected="true">Hidden 1</button>
              <button type="button" data-close="true" id="close-hidden-t1">x</button>
            </div>
          </div>
        </div>
      </div>
      <div class="agency-workspace-slot">
        <div class="wb-pane-header is-focused">
          <div class="wb-pane-tabs" role="tablist">
            <div class="wb-session-tab">
              <button type="button" role="tab" id="t1" aria-selected="true">Tab 1</button>
              <button type="button" data-close="true" id="close-t1">x</button>
            </div>
            <div class="wb-session-tab">
              <button type="button" role="tab" id="t2" aria-selected="false">Tab 2</button>
              <button type="button" data-close="true" id="close-t2">x</button>
            </div>
          </div>
        </div>
      </div>
      <div id="root"></div>
      <script type="module" src="/bundle.js"></script>
    </body></html>`);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ headless: true, executablePath });
  t.after(async () => {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  });

  const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
  await page.goto('http://127.0.0.1:' + server.address().port);
  await page.waitForFunction(() => typeof window.onBridgeState === 'function');

  await page.evaluate(() => {
    window.events = [];
    document.getElementById('t1').addEventListener('click', () => window.events.push('select-t1'));
    document.getElementById('t2').addEventListener('click', () => {
      window.events.push('select-t2');
      document.getElementById('t1').setAttribute('aria-selected', 'false');
      document.getElementById('t2').setAttribute('aria-selected', 'true');
    });
    document.getElementById('close-hidden-t1').addEventListener('click', () => window.events.push('close-hidden-t1'));
    document.getElementById('close-t2').addEventListener('click', () => window.events.push('close-t2'));

    window.onBridgeState({ type: 'tab-shortcut', direction: 1 });
    window.onBridgeState({ type: 'close-shortcut' });
    // Even if all visible slots become hidden (e.g. WorkspaceDoneView), hidden slots are never closed.
    document.querySelectorAll('.agency-workspace-slot').forEach((el) => el.setAttribute('hidden', ''));
    window.onBridgeState({ type: 'close-shortcut' });
  });

  const events = await page.evaluate(() => window.events);
  assert.deepEqual(events, ['select-t2', 'close-t2']);
});

// The checkpoint retry timer must never send an older URL after a newer commit.
