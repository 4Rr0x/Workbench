// Real MAW server, real bash/node/Codex PTYs, real Electron and production UI
// components. All state and credentials live in a disposable HOME/XDG tree.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { _electron as electron } from 'playwright';
import { DESKTOP_ROOT, REPO_ROOT } from '../../helpers/paths.mjs';
import { guardHomeProcessesOnExit, pidsWithHome, reapProcessesWithHome } from '../../helpers/owned-processes.mjs';

const here = DESKTOP_ROOT;
const repo = process.env.WORKBENCH_RENDERING_REPO || REPO_ROOT;
const evidence = path.resolve(process.env.WORKBENCH_RENDERING_EVIDENCE || path.join(tmpdir(), 'workbench-evidence', 'terminal-rendering'));
const baseline = process.env.WORKBENCH_RENDERING_BASELINE === '1';
const require = createRequire(import.meta.url);
const electronExecutable = process.env.WORKBENCH_ELECTRON_EXECUTABLE || (existsSync('/opt/workbench-electron/45.2.0/electron') ? '/opt/workbench-electron/45.2.0/electron' : require('electron'));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, label, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const result = await check(); if (result) return result; await delay(30); }
  throw Error('Timed out: ' + label);
}

test('terminal rendering, recovery, scrollbars and isolated Codex soak in Electron', { timeout: 240000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'maw-rendering-electron-'));
  const home = path.join(root, 'home'), config = path.join(root, 'config/workbench');
  // The Codex soak starts a managed `codex app-server` daemon that detaches
  // (setsid) from the PTY; it is owned by this fixture through its unique HOME.
  const releaseExitGuard = guardHomeProcessesOnExit(home);
  await Promise.all([mkdir(path.join(home, '.codex'), {recursive:true}), mkdir(config, { recursive: true }), mkdir(evidence, { recursive: true })]);
  const now = new Date().toISOString();
  const project = { id: randomUUID(), name: 'Rendering fixture', status: 'active', createdAt: now, updatedAt: now, archivedAt: null };
  const workspace = { id: randomUUID(), projectId: project.id, name: 'Rendering fixture', cwd: root, status: 'active', createdAt: now, updatedAt: now, doneAt: null, archivedAt: null };
  await writeFile(path.join(config, 'agency-state.json'), JSON.stringify({ version: 1, projects: [project], workspaces: [workspace] }));
  await writeFile(path.join(home, '.bashrc'), 'PS1="fixture$ "\n');
  const env = { ...process.env, HOME: home, SHELL: '/bin/bash', CODEX_HOME: path.join(home, '.codex'),
    XDG_CONFIG_HOME: path.dirname(config), XDG_DATA_HOME: path.join(root, 'data'), XDG_CACHE_HOME: path.join(root, 'cache'),
    XDG_STATE_HOME: path.join(root, 'state'), WORKBENCH_NO_OPEN: '1', WORKBENCH_NO_RESTORE: '1' };
  for (const key of Object.keys(env)) if (/^(WORKBENCH_|MAW_|WORKBENCH_PORT)|(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|SECRET)/.test(key)) delete env[key];
  env.WORKBENCH_NO_OPEN = '1';
  env.WORKBENCH_NO_RESTORE = '1';
  env.WORKBENCH_PERSISTENT_PTY = '0';
  env.WORKBENCH_RUNTIME_DIR = path.join(root, 'runtime');
  let serverLog = '', desktop, originalIndex, testFailed = false;
  const child = spawn(process.execPath, ['--import', path.join(repo, 'packages/server/node_modules/tsx/dist/loader.mjs'),
    path.join(repo, 'packages/server/src/index.ts'), '--prod'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', c => { serverLog = (serverLog + c).slice(-65536); });
  child.stderr.on('data', c => { serverLog = (serverLog + c).slice(-65536); });
  const result = { baseline, scenarios: {}, errors: [] };
  try {
    const address = await until(async () => {
      if (child.exitCode !== null) throw Error('Fixture backend exited: ' + serverLog);
      try { return JSON.parse(await readFile(path.join(env.WORKBENCH_RUNTIME_DIR, 'workbench-ready.json'), 'utf8')).url; }
      catch { return null; }
    }, 'backend startup');
    const fixture = `
import React, {useState} from 'react';
import {createRoot} from 'react-dom/client';
import {Terminal} from '@xterm/xterm';
import {AgentConnection} from './src/connection/connection.ts';
import {WorkspaceView} from './src/features/workspaces/WorkspaceView.tsx';
import './src/styles.css';
import '@xterm/xterm/css/xterm.css';
import './src/app/workbench.css';
const opened = []; const open = Terminal.prototype.open;
Terminal.prototype.open = function(el) { opened.push(this); return open.call(this, el); };
window.terminals = opened; window.messages = []; window.sent = []; window.sessions = [];
const connection = new AgentConnection(); window.connection = connection;
const send = connection.send.bind(connection);
connection.send = message => { window.sent.push(message); return send(message); };
const pending = new Map();
connection.onMessage(message => {
  window.messages.push(message);
  if (message.requestId && pending.has(message.requestId)) {
    const task = pending.get(message.requestId); pending.delete(message.requestId);
    message.type === 'agency.error' ? task.reject(Error(message.message)) : task.resolve(message);
  }
});
const request = message => new Promise((resolve,reject) => {
  const requestId = crypto.randomUUID(); pending.set(requestId, {resolve,reject});
  connection.send({...message, requestId});
});
window.request = request;
window.reconnect = () => connection.socket.close();
window.command = (index,data) => connection.send({type:'input', terminalId:window.sessions[index].terminalId, data});
window.term = index => {
  const tab = window.sessions[index].tab.id;
  return opened.findLast(t => t.element?.isConnected && t.element.closest('#pane-' + tab));
};
function App() {
  const [sessions,setSessions] = useState([]), [mounted,setMounted] = useState(true);
  window.mountWorkspace = setMounted;
  window.setSessions = next => { window.sessions = next; setSessions(next); };
  const act = async message => {
    const response = await request(message);
    if (response.type === 'agency.sessions.snapshot') window.setSessions(response.sessions);
    return response;
  };
  return mounted && <WorkspaceView workspace={${JSON.stringify(workspace)}} profiles={[]} sessions={sessions} webTabs={[]}
    connection={connection} request={act} sendImmediate={connection.sendImmediate.bind(connection)} online={true}
    onDone={()=>{}} onSaveLayout={async()=>{}}/>;
}
createRoot(document.getElementById('root')).render(<App/>);
connection.connect();
window.ready = async () => {
  const sessions = [];
  for (let i=0; i<2; i++) sessions.push((await request({type:'agency.session.create',workspaceId:'${workspace.id}',kind:'terminal',cols:100,rows:30,launchId:crypto.randomUUID()})).session);
  window.setSessions(sessions);
};
`;
    const outdir = path.join(repo, 'packages/web/dist');
    const bundle = await build({ stdin: { contents: fixture, loader: 'tsx', resolveDir: path.join(repo, 'packages/web') },
      bundle: true, write: false, format: 'esm', jsx: 'automatic', outdir, entryNames: 'rendering-fixture', logLevel: 'silent' });
    await mkdir(outdir, { recursive: true });
    for (const file of bundle.outputFiles) await writeFile(file.path, file.contents);
    originalIndex = await readFile(path.join(outdir, 'index.html'));
    await writeFile(path.join(outdir, 'index.html'), '<!doctype html><html><link rel="stylesheet" href="/rendering-fixture.css"><style>html,body,#root{height:100%;margin:0}#root{display:flex;flex-direction:column}</style><div id="root"></div><script type="module" src="/rendering-fixture.js"></script></html>');
    const url = address;
    desktop = await electron.launch({ executablePath: electronExecutable, chromiumSandbox: true,
      args: [here, '--ozone-platform=x11'], env: { ...env, WORKBENCH_DESKTOP_URL: url, WORKBENCH_DESKTOP_DATA_DIR: path.join(root, 'desktop') } });
    const page = await desktop.firstWindow();
    page.on('pageerror', error => result.errors.push(error.message));
    await page.waitForFunction(() => window.connection?.getStatus() === 'open');
    await page.evaluate(() => window.ready());
    await page.getByRole('tab').nth(1).click();
    await page.waitForFunction(() => window.term(1));
    await page.getByRole('tab').first().click();
    await page.waitForFunction(() => window.term(0) && window.term(1));
    await delay(200);
    const command = (i, data) => page.evaluate(({i,data}) => window.command(i,data), {i,data});
    const read = i => page.evaluate(async index => {
      const t = window.term(index); await new Promise(r => t.write('', r));
      const b = t.buffer.active, v = t.element.querySelector('.xterm-viewport');
      const rect = v.getBoundingClientRect(), pane = t.element.closest('.agency-xterm-host').getBoundingClientRect();
      return { type: b.type, cols: t.cols, rows: t.rows, baseY: b.baseY, viewportY: b.viewportY,
        length: b.length, text: Array.from({length:b.length},(_,y)=>b.getLine(y)?.translateToString(true)||'').join('\n'),
        viewport: { width:v.offsetWidth-v.clientWidth, scrollHeight:v.scrollHeight, height:v.clientHeight, scrollTop:v.scrollTop,
          clipped:rect.right>pane.right+1, overflow:getComputedStyle(v).overflowY,
          thumb:getComputedStyle(v,'::-webkit-scrollbar-thumb').backgroundColor } };
    }, i);
    const waitText = (i, marker) => until(async () => (await read(i)).text.includes(marker), marker);
    const copyMenu = () => page.getByRole('menu', { name: 'Copy' });
    async function osClipboard() {
      const native = await desktop.evaluate(({ clipboard }) => clipboard.readText());
      try {
        const independent = execFileSync('xclip', ['-o', '-selection', 'clipboard'], {
          encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 3000,
        });
        assert.equal(independent, native);
        result.scenarios.independentClipboardReader = 'xclip';
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      return native;
    }
    async function dragText(index, needle, shift = false) {
      const cells = await page.evaluate(({ index, needle }) => {
        const t = window.term(index);
        const b = t.buffer.active;
        const rect = t.element.querySelector('.xterm-screen').getBoundingClientRect();
        for (let y = 0; y < t.rows; y++) {
          const line = b.getLine(b.viewportY + y)?.translateToString(true) || '';
          const x = line.indexOf(needle);
          if (x >= 0) return { start: rect.x + (x + 0.15) * rect.width / t.cols,
            end: rect.x + (x + needle.length + 0.15) * rect.width / t.cols, y: rect.y + (y + 0.5) * rect.height / t.rows };
        }
        return null;
      }, { index, needle });
      assert.ok(cells, `Expected visible text ${needle}`);
      if (shift) await page.keyboard.down('Shift');
      await page.mouse.move(cells.start, cells.y);
      await page.mouse.down();
      await page.mouse.move(cells.end, cells.y, { steps: 10 });
      await page.mouse.up();
      if (shift) await page.keyboard.up('Shift');
      assert.equal(await page.evaluate(index => window.term(index).getSelection(), index), needle);
      return cells;
    }
    async function menuCopyAll() {
      await page.locator('.wb-session-pane:not([hidden]) .xterm-screen').click({ button: 'right', position: { x: 100, y: 10 } });
      await copyMenu().getByRole('menuitem', { name: 'Copy all' }).click();
      await page.locator('.wb-session-pane:not([hidden]) .wb-pane-feedback-success')
        .filter({ hasText: /history|retained output|available output/i }).waitFor();
    }


    // Scrollback and scrollbar usability in normal screen, including focus elsewhere.
    const activeScrollbackLimit = 42000;
    const printedLines = 25000;
    await command(0, `printf '\\033[2J\\033[H'; seq 1 ${printedLines}; printf 'HISTORY_%s\\n' READY\r`);
    await waitText(0, 'HISTORY_READY');
    await delay(150);
    let normal = await read(0);
    assert.equal(normal.type, 'normal');
    const minExpectedNormalLength = Math.min(activeScrollbackLimit + normal.rows, printedLines + 2);
    assert.ok(
      normal.length >= minExpectedNormalLength && normal.length <= activeScrollbackLimit + normal.rows,
      `Expected retained normal buffer length in [${minExpectedNormalLength}, ${activeScrollbackLimit + normal.rows}], got ${normal.length}`,
    );
    assert.ok(normal.text.startsWith('1\n') || normal.text.includes('\n1\n'), 'First printed line must remain in 42k scrollback');
    assert.ok(normal.text.includes(`\n${printedLines}\n`), 'Last printed line must remain in scrollback');
    assert.ok(normal.viewport.scrollHeight > normal.viewport.height);
    assert.ok(normal.viewport.width >= 8 && !normal.viewport.clipped);
    await page.evaluate(() => window.term(0).blur());
    const viewport = page.locator('.wb-session-holder:not([hidden]) .xterm-viewport');
    const wheelBox = await viewport.boundingBox();
    await page.mouse.move(wheelBox.x + wheelBox.width / 2, wheelBox.y + wheelBox.height / 2);
    await page.mouse.wheel(0, -600);
    await until(async () => (await read(0)).viewportY < normal.baseY, 'unfocused wheel scroll');
    const afterWheel = await read(0);
    // Clicking the native scrollbar track must move through retained output.
    const box = await viewport.boundingBox();
    await page.mouse.click(box.x + box.width - 5, box.y + 20);
    result.scenarios.scrollbarDiagnostics = { normal:{...normal,text:normal.text.slice(-200)}, afterWheel:{...afterWheel,text:afterWheel.text.slice(-200)}, afterClick: {...await read(0),text:''}, box };
    await page.screenshot({path: path.join(evidence, baseline?'before-scrollbar.png':'after-scrollbar.png')});
    if (!baseline) await until(async () => (await read(0)).viewportY < afterWheel.viewportY, 'scrollbar track navigation');
    result.scenarios.scrollbarTrackNavigated = (await read(0)).viewportY < afterWheel.viewportY;
    result.scenarios.scrollbar = (await read(0)).viewport;
    result.scenarios.dropStrip = await page.evaluate(({x,y}) => {
      const hit = () => !!document.elementFromPoint(x,y)?.closest('.wb-pane-drop-edge');
      const idleIntercepts = hit();
      document.body.classList.add('wb-pane-dragging');
      const dragIntercepts = hit();
      document.body.classList.remove('wb-pane-dragging');
      return {idleIntercepts,dragIntercepts};
    }, {x:box.x+box.width-5,y:box.y+20});
    assert.equal(result.scenarios.dropStrip.idleIntercepts, baseline);
    assert.equal(result.scenarios.dropStrip.dragIntercepts, true);
    const normalReplayCount = await page.evaluate(()=>window.messages.filter(m=>m.type==='terminal.replay').length);
    await page.evaluate(()=>window.reconnect());
    await until(async()=>await page.evaluate(n=>window.messages.filter(m=>m.type==='terminal.replay').length>n,normalReplayCount),'normal-screen reconnect');
    const normalReconnected = await read(0);
    result.scenarios.normalReconnect = {length:normalReconnected.length, rows:normalReconnected.rows, viewport:normalReconnected.viewport};
    if (!baseline) assert.equal(normalReconnected.length, normal.length);

    await page.screenshot({ path: path.join(evidence, baseline ? 'before-scrollbar.png' : 'after-scrollbar.png') });

    if (!baseline) {
      await command(0, "printf 'COPY_%s\\n' DEEP_START; seq 1 43000; for i in {1..40}; do printf 'LONG %075d\\n' \"$i\"; done; printf 'COPY_%s\\n' VISIBLE_MARKER\r");
      await waitText(0, 'COPY_VISIBLE_MARKER');
      const terminal = await read(0);
      assert.equal(terminal.text.includes('COPY_DEEP_START'), false, 'Old output must be outside xterm scrollback');
      // The viewport scroll event settles after xterm updates its buffer.
      // Wait for the real scroll position before calculating mouse coordinates.
      await page.evaluate(() => {
        const term = window.term(0);
        term.focus();
        const viewport = term.element.querySelector('.xterm-viewport');
        viewport.scrollTop = viewport.scrollHeight;
      });
      await page.waitForFunction(() => {
        const term = window.term(0);
        const { viewportY, baseY } = term.buffer.active;
        const viewport = term.element.querySelector('.xterm-viewport');
        return viewportY === baseY && viewport.scrollTop >= viewport.scrollHeight - viewport.clientHeight - 1;
      });
      const cells = await dragText(0, 'COPY_VISIBLE_MARKER');
      await page.mouse.click(cells.end + 180, cells.y, { button: 'right' });
      assert.equal(await copyMenu().getByRole('menuitem').count(), 2);
      await page.screenshot({ path: path.join(evidence, 'clipboard-mouse-selection.png') });
      const startManual = performance.now();
      await copyMenu().getByRole('menuitem', { name: 'Copy', exact: true }).click();
      assert.equal(await osClipboard(), 'COPY_VISIBLE_MARKER');
      const manualMs = performance.now() - startManual;
      await desktop.evaluate(({ clipboard }) => clipboard.writeText('before keyboard copy'));
      await dragText(0, 'COPY_VISIBLE_MARKER');
      await page.keyboard.press('Control+Shift+c');
      assert.equal(await osClipboard(), 'COPY_VISIBLE_MARKER');
      await desktop.evaluate(({ clipboard }) => {
        globalThis.originalClipboardWrite = clipboard.writeText;
        clipboard.writeText = () => { throw new Error('Fixture denied native clipboard write'); };
      });
      await page.evaluate(() => {
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true, value: { writeText: async () => { throw new Error('Fixture denied browser clipboard write'); } },
        });
      });
      try {
        await dragText(0, 'COPY_VISIBLE_MARKER');
        await page.keyboard.press('Control+Shift+c');
        await page.locator('.wb-pane-feedback-error').waitFor();
        assert.equal(await page.evaluate(() => window.term(0).getSelection()), 'COPY_VISIBLE_MARKER');
        assert.equal(await osClipboard(), 'COPY_VISIBLE_MARKER');
      } finally {
        await desktop.evaluate(({ clipboard }) => {
          clipboard.writeText = globalThis.originalClipboardWrite;
          delete globalThis.originalClipboardWrite;
        });
        await page.evaluate(() => { delete navigator.clipboard; });
      }

      const box = await page.locator('.wb-session-pane:not([hidden]) .xterm-screen').boundingBox();
      const startedLarge = performance.now();
      await page.mouse.move(box.x + 2, box.y + 5);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width * 0.75, box.y + box.height - 40, { steps: 10 });
      await page.mouse.up();
      const large = await page.evaluate(() => window.term(0).getSelection());
      assert.ok(large.length > 1000, 'A large visible selection must span multiple lines');
      await page.keyboard.press('Control+Shift+c');
      assert.equal(await osClipboard(), large);
      const largeVisibleMs = performance.now() - startedLarge;

      const startAll = performance.now();
      await menuCopyAll();
      const all = await osClipboard();
      assert.equal(all.split('COPY_DEEP_START').length, 2);
      assert.equal(all.split('COPY_VISIBLE_MARKER').length, 2);
      assert.ok(all.indexOf('COPY_DEEP_START') < all.indexOf('COPY_VISIBLE_MARKER'));
      await desktop.evaluate(({ clipboard }) => clipboard.writeText('before select-all copy'));
      await page.keyboard.press('Control+a');
      await page.keyboard.press('Control+Shift+c');
      await until(async () => (await desktop.evaluate(({ clipboard }) => clipboard.readText())) === all, 'select-all clipboard');
      assert.equal(await osClipboard(), all);
      result.scenarios.clipboardNormal = {
        characters: all.length, manualMs, largeVisibleCharacters: large.length, largeVisibleMs,
        allAndShortcutMs: performance.now() - startAll,
      };
    }

    // Both PTYs run independently. Emit >256KiB while preserving a stationary
    // title on the alternate screen. A raw suffix cannot reconstruct that title.
    const script = path.join(root, 'tui.mjs');
    await writeFile(script, `process.stdin.setRawMode(true);process.stdin.resume();
const out=s=>process.stdout.write(s);
out('\\x1b[?1049h\\x1b[?1002h\\x1b[?1006h\\x1b[2J\\x1b[HRETAINED_TUI_HEADER');
for(let i=0;i<16000;i++)out('\\x1b[3;1H\\x1b[38;2;120;40;230mFRAME '+i+' 🚀界');
out('\\x1b[0m\\x1b[5;1HTUI_READY');
process.on('SIGWINCH',()=>out('\\x1b[6;1HSIZE '+process.stdout.columns+'x'+process.stdout.rows+'     '));
process.stdin.on('data',d=>{if(d.includes(113)){out('\\x1b[?1002l\\x1b[?1006l\\x1b[?1049l');process.exit(0)}});`);
    await command(1, "printf 'BACKGROUND_ISOLATED\\n'\r");
    await command(0, `node '${script}'\r`);
    await waitText(0, 'TUI_READY');
    assert.equal((await read(0)).type, 'alternate');
    assert.equal((await read(0)).baseY, 0);
    await page.mouse.move(wheelBox.x+wheelBox.width/2,wheelBox.y+wheelBox.height/2);
    await page.mouse.wheel(0,-300);
    await delay(100);
    result.scenarios.alternateScroll = {baseY:(await read(0)).baseY,scrollTop:(await read(0)).viewport.scrollTop};
    assert.deepEqual(result.scenarios.alternateScroll,{baseY:0,scrollTop:0});
    assert.equal((await read(0)).text.includes('BACKGROUND_ISOLATED'), false);
    await waitText(1, 'BACKGROUND_ISOLATED');
    const replayCount = await page.evaluate(() => window.messages.filter(m=>m.type==='terminal.replay').length);
    await page.evaluate(() => window.reconnect());
    await until(async () => await page.evaluate(n=>window.messages.filter(m=>m.type==='terminal.replay').length>n,replayCount), 'delta reconnect');
    await waitText(0, 'TUI_READY');
    const deltaHeader = (await read(0)).text.includes('RETAINED_TUI_HEADER');
    // Switching workspaces destroys/recreates xterm, forcing checkpoint recovery.
    await page.evaluate(() => window.mountWorkspace(false)); await delay(100);
    await page.evaluate(() => window.mountWorkspace(true));
    await page.waitForFunction(() => window.term(0) && window.term(1));
    await page.getByRole('tab').first().click();
    await waitText(0, 'TUI_READY');
    const recovered = await read(0);
    result.scenarios.recovery = { deltaHeader, headerAfterRemount: recovered.text.includes('RETAINED_TUI_HEADER'), type: recovered.type,
      rawFragments: /(?:^|\n)(?:\d+;){2,}\d+m/.test(recovered.text), tail: recovered.text.slice(-400) };
    await page.screenshot({ path: path.join(evidence, baseline ? 'before-recovery.png' : 'after-recovery.png') });
    if (baseline) assert.equal(result.scenarios.recovery.headerAfterRemount, false, 'baseline must reproduce lost TUI state');
    else assert.equal(result.scenarios.recovery.headerAfterRemount, true);
    if (!baseline) {
      const manual = 'RETAINED_TUI_HEADER';
      await dragText(0, manual, true);
      await page.keyboard.press('Control+Shift+c');
      assert.equal(await osClipboard(), manual);
      const start = performance.now();
      await menuCopyAll();
      const transcript = await osClipboard();
      assert.ok(transcript.includes(manual));
      assert.ok(transcript.includes('TUI_READY'));
      assert.match(await page.locator('.wb-session-pane:not([hidden]) .wb-pane-feedback').innerText(), /transcript/i);
      await page.screenshot({ path: path.join(evidence, 'clipboard-retained-tui.png') });
      result.scenarios.clipboardRestoredTui = { characters: transcript.length, elapsedMs: performance.now() - start };
    }
    // Rapid physical window resizing must settle to matching PTY dimensions.
    for (const [width,height] of [[980,680],[1100,760],[840,620],[1180,800]]) {
      await desktop.evaluate(({BrowserWindow},size)=>BrowserWindow.getAllWindows()[0].setContentSize(...size),[width,height]);
      await delay(80);
    }
    await delay(200);
    const sized = await read(0);
    await waitText(0, `SIZE ${sized.cols}x${sized.rows}`);
    result.scenarios.resize = { cols:sized.cols, rows:sized.rows, ptyMatches:true };
    await command(0, 'q');
    await until(async () => (await read(0)).type === 'normal', 'alternate-screen exit');
    await command(0, "printf 'NORMAL_RESTORED\\n'\r");
    await waitText(0, 'NORMAL_RESTORED');
    if (!baseline) await until(async () => (await read(0)).viewport.scrollHeight > (await read(0)).viewport.height, 'normal scrollbar after TUI exit');

    await command(0, "printf 'CAPS_TERM=%s CAPS_COLORTERM=%s\\n' \"$TERM\" \"${COLORTERM:-unset}\"\r");
    await waitText(0,'CAPS_TERM=xterm-256color');
    result.scenarios.capabilities = (await read(0)).text.match(/CAPS_TERM=xterm-256color CAPS_COLORTERM=[^\n]+/)?.[0];

    // Disposable Codex onboarding TUI, without copied credentials or model calls.
    // Repeat resize/focus/tab changes throughout a configurable real-time soak.
    const codexSeconds = Number(process.env.WORKBENCH_CODEX_SOAK_SECONDS || 60);
    const codexPath = process.env.WORKBENCH_CODEX_EXECUTABLE || execFileSync('which', ['codex'], { encoding:'utf8' }).trim();
    await command(0, `'${codexPath}'\r`);
    await until(async () => {
      const startup = await read(0);
      result.scenarios.codexStartup = startup.text.slice(-2500);
      if (startup.text.includes('Continue anyway?')) {
        await command(0, 'y\r');
      }
      return /Welcome to Codex|Sign in|OpenAI|Codex/i.test(startup.text);
    }, 'disposable Codex startup', 30000);
    const started = Date.now(); let cycles = 0;
    while (Date.now() - started < codexSeconds * 1000) {
      await desktop.evaluate(({BrowserWindow},i)=>BrowserWindow.getAllWindows()[0].setContentSize(i%2?1180:1080,i%2?800:720),cycles);
      await page.getByRole('tab').last().click();
      await page.getByRole('tab').first().click();
      await delay(250); cycles++;
    }
    const codex = await read(0);
    result.scenarios.codex = { seconds: +(Date.now()-started)/1000, cycles, type:codex.type, cols:codex.cols, rows:codex.rows,
      tail:codex.text.slice(-1800), authenticated:false, modelCalls:0 };
    await page.screenshot({ path:path.join(evidence,baseline?'before-codex.png':'after-codex.png') });
    await command(0, '\x03\x03');
    if (!baseline) assert.deepEqual(result.errors, []);
    await writeFile(path.join(evidence, baseline ? 'before-runtime.json' : 'after-runtime.json'), JSON.stringify(result,null,2)+'\n');
  } catch (error) {
    testFailed = true;
    await writeFile(path.join(evidence, baseline ? 'before-runtime.json' : 'after-runtime.json'), JSON.stringify({...result,failure:String(error)},null,2)+'\n');
    throw error;
  } finally {
    // Every step runs even if an earlier one fails, so no child outlives the test.
    const teardownErrors = [];
    const step = async (fn) => { try { await fn(); } catch (error) { teardownErrors.push(error); } };
    await step(async () => { if (desktop) await desktop.close(); });
    await step(async () => { if (originalIndex) await writeFile(path.join(repo, 'packages/web/dist/index.html'), originalIndex); });
    await step(async () => {
      child.kill('SIGTERM');
      await until(()=>child.exitCode!==null || child.signalCode!==null,'backend shutdown',10000).catch(()=>child.kill('SIGKILL'));
    });
    await step(() => writeFile(path.join(evidence,baseline?'before-backend.log':'after-backend.log'),serverLog.replace(/token=[\w-]+/g,'token=REDACTED')));
    await step(() => reapProcessesWithHome(home));
    await step(() => { assert.deepEqual(pidsWithHome(home), [], 'no process with the fixture HOME may survive teardown'); });
    releaseExitGuard();
    await step(() => rm(root,{recursive:true,force:true}));
    // Do not mask the test's own failure; still report teardown problems.
    for (const error of teardownErrors) console.error('[terminal-rendering] teardown:', error);
    if (teardownErrors.length > 0 && !testFailed) throw teardownErrors[0];
  }
});
