import assert from 'node:assert/strict';
import test from 'node:test';
import { parseClientMessage, parseServerMessage } from '@anvilary/workbench-shared';

const valid = { type: 'terminal.history.page', terminalId: 'test-terminal', requestId: 'request', page: 0 };
test('history protocol accepts bounded requests and rejects malformed or oversized requests', () => {
  assert.deepEqual(parseClientMessage(JSON.stringify(valid)), { ...valid, pageSize: 1000, direction: 'backward' });
  const invalid = [
    { page: -1 }, { page: 1.5 }, { page: 1_000_001 }, { page: Number.MAX_SAFE_INTEGER },
    { page: '0' }, { pageSize: 0 }, { pageSize: 1001 }, { pageSize: 1.5 }, { pageSize: '1000' },
    { direction: 'invalid' }, { requestId: '' }, { requestId: 'r'.repeat(129) },
    { terminalId: '' }, { terminalId: {} }, { requestId: {} },
  ];
  for (const fields of invalid) assert.equal(parseClientMessage(JSON.stringify({ ...valid, ...fields })), null, JSON.stringify(fields));
});

test('bounded history copy cursors and data survive the shared wire parser', () => {
  const copy = { token: 'lease-specific-copy', nextLine: 924 };
  for (const cursor of ['start', copy]) {
    assert.deepEqual(parseClientMessage(JSON.stringify({ ...valid, copy: cursor })),
      { ...valid, copy: cursor, pageSize: 1000, direction: 'backward' });
  }
  for (const cursor of [null, 'continue', [], { token: '', nextLine: 0 },
    { token: 'x'.repeat(65), nextLine: 0 }, { ...copy, nextLine: -1 },
    { ...copy, nextLine: Number.MAX_SAFE_INTEGER + 1 }]) {
    assert.equal(parseClientMessage(JSON.stringify({ ...valid, copy: cursor })), null);
  }
  const reply = {
    type: 'terminal.history.data', requestId: valid.requestId, terminalId: valid.terminalId,
    page: 0, pageSize: 1, hasMore: false, totalLines: 1, totalPages: 0, lines: ['  Unicode 世界\r'],
    copy, copyTail: 'pending prompt', direction: 'forward', prunedLines: 8, droppedBytes: 42, incomplete: true,
  };
  assert.deepEqual(parseServerMessage(JSON.stringify(reply)), reply);
  assert.equal(parseServerMessage(JSON.stringify({ ...reply, lines: [42] })), null);
  assert.equal(parseServerMessage(JSON.stringify({ ...reply, copy: {} })), null);
  const error = { type: 'terminal.history.error', terminalId: valid.terminalId, requestId: valid.requestId, reason: 'History read failed' };
  assert.deepEqual(parseServerMessage(JSON.stringify(error)), error);
});
