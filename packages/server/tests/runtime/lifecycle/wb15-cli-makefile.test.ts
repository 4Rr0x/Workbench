/**
 * WB-15 regression tests for root Makefile delegation, Anvilary CLI visual identity,
 * interactive/non-TTY/NO_COLOR behavior, status presentation, and safety invariants.
 *
 * Uses disposable temp directories and mock tools only; never reads or mutates
 * real user installation paths or running production services.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, rm, chmod } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pty from 'node-pty';
import { REPO_ROOT, SCRIPTS_WORKBENCH_DIR } from '../../helpers/paths.js';

const exec = promisify(execFile);
const CLI_PATH = path.join(SCRIPTS_WORKBENCH_DIR, 'anvi-bench');
const CONTROL_PATH = path.join(SCRIPTS_WORKBENCH_DIR, 'control.mjs');

function cleanEnv(baseDir: string, extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (/^(?:MAW_|WORKBENCH_|AGENT_WORKBENCH_|NO_COLOR|CI|COLORTERM|MAKEFLAGS|MFLAGS)/.test(k)) continue;
    env[k] = v;
  }
  env['HOME'] = path.join(baseDir, 'home');
  env['XDG_DATA_HOME'] = path.join(baseDir, 'data');
  env['XDG_CONFIG_HOME'] = path.join(baseDir, 'config');
  env['XDG_STATE_HOME'] = path.join(baseDir, 'state');
  env['XDG_CACHE_HOME'] = path.join(baseDir, 'cache');
  env['XDG_RUNTIME_DIR'] = path.join(baseDir, 'runtime');
  env['WORKBENCH_STATE_DIR'] = path.join(baseDir, 'wb-state');
  env['WORKBENCH_LIB_DIR'] = path.join(baseDir, 'wb-lib');
  env['WORKBENCH_BIN_DIR'] = path.join(baseDir, 'wb-bin');
  env['WORKBENCH_RUNTIME_DIR'] = path.join(baseDir, 'wb-runtime');
  env['WORKBENCH_SYSTEMD_RUNTIME_DIR'] = path.join(baseDir, 'systemd-runtime');
  env['WORKBENCH_SYSTEMD_USER_DIR'] = path.join(baseDir, 'systemd-units');
  env['WORKBENCH_NODE_BIN'] = process.execPath;
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

async function runInPty(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<{ code: number; output: string }> {
  return await new Promise((resolve, reject) => {
    const clean: Record<string, string> = {};
    for (const [k, v] of Object.entries(env)) {
      if (typeof v === 'string') clean[k] = v;
    }
    const term = pty.spawn(cmd, args, { name: clean['TERM'] || 'xterm-256color', cols: 120, rows: 40, cwd, env: clean });
    let out = '';
    term.onData(d => { out += d; });
    term.onExit(({ exitCode }) => resolve({ code: exitCode, output: out }));
    setTimeout(() => reject(new Error(`PTY command timed out: ${cmd} ${args.join(' ')}`)), 10_000).unref();
  });
}

test('WB-15 1-6 & 15: Makefile defaults to help safely, delegates exact commands, never passes --force, and propagates exit codes', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'wb15-make-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const mockBin = path.join(dir, 'mock-bin');
  const logFile = path.join(dir, 'calls.log');
  await mkdir(mockBin, { recursive: true });
  await mkdir(path.join(dir, 'home'), { recursive: true });

  await writeFile(
    path.join(mockBin, 'anvi-bench'),
    `#!/bin/sh\nprintf 'anvi-bench %s\\n' "$*" >> ${JSON.stringify(logFile)}\nif [ "\${MOCK_EXIT_CODE:-0}" != "0" ]; then exit "$MOCK_EXIT_CODE"; fi\n`,
  );
  await chmod(path.join(mockBin, 'anvi-bench'), 0o755);

  const env = cleanEnv(dir, { PATH: `${mockBin}:${process.env['PATH'] || '/usr/bin:/bin'}` });

  // 1. Default make prints help cleanly without touching installation or logging invocations
  const def = await exec('make', ['-s'], { cwd: REPO_ROOT, env });
  assert.match(def.stdout, /\[Anvilary\] Workbench \| Command Reference/);
  assert.match(def.stdout, /https:\/\/github\.com\/sponsors\/alteixeira20/);
  for (const sec of ['INSTALLATION', 'OPERATIONS', 'APPLICATION', 'DEVELOPMENT', 'SUPPORT']) {
    assert.ok(def.stdout.includes(sec), `help output must include ${sec}`);
  }
  await assert.rejects(readFile(logFile, 'utf8'), { code: 'ENOENT' });

  // 2-4. Operational target mappings
  const expected: Array<[string, string]> = [
    ['start', 'anvi-bench start'],
    ['stop', 'anvi-bench stop'],
    ['restart', 'anvi-bench restart'],
    ['update', 'anvi-bench update --no-restart'],
    ['upgrade', 'anvi-bench update --restart'],
    ['status', 'anvi-bench status'],
    ['logs', 'anvi-bench logs'],
    ['logs-follow', 'anvi-bench logs --follow'],
    ['rollback', 'anvi-bench rollback'],
    ['desktop', 'anvi-bench desktop'],
    ['open', 'anvi-bench open'],
  ];
  for (const [target, cmd] of expected) {
    await exec('make', [target], { cwd: REPO_ROOT, env });
    const lines = (await readFile(logFile, 'utf8')).trim().split('\n');
    assert.equal(lines.at(-1), cmd, `make ${target} must invoke '${cmd}'`);
  }

  // 5. Verify no Makefile recipe invokes --force
  const makefileText = await readFile(path.join(REPO_ROOT, 'Makefile'), 'utf8');
  assert.equal(/--force/.test(makefileText), false, 'Makefile must never pass --force');
  assert.ok(makefileText.includes('.NOTPARALLEL:'), 'Makefile must guard concurrent lifecycle targets under make -j');

  // Dry-run install targets verify delegation to canonical installer
  const inst = await exec('make', ['-n', 'install', 'install-desktop'], { cwd: REPO_ROOT, env });
  assert.match(inst.stdout, /install\.sh --service/);
  assert.match(inst.stdout, /install\.sh --desktop/);

  // 6. Underlying failures propagate nonzero exit codes
  await assert.rejects(
    exec('make', ['restart'], { cwd: REPO_ROOT, env: { ...env, MOCK_EXIT_CODE: '2' } }),
    (err: { code?: number }) => typeof err.code === 'number' && err.code > 0,
  );
});

test('WB-15 7-12: Interactive PTY color, fallbacks, NO_COLOR, TERM=dumb, CI, non-TTY, and no duplicate prefix', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'wb15-color-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, 'home'), { recursive: true });
  const baseEnv = cleanEnv(dir);

  // 8. Truecolor in interactive PTY uses approved Anvilary dark orange (#d97442 -> 217;116;66)
  const tc = await runInPty('/bin/sh', [CLI_PATH, 'help'], REPO_ROOT, {
    ...baseEnv,
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
  });
  assert.equal(tc.code, 0);
  assert.ok(tc.output.includes('\x1b[1;38;2;217;116;66m[Anvilary]\x1b[0m'), 'PTY truecolor must render dark orange #d97442 prefix');
  assert.ok(tc.output.includes('Usage: anvi-bench '), 'help preserves Usage synopsis');
  assert.ok(tc.output.includes('Support Workbench'), 'help includes Support Workbench');

  // 256-color and basic ANSI fallbacks
  const c256 = await runInPty('/bin/sh', [CLI_PATH, 'help'], REPO_ROOT, { ...baseEnv, TERM: 'xterm-256color' });
  assert.ok(c256.output.includes('\x1b[1;38;5;166m[Anvilary]\x1b[0m'));
  const basic = await runInPty('/bin/sh', [CLI_PATH, 'help'], REPO_ROOT, { ...baseEnv, TERM: 'xterm' });
  assert.ok(basic.output.includes('\x1b[1;33m[Anvilary]\x1b[0m'));

  // 9 & 10. NO_COLOR, TERM=dumb, and CI disable colors even inside a PTY
  for (const overrides of [{ NO_COLOR: '1', COLORTERM: 'truecolor' }, { TERM: 'dumb', COLORTERM: 'truecolor' }, { CI: 'true', COLORTERM: 'truecolor' }]) {
    const res = await runInPty('/bin/sh', [CLI_PATH, 'help'], REPO_ROOT, {
      ...baseEnv,
      TERM: 'xterm-256color',
      ...overrides,
    });
    assert.equal(res.code, 0);
    assert.equal(/\x1b\[/.test(res.output), false, `ANSI must be disabled under ${JSON.stringify(overrides)}`);
    assert.ok(res.output.includes('[Anvilary] Workbench | Command Reference'));
  }

  // Non-TTY piped execution emits zero ANSI escapes and no duplicate prefixes when delegating via make
  const piped = await exec('make', ['help'], { cwd: REPO_ROOT, env: { ...baseEnv, TERM: 'xterm-256color', COLORTERM: 'truecolor' } });
  assert.equal(/\x1b\[/.test(piped.stdout), false, 'non-TTY stdout must never contain ANSI escapes');
  for (const line of piped.stdout.split('\n')) {
    const matches = line.match(/\[Anvilary\]/g) || [];
    assert.ok(matches.length <= 1, `no duplicate prefix on line: ${line}`);
  }
});

test('WB-15 11 & 13: Status presentation omits credentials and reports unavailable supervisor cleanly', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'wb15-status-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const binDir = path.join(dir, 'tools');
  const wbRuntime = path.join(dir, 'wb-runtime');
  const wbState = path.join(dir, 'wb-state');
  await mkdir(binDir, { recursive: true });
  await mkdir(wbRuntime, { recursive: true });
  await mkdir(path.join(wbState, 'releases', '20261128000001-abc1234', 'packages', 'server', 'src'), { recursive: true });
  await mkdir(path.join(wbState, 'releases', '20261128000001-abc1234', 'packages', 'server', 'node_modules', 'tsx', 'dist'), { recursive: true });

  await writeFile(path.join(binDir, 'systemctl'), `#!/bin/sh
case "$*" in
  *"--property=MainPID --value"*) printf '%s\\n' '${process.pid}'; exit 0 ;;
  *"cat workbench-ptyd.service"*) exit 1 ;;
  *"show workbench.service"*) printf 'ActiveState=active\\nSubState=running\\nMainPID=${process.pid}\\nExecMainStatus=0\\n'; exit 0 ;;
  *) exit 0 ;;
esac
`);
  await chmod(path.join(binDir, 'systemctl'), 0o755);

  const server = createServer((req, res) => {
    res.statusCode = req.url?.includes('token=secret-status-token') ? 200 : 401;
    res.end('ok');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));

  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const tokenUrl = `http://127.0.0.1:${addr.port}/?token=secret-status-token`;
  await writeFile(path.join(wbRuntime, 'workbench-ready.json'), JSON.stringify({
    pid: process.pid,
    url: tokenUrl,
    releaseId: '20261128000001-abc1234',
  }), { mode: 0o600 });

  const env = cleanEnv(dir, {
    PATH: `${binDir}:${process.env['PATH'] || '/usr/bin:/bin'}`,
    WORKBENCH_STATE_DIR: wbState,
    WORKBENCH_RUNTIME_DIR: wbRuntime,
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
  });

  // Machine-readable control.mjs url & status outputs remain uncolored and clean
  const urlOut = await exec(process.execPath, [CONTROL_PATH, 'url'], { env });
  assert.equal(urlOut.stdout.trim(), `http://127.0.0.1:${addr.port}/`);
  assert.equal(urlOut.stdout.includes('secret-status-token'), false);

  const statusOut = await exec('/bin/sh', [CLI_PATH, 'status'], { cwd: REPO_ROOT, env });
  assert.match(statusOut.stdout, /\[Anvilary\] Workbench \| System Status/);
  assert.match(statusOut.stdout, /\[Anvilary\] SUCCESS\s+Healthy; PID \d+; loopback port \d+; release 20261128000001-abc1234/);
  assert.match(statusOut.stdout, /Auth\s+authenticated/);
  assert.match(statusOut.stdout, /Terminals\s+unavailable/);
  assert.equal(statusOut.stdout.includes('secret-status-token'), false, 'status must never leak auth tokens');
  assert.equal(/\x1b\[/.test(statusOut.stdout), false, 'non-TTY status must stay free of ANSI escapes');
});

test('WB-15 safety: unsupported platform fails cleanly and %s format tokens in args stay literal', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'wb15-safe-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const mockBin = path.join(dir, 'tools');
  await mkdir(mockBin, { recursive: true });
  await mkdir(path.join(dir, 'home'), { recursive: true });
  await writeFile(path.join(mockBin, 'uname'), '#!/bin/sh\nprintf "Darwin\\n"\n');
  await chmod(path.join(mockBin, 'uname'), 0o755);

  const env = cleanEnv(dir, { PATH: `${mockBin}:${process.env['PATH'] || '/usr/bin:/bin'}` });
  const installScript = path.join(SCRIPTS_WORKBENCH_DIR, 'install.sh');

  await assert.rejects(
    exec('/bin/sh', [installScript, '--service'], { cwd: REPO_ROOT, env }),
    (err: { code?: number; stderr: string }) => err.code === 1 && /\[Anvilary\] ERROR\s+.*Linux/.test(err.stderr),
  );
  await assert.rejects(
    exec('/bin/sh', [installScript, '--desktop'], { cwd: REPO_ROOT, env }),
    (err: { code?: number; stderr: string }) => err.code === 1 && /\[Anvilary\] ERROR\s+.*Ubuntu\/Debian/.test(err.stderr),
  );
  // State dir was never created when platform pre-check failed
  await assert.rejects(readFile(path.join(env['WORKBENCH_STATE_DIR']!, 'source_path'), 'utf8'), { code: 'ENOENT' });

  // Literal format specifiers in unknown command argument must never be interpreted as printf format
  await assert.rejects(
    exec('/bin/sh', [CLI_PATH, 'bad-%s-%n-cmd'], { cwd: REPO_ROOT, env }),
    (err: { code?: number; stderr: string }) => err.code === 2 && err.stderr.includes('Unknown command: bad-%s-%n-cmd'),
  );
});
