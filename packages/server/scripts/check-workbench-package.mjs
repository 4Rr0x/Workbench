import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SUPPORT_URL } from '@anvilary/workbench-shared';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const distNpmDir = path.join(repo, 'dist-npm');
const temp = await mkdtemp(path.join(tmpdir(), 'wb-package-'));
let child;
let createdDistNpm = false;

try {
  if (!existsSync(path.join(distNpmDir, 'package.json'))) {
    createdDistNpm = true;
    execFileSync(process.execPath, [path.join(repo, 'scripts/build-npm.mjs')], {
      cwd: repo,
      env: { ...process.env, WORKBENCH_HEADLESS: process.env.WORKBENCH_HEADLESS || '1' },
      stdio: 'inherit',
    });
  }

  const distPkg = JSON.parse(await readFile(path.join(distNpmDir, 'package.json'), 'utf8'));
  assert.equal(distPkg.name, '@anvilary/workbench', 'Canonical npm package name required');
  assert.equal(distPkg.license, 'AGPL-3.0-or-later', 'Canonical AGPL license required');
  assert.deepEqual(
    distPkg.funding,
    { type: 'github', url: SUPPORT_URL },
    'Generated npm funding metadata must match canonical GitHub Sponsors URL',
  );
  assert.equal(SUPPORT_URL, 'https://github.com/sponsors/alteixeira20');

  const binKeys = Object.keys(distPkg.bin ?? {}).sort();
  assert.deepEqual(binKeys, ['anvi-bench', 'workbench'], 'Only canonical CLI bin exports permitted');
  assert.equal('maw' in (distPkg.bin ?? {}), false, 'Obsolete maw CLI export must be absent');
  assert.equal('anvil-bench' in (distPkg.bin ?? {}), false, 'Obsolete anvil-bench CLI export must be absent');

  const packed = JSON.parse(
    execFileSync('npm', ['pack', distNpmDir, '--pack-destination', temp, '--json'], { encoding: 'utf8' }),
  );
  const packedPaths = new Set(packed[0].files.map((file) => file.path));
  for (const requiredFile of [
    'package.json',
    'README.md',
    'LICENSE',
    'LICENSE.UPSTREAM',
    'NOTICE',
    'LICENSING.md',
    'SOURCE.md',
    'dist/server.js',
    'dist/ptyd.mjs',
    'dist/terminal-state.mjs',
    'dist/web/index.html',
  ]) {
    assert.ok(packedPaths.has(requiredFile), `Tarball missing required file: ${requiredFile}`);
  }

  const installPrefix = path.join(temp, 'install');
  execFileSync(
    'npm',
    ['install', '--prefix', installPrefix, '--no-audit', '--no-fund', path.join(temp, packed[0].filename)],
    { stdio: 'pipe' },
  );

  const installedPkgDir = path.join(installPrefix, 'node_modules', ...distPkg.name.split('/'));
  const installedPkg = JSON.parse(await readFile(path.join(installedPkgDir, 'package.json'), 'utf8'));
  assert.equal(installedPkg.name, distPkg.name);

  for (const attrFile of ['LICENSE', 'LICENSE.UPSTREAM', 'NOTICE', 'LICENSING.md', 'SOURCE.md']) {
    assert.ok(existsSync(path.join(installedPkgDir, attrFile)), `Installed package missing ${attrFile}`);
  }

  const binDir = path.join(installPrefix, 'node_modules', '.bin');
  const suffix = process.platform === 'win32' ? '.cmd' : '';
  assert.ok(existsSync(path.join(binDir, `anvi-bench${suffix}`)), 'Canonical anvi-bench executable missing');
  assert.ok(existsSync(path.join(binDir, `workbench${suffix}`)), 'Canonical workbench executable missing');
  assert.equal(existsSync(path.join(binDir, `maw${suffix}`)), false, 'Obsolete maw bin shim must not exist');
  assert.equal(existsSync(path.join(binDir, `anvil-bench${suffix}`)), false, 'Obsolete anvil-bench bin shim must not exist');

  const entryRelative = installedPkg.bin?.['anvi-bench'];
  assert.equal(typeof entryRelative, 'string', 'Installed package metadata must define bin.anvi-bench');
  const entryPoint = path.resolve(installedPkgDir, entryRelative);
  assert.ok(existsSync(entryPoint), `Resolved entry point must exist: ${entryPoint}`);

  const home = path.join(temp, 'home');
  await mkdir(home);
  const runtime = path.join(temp, 'runtime');
  await mkdir(runtime, { recursive: true, mode: 0o700 });

  const isolatedEnv = { ...process.env };
  for (const key of Object.keys(isolatedEnv)) {
    if (/^(MAW_|WORKBENCH_|AGENT_WORKBENCH_|ELECTRON_RUN_AS_NODE$)/.test(key)) delete isolatedEnv[key];
  }

  child = spawn(process.execPath, [entryPoint], {
    cwd: '/',
    env: {
      ...isolatedEnv,
      HOME: home,
      USERPROFILE: home,
      APPDATA: path.join(temp, 'appdata'),
      XDG_CONFIG_HOME: path.join(temp, 'config'),
      XDG_DATA_HOME: path.join(temp, 'data'),
      XDG_STATE_HOME: path.join(temp, 'state'),
      XDG_CACHE_HOME: path.join(temp, 'cache'),
      CODEX_HOME: path.join(home, '.codex'),
      WORKBENCH_NO_OPEN: '1',
      WORKBENCH_NO_RESTORE: '1',
      WORKBENCH_DISABLE_PTYD: '1',
      WORKBENCH_AUTO_SPAWN_PTYD: '0',
      WORKBENCH_RUNTIME_DIR: runtime,
      PATH: path.dirname(process.execPath) + ':/usr/bin:/bin',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let state;
  for (let i = 0; i < 200; i++) {
    try {
      state = JSON.parse(await readFile(path.join(runtime, 'workbench-ready.json'), 'utf8'));
      break;
    } catch {}
    if (child.exitCode !== null) throw new Error('Installed server exited ' + child.exitCode);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(state, 'installed package readiness');

  const unauthUrl = new URL(state.url);
  unauthUrl.search = '';
  const unauthRes = await fetch(unauthUrl);
  assert.equal(unauthRes.status, 401, 'Unauthenticated loopback request must be refused');

  const response = await fetch(state.url);
  assert.equal(response.status, 200);
  assert.match(await response.text(), /Anvilary Workbench/);
  console.log('PASS package contents, clean npm installation, canonical metadata/bins, arbitrary-cwd startup, authenticated HTTP');
} finally {
  if (child && child.exitCode === null) {
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    await exited;
  }
  if (createdDistNpm) {
    await rm(distNpmDir, { recursive: true, force: true });
  }
  await rm(temp, { recursive: true, force: true });
}
