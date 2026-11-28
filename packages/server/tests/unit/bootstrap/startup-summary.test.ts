import assert from 'node:assert/strict';
import test from 'node:test';
import { SUPPORT_URL } from '@anvilary/workbench-shared';
import {
  describeStartup,
  supportStartupLine,
  supportStartupLineColored,
} from '../../../src/bootstrap/startup-summary.js';

function captureDescribeStartup(isTTY: boolean | undefined, noColor: string | undefined): string[] {
  const prevIsTTY = process.stdout.isTTY;
  const prevNoColor = process.env['NO_COLOR'];
  const prevLog = console.log;
  const lines: string[] = [];

  Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: isTTY });
  if (noColor === undefined) delete process.env['NO_COLOR'];
  else process.env['NO_COLOR'] = noColor;
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(' '));
  };

  try {
    describeStartup(
      true,
      'http://127.0.0.1:24837/',
      '/tmp/workspace',
      { list: () => [], get: () => null },
      { file: '/bin/bash' },
      null,
    );
  } finally {
    console.log = prevLog;
    Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: prevIsTTY });
    if (prevNoColor === undefined) delete process.env['NO_COLOR'];
    else process.env['NO_COLOR'] = prevNoColor;
  }

  return lines;
}

test('startup support line uses canonical sponsorship URL and respects TTY and NO_COLOR', () => {
  assert.equal(SUPPORT_URL, 'https://github.com/sponsors/alteixeira20');
  assert.equal(supportStartupLine(), '  Support      https://github.com/sponsors/alteixeira20');
  assert.equal(
    supportStartupLineColored().replace(/\x1b\[[0-9;]*m/g, ''),
    supportStartupLine(),
  );

  const nonTtyOutput = captureDescribeStartup(false, undefined).join('\n');
  assert.ok(nonTtyOutput.includes('  Support      https://github.com/sponsors/alteixeira20'));
  assert.equal(/\x1b\[/.test(nonTtyOutput), false, 'journal/non-TTY output must not emit ANSI sequences');

  const noColorTtyOutput = captureDescribeStartup(true, '1').join('\n');
  assert.ok(noColorTtyOutput.includes('  Support      https://github.com/sponsors/alteixeira20'));
  assert.equal(/\x1b\[/.test(noColorTtyOutput), false, 'NO_COLOR must suppress ANSI sequences on TTY');

  const ttyOutput = captureDescribeStartup(true, undefined).join('\n');
  assert.ok(ttyOutput.includes(supportStartupLineColored()));
  assert.ok(ttyOutput.includes('  Mode         production (compiled interface)'));
  assert.ok(ttyOutput.includes('  Console      /bin/bash'));
});
