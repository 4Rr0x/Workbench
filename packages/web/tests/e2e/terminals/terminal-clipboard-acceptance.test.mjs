// Terminal selection and clipboard acceptance tests in real browser environment.
// Run: node --test packages/web/tests/e2e/terminals/terminal-clipboard-acceptance.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { WEB_ROOT } from '../../helpers/paths.mjs';

const webRoot = WEB_ROOT;

const tabA = '11111111-1111-4111-8111-111111111111';
const tabB = '22222222-2222-4222-8222-222222222222';

const fixture = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Terminal } from '@xterm/xterm';
import { WorkspaceView } from './src/features/workspaces/WorkspaceView.tsx';
import xtermCss from '@xterm/xterm/css/xterm.css';
import { setTerminalCtrlAPassthrough } from './src/features/terminals/terminal-shortcut-preference.ts';
const styles = document.createElement('style');
styles.textContent = xtermCss;
document.head.append(styles);
window.setPassthrough = setTerminalCtrlAPassthrough;

const opened = [];
const origOpen = Terminal.prototype.open;
Terminal.prototype.open = function (element) {
  this.__n = opened.length;
  opened.push(this);
  window.terminals = opened;
  return origOpen.call(this, element);
};

window.clipboardStore = '';
window.clipboardCalls = [];
window.sent = [];

// Mock desktop bridge
window.workbench = {
  command: async (cmd) => {
    window.clipboardCalls.push(cmd);
    if (cmd.type === 'write-clipboard-text') {
      if (window.delayWrite) await new Promise(resolve => { window.finishWrite = resolve; });
      if (window.failWrites) return { ok: false };
      window.clipboardStore = cmd.text;
      return { ok: true };
    }
    if (cmd.type === 'read-clipboard-text') {
      return { ok: true, text: window.clipboardStore };
    }
    return { ok: true };
  },
  subscribe: () => () => {},
};

const ws = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const now = new Date().toISOString();
const workspace = { id: ws, projectId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Terminal Workspace', status: 'active', cwd: '/fixture', createdAt: now, updatedAt: now };

function session(id, tabId, name, terminalId, kind, order, selected) {
  return {
    id, workspaceId: ws, kind, profileId: kind === 'agent' ? 'codex-a' : null,
    terminalId, lifecycle: 'running', activity: 'idle', exitCode: null,
    nativeSessionId: null, selectedModel: null, selectedEffort: null,
    createdAt: now, updatedAt: now, startedAt: now, stoppedAt: null,
    tab: { id: tabId, order, selected, current: true, closedAt: null, name, terminalNumber: order + 1 },
  };
}

const listeners = new Set();
const statusListeners = new Set();
const connection = {
  getStatus: () => 'open',
  onStatus(fn) { statusListeners.add(fn); return () => statusListeners.delete(fn); },
  isRemoteClient: () => Boolean(window.remoteClipboard),
  onReopen: () => () => {},
  onMessage(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  send(message) { window.sent.push(message); return true; },
  sendImmediate(message) {
    window.sent.push(message);
    if (message.type === 'terminal.history.page' && message.copy) {
      const respond = () => {
        const { terminalId, requestId, copy } = message;
        const { pages = [[]], prunedLines = 0 } = window.histories?.[terminalId] || {};
        const n = copy === 'start' ? 0 : copy.nextLine;
        window.emit({ type: 'terminal.history.data', requestId, terminalId, page: 0, pageSize: 1000,
          lines: pages[n], totalLines: pages.flat().length, totalPages: 0, prunedLines,
          hasMore: n + 1 < pages.length, copy: { token: terminalId, nextLine: n + 1 } });
      };
      if (window.holdHistory) window.replyHistory = respond;
      else queueMicrotask(respond);
    }
    return true;
  },
};
window.status = status => { for (const fn of statusListeners) fn(status); };
window.emit = (message) => { for (const fn of listeners) fn(message); };

function Harness() {
  const [sessions, setSessions] = useState([
    session('s-a', '${tabA}', 'Shell A', 'term-a', 'terminal', 0, true),
    session('s-b', '${tabB}', 'Codex CLI B', 'term-b', 'agent', 1, false),
  ]);
  const request = async (message) => {
    window.sent.push(message);
    if (message.type === 'agency.tab.action' && message.action === 'select') {
      setSessions((prev) => prev.map((row) => ({ ...row, tab: { ...row.tab, selected: row.tab.id === message.tabId } })));
    }
    return {};
  };
  return React.createElement(WorkspaceView, {
    workspace, profiles: [], sessions, webTabs: [], connection, request,
    online: true, onDone() {}, onSaveLayout: async () => {},
  });
}
createRoot(document.getElementById('root')).render(React.createElement(Harness));
`;

function browserExecutable() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE) return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
  for (const bin of ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser']) {
    if (existsSync(bin)) return bin;
  }
  if (existsSync(chromium.executablePath())) return chromium.executablePath();
  const cache = homedir() + '/.cache/ms-playwright';
  for (const folder of existsSync(cache) ? readdirSync(cache).filter((name) => name.startsWith('chromium_headless_shell-')).sort().reverse() : []) {
    const path = cache + '/' + folder + '/chrome-headless-shell-linux64/chrome-headless-shell';
    if (existsSync(path)) return path;
  }
  return undefined;
}

test('terminal selection and clipboard acceptance: real drags, retained copy, lifecycle and shortcuts', { timeout: 120000 }, async (t) => {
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
    jsx: 'automatic',
    loader: { '.css': 'text' },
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
      .wb-session-pane{display:flex;flex:1;flex-direction:column;min-height:0;position:relative}
      .agency-agent-body{flex:1;position:relative;min-height:0}
      .agency-xterm-host,.terminal-surface{position:absolute;inset:0}
      .wb-context-menu{position:fixed;z-index:9999;background:#1e1e1e;border:1px solid #444;padding:4px}
      .wb-context-menu button{display:block;width:100%;text-align:left;background:none;border:none;color:white;padding:4px 8px;cursor:pointer}
      .wb-context-menu button:disabled{color:#666;cursor:default}
      .wb-pane-feedback{position:absolute;bottom:20px;right:20px;background:#333;color:white;padding:6px 12px;border-radius:4px;z-index:1000}
    </style></head><body><input id="other-input" value="unrelated text"><div id="root"></div><script type="module" src="/bundle.js"></script></body></html>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ headless: true, executablePath });
  t.after(async () => {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  });

  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  await page.goto('http://127.0.0.1:' + server.address().port);
  // Warm set (WB-05): only the selected tab mounts on load; visit the other one so both
  // terminals exist, then come back to the first.
  await page.waitForFunction(() => window.terminals?.length === 1);
  await page.locator('[role="tab"]').nth(1).click();
  await page.waitForFunction(() => window.terminals?.length === 2);
  await page.locator('[role="tab"]').nth(0).click();


  const screen = () => page.locator('.wb-session-pane:not([hidden]) .xterm-screen');
  const menu = page.getByRole('menu', { name: 'Copy' });
  const copy = menu.getByRole('menuitem', { name: 'Copy', exact: true });
  const copyAll = menu.getByRole('menuitem', { name: 'Copy all' });
  const feedback = page.locator('.wb-session-pane:not([hidden]) .wb-pane-feedback');
  const clip = () => page.evaluate(() => window.clipboardStore);
  const selection = (index = 0) => page.evaluate(n => window.terminals[n].getSelection(), index);
  const write = (index, data) => page.evaluate(({ index, data }) => new Promise(resolve => {
    window.terminals[index].write(data, resolve);
  }), { index, data });
  const assertClip = async text => {
    await page.waitForFunction(text => window.clipboardStore === text, text);
    assert.equal(await clip(), text);
  };
  const drag = async (index, row, start, end, shift = false) => {
    const box = await screen().boundingBox();
    const { cols, rows } = await page.evaluate(n => ({ cols: window.terminals[n].cols, rows: window.terminals[n].rows }), index);
    const x = col => box.x + (col + 0.15) * box.width / cols;
    const y = box.y + (row + 0.5) * box.height / rows;
    if (shift) await page.keyboard.down('Shift');
    await page.mouse.move(x(start), y);
    await page.mouse.down();
    await page.mouse.move(x(end), y, { steps: 8 });
    await page.mouse.up();
    if (shift) await page.keyboard.up('Shift');
    return selection(index);
  };
  const openMenu = () => screen().click({ button: 'right', position: { x: 160, y: 12 } });

  await write(0, 'Manual selection fixture\r\nSecond selected line\r\n');
  await openMenu();
  assert.equal(await menu.getByRole('menuitem').count(), 2);
  assert.equal(await copy.isDisabled(), true);
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'hidden' });

  const first = await drag(0, 0, 0, 16);
  assert.equal(first, 'Manual selection');
  await openMenu();
  assert.equal(await selection(), first);
  await copy.click();
  await assertClip(first);
  assert.equal(await selection(), '');

  const second = await drag(0, 1, 0, 15);
  assert.equal(second, 'Second selected');
  await page.evaluate(() => {
    window.failWrites = true;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true, value: { writeText: async () => { throw new Error('Clipboard denied'); } },
    });
  });
  await page.keyboard.press('Control+Shift+c');
  await page.waitForFunction(() => document.querySelector('.wb-pane-feedback-error'));
  assert.equal(await selection(), second);
  assert.equal(await clip(), first);
  await page.evaluate(() => { delete navigator.clipboard; window.failWrites = false; window.delayWrite = true; });
  await page.keyboard.press('Control+Shift+c');
  await page.waitForFunction(() => window.finishWrite);
  const newer = await drag(0, 0, 7, 16);
  await write(0, 'Streaming output\r\n');
  await page.evaluate(() => { window.delayWrite = false; window.finishWrite(); });
  await assertClip(second);
  assert.equal(await selection(), newer, 'Late success must preserve newer selection');

  await page.evaluate(() => {
    window.histories = {
      'term-a': { pages: [['Older than the renderer\r', 'identical', 'identical'], ['  indent  世界 🚀\r', 'Current output']] },
      'term-b': { pages: [['\x1b[?1049h\x1b[HAlternate response\r']], prunedLines: 8 },
    };
    window.sent = [];
  });
  await page.evaluate(() => {
    window.emit({ type: 'terminal.replay', terminalId: 'term-a', reset: true,
      data: 'Manual selection fixture\r\nREPLAY_ONLY_MARKER\r\n' });
    window.emit({ type: 'terminal.output', terminalId: 'term-a', data: 'LIVE_ONLY_MARKER\r\n' });
  });
  await page.waitForFunction(() => {
    const buffer = window.terminals[0].buffer.active;
    return buffer.getLine(1)?.translateToString(true) === 'REPLAY_ONLY_MARKER' &&
      buffer.getLine(2)?.translateToString(true) === 'LIVE_ONLY_MARKER';
  });
  const archive = 'Older than the renderer\nidentical\nidentical\n  indent  世界 🚀\nCurrent output';
  await page.keyboard.press('Control+a');
  assert.ok((await selection()).includes('Manual selection'));
  await page.keyboard.press('Control+Shift+c');
  await assertClip(archive);
  await feedback.filter({ hasText: 'Screen-only output may be missing.' }).waitFor({ timeout: 3000 });
  assert.equal(await selection(), '');
  await page.evaluate(() => { window.clipboardStore = 'before menu copy'; });
  await openMenu();
  await copyAll.click();
  await page.waitForFunction(() => window.clipboardCalls.filter(c => c.text?.startsWith('Older')).length === 2);
  await assertClip(archive);
  assert.equal(await page.evaluate(() => window.sent.some(m => m.type === 'input')), false);

  await page.evaluate(() => window.setPassthrough(true));
  await page.keyboard.press('Control+a');
  await page.waitForFunction(() => window.sent.some(m => m.type === 'input' && m.data === '\x01'));
  assert.equal(await selection(), '');
  await page.keyboard.press('Control+Shift+a');
  assert.ok((await selection()).includes('Manual selection'));
  await page.keyboard.press('Escape');
  await page.locator('#other-input').focus();
  await page.keyboard.press('Control+a');
  assert.equal(await page.locator('#other-input').evaluate(el => el.selectionEnd - el.selectionStart), 14);
  assert.equal(await selection(), '');

  // The remote path writes through Chromium's clipboard with a delayed page response.
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.evaluate(() => { window.remoteClipboard = true; window.holdHistory = true; });
  await openMenu();
  await copyAll.click();
  await page.waitForFunction(() => window.replyHistory);
  await page.evaluate(() => {
    window.holdHistory = false;
    window.replyHistory();
    window.replyHistory = null;
  });
  await page.waitForFunction(async text => await navigator.clipboard.readText() === text, archive);
  await page.evaluate(() => { window.remoteClipboard = false; window.holdHistory = true; });
  await openMenu();
  await copyAll.click();
  await page.waitForFunction(() => window.replyHistory);
  await page.getByRole('tab', { name: /Codex CLI B/i }).click();
  await page.evaluate(() => { window.holdHistory = false; window.replyHistory(); window.replyHistory = null; });
  assert.equal(await selection(0), '');
  assert.equal(await clip(), archive, 'A stale reply after switching terminals leaves clipboard intact');
  await write(1, '\x1b[?1049h\x1b[?1002h\x1b[?1006h\x1b[7mAlternate response\x1b[0m');
  assert.equal(await drag(1, 0, 0, 18), '', 'Plain mouse gestures remain available to the application');
  await openMenu();
  assert.equal(await copy.isDisabled(), true);
  assert.match(await menu.getAttribute('aria-description') ?? '', /Hold Shift/);
  await page.keyboard.press('Control+Shift+c');
  await page.waitForFunction(() => document.querySelector('.wb-pane-feedback')?.textContent.includes('Hold Shift'));
  const alt = await drag(1, 0, 0, 18, true);
  assert.equal(alt, 'Alternate response');
  await page.keyboard.press('Control+Shift+c');
  await assertClip(alt);

  await page.evaluate(() => { window.clipboardStore = 'preexisting'; window.sent = []; });
  await openMenu();
  await copyAll.click();
  await assertClip(alt);
  assert.match(await feedback.innerText(), /history is missing.*transcript/);
  assert.equal(await page.evaluate(() => window.sent.some(m => m.type === 'input')), false);

  await drag(1, 0, 0, 10, true);
  await page.keyboard.press('Control+c');
  await page.waitForFunction(() => window.sent.some(m => m.type === 'input' && m.data === '\x03'));
  await page.evaluate(() => { window.clipboardStore = 'pasted command line 42'; });
  await page.keyboard.press('Control+Shift+v');
  await page.waitForFunction(() => window.sent.filter(m => m.type === 'input' && m.data === 'pasted command line 42').length === 1);
  await page.keyboard.press('Control+Shift+a');
  assert.ok((await selection(1)).includes(alt));
  await page.evaluate(() => window.emit({ type: 'terminal.history.revoked', terminalId: 'term-b' }));
  assert.equal(await selection(1), '');
  await page.keyboard.press('Shift+F10');
  await menu.waitFor();
  assert.equal(await copy.isDisabled(), true);
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'hidden' });
  await page.keyboard.press('Control+Shift+f');
  await page.locator('.wb-terminal-search-input').waitFor();
  // Bounded responses near the native character limit. Keep the fixture's
  // clipboard payload in the browser so measuring doesn't serialize it to Node.
  await page.keyboard.press('Escape');
  await page.getByRole('tab', { name: /Shell A/i }).click();
  const cdp = await page.context().newCDPSession(page);
  await page.evaluate(() => {
    window.clipboardCalls = [];
    window.histories['term-a'].pages = [
      ...Array.from({ length: 24 }, () => ['x'.repeat(999999)]),
      ['x'.repeat(1000000)],
    ];
    window.longCopyStats = { last: performance.now(), maxFrameMs: 0 };
    const sample = time => {
      const stats = window.longCopyStats;
      stats.maxFrameMs = Math.max(stats.maxFrameMs, time - stats.last);
      stats.last = time;
      if (!stats.done) requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
  const before = await cdp.send('Runtime.getHeapUsage');
  let started = performance.now();
  await openMenu();
  await copyAll.click();
  await page.waitForFunction(() => window.clipboardStore.length === 25_000_000);
  const acceptedMs = performance.now() - started;
  const after = await cdp.send('Runtime.getHeapUsage');

  await page.evaluate(() => {
    window.clipboardStore = 'prior clipboard';
    window.histories['term-a'].pages.push(['x']);
    window.clipboardCalls = [];
  });
  started = performance.now();
  await openMenu();
  await copyAll.click();
  await page.waitForFunction(() => document.querySelector('.wb-pane-feedback-error')?.textContent.includes('25 million'));
  assert.equal(await clip(), 'prior clipboard');
  assert.equal(await page.evaluate(() => window.clipboardCalls.length), 0);
  const maxFrameMs = await page.evaluate(() => {
    window.longCopyStats.done = true;
    return window.longCopyStats.maxFrameMs;
  });
  console.log('clipboard limit fixture', {
    acceptedMs: Math.round(acceptedMs), rejectedMs: Math.round(performance.now() - started),
    heapDeltaBytes: after.usedSize - before.usedSize, maxFrameMs: Math.round(maxFrameMs),
  });

  // Test OSC 52 clipboard sequence (BEL & ST terminated, UTF-8) + inactive-tab / query / malformed / replay guards
  await page.getByRole('tab', { name: /Codex CLI B/i }).click();
  // Earlier test emitted terminal.history.revoked on term-b; simulate a fresh server replay confirming reattach.
  await page.evaluate(() => {
    window.emit({ type: 'terminal.replay', terminalId: 'term-b', data: '', offset: 0, reset: false });
  });
  const agyPayload = 'AGY summary · 🚀\n```ts\nconst ok = true;\n```';
  const agyB64 = Buffer.from(agyPayload, 'utf8').toString('base64');
  // Inactive background tab (term-a while term-b is active) must not clobber clipboard
  await page.evaluate((b64) => {
    window.clipboardStore = '';
    window.clipboardCalls = [];
    window.emit({
      type: 'terminal.output',
      terminalId: 'term-a',
      data: '\x1b]52;c;' + b64 + '\x07',
    });
  }, agyB64);
  await page.waitForTimeout(80);
  assert.equal(await page.evaluate(() => window.clipboardStore), '', 'inactive background terminal must not overwrite clipboard');

  await page.evaluate((b64) => {
    window.emit({
      type: 'terminal.output',
      terminalId: 'term-b',
      data: '\x1b]52;c;' + b64 + '\x07',
    });
  }, agyB64);
  await page.waitForFunction(() => window.clipboardStore.includes('AGY summary'));
  assert.equal(await page.evaluate(() => window.clipboardStore), agyPayload);
  await page.locator('.wb-session-pane:not([hidden]) .wb-pane-feedback').waitFor({ state: 'visible' });

  // ST terminator (\x1b\\) and primary+clipboard target ('cp;')
  const agyPayload2 = 'Second copy · 日本語';
  const agyB64_2 = Buffer.from(agyPayload2, 'utf8').toString('base64');
  await page.evaluate((b64) => {
    window.emit({
      type: 'terminal.output',
      terminalId: 'term-b',
      data: '\x1b]52;cp;' + b64 + '\x1b\\',
    });
  }, agyB64_2);
  await page.waitForFunction(() => window.clipboardStore.includes('Second copy'));
  assert.equal(await page.evaluate(() => window.clipboardStore), agyPayload2);

  // Query ('?'), malformed base64, invalid UTF-8, bad padding, incremental replay, dangling replay->live OSC, and revoked attachment must NOT overwrite clipboard
  await page.evaluate(() => {
    window.emit({ type: 'terminal.output', terminalId: 'term-b', data: '\x1b]52;c;?\x07' });
    window.emit({ type: 'terminal.output', terminalId: 'term-b', data: '\x1b]52;c;***not-base64***\x07' });
    window.emit({ type: 'terminal.output', terminalId: 'term-b', data: '\x1b]52;c;SG=sbG8=\x07' });
    window.emit({ type: 'terminal.output', terminalId: 'term-b', data: '\x1b]52;c;' + btoa(String.fromCharCode(0xff, 0xfe)) + '\x07' });
    window.emit({
      type: 'terminal.replay',
      terminalId: 'term-b',
      data: '\x1b]52;c;' + btoa('stale replay clipboard') + '\x07',
      offset: 10000,
      reset: true,
    });
    window.emit({
      type: 'terminal.replay',
      terminalId: 'term-b',
      data: '\x1b]52;c;' + btoa('incremental replay clipboard') + '\x07',
      offset: 10100,
      reset: false,
    });
    window.emit({
      type: 'terminal.replay',
      terminalId: 'term-b',
      data: '\x1b]52;c;' + btoa('dangling replay osc'),
      offset: 10200,
      reset: false,
    });
    window.emit({
      type: 'terminal.output',
      terminalId: 'term-b',
      data: '\x07',
      offset: 10201,
    });
  });
  await page.waitForTimeout(80);
  assert.equal(await page.evaluate(() => window.clipboardStore), agyPayload2);

  // Unfocused overlay/input suppresses OSC 52, and revoked attachment suppresses OSC 52
  await page.evaluate(() => {
    const blocker = document.createElement('div');
    blocker.className = 'wb-browser-dest-picker';
    blocker.id = 'test-picker-blocker';
    document.body.appendChild(blocker);
    window.emit({
      type: 'terminal.output',
      terminalId: 'term-b',
      data: '\x1b]52;c;' + btoa('blocked by picker') + '\x07',
      offset: 10300,
    });
    blocker.remove();
    window.emit({ type: 'terminal.history.revoked', terminalId: 'term-b' });
    window.emit({
      type: 'terminal.output',
      terminalId: 'term-b',
      data: '\x1b]52;c;' + btoa('after attachment revoked') + '\x07',
      offset: 10400,
    });
  });
  await page.waitForTimeout(80);
  assert.equal(await page.evaluate(() => window.clipboardStore), agyPayload2);

});
