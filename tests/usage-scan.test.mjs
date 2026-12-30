import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CodexUsageScanner } from '../src/core/codexUsage.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codot-usage-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'rollout.jsonl');
  const open = () => new CodexUsageScanner({ dataDir: root }, { sessionsDir: root });
  return { file, open };
}

function record(total_tokens, model = 'sample') {
  return JSON.stringify({
    type: 'token_usage_record', timestamp: new Date().toISOString(),
    payload: { model, usage: { total_tokens } },
  }) + '\n';
}

for (const failure of ['read error', 'premature EOF']) {
  test(`incremental usage scan leaves the last good snapshot intact after a ${failure}`, t => {
    const { file, open } = fixture(t);
    const scanner = open();
    const read = () => scanner.getSummary({ force: true });
    fs.writeFileSync(file, record(5));
    const initial = read();
    const first = record(11);
    fs.appendFileSync(file, first + record(17));

    // A complete new record was parsed before the second read failed.
    const original = fs.readSync;
    let calls = 0;
    const fault = t.mock.method(fs, 'readSync', (fd, buf, offset, length, position) => {
      if (++calls === 1) return original(fd, buf, offset, Buffer.byteLength(first), position);
      if (failure === 'premature EOF') return 0;
      throw Object.assign(new Error('I/O error'), { code: 'EIO' });
    });
    const interrupted = read();
    fault.mock.restore();
    assert.equal(calls, 2);
    assert.deepEqual(interrupted.all_time, initial.all_time);
    assert.deepEqual(interrupted.by_model, initial.by_model);
    assert.deepEqual(interrupted.by_day, initial.by_day);
    const retried = read();
    assert.equal(retried.all_time.total_tokens, 33);
    assert.equal(retried.all_time.calls, 3);
    assert.deepEqual(open().getSummary().all_time, retried.all_time);
  });
}

test('usage scan handles long lines, split UTF-8 and unfinished records across restarts', t => {
  const { file, open } = fixture(t);
  const pending = Buffer.from(record(7, '中文'));
  const split = pending.indexOf('中文') + 1;
  fs.writeFileSync(file, JSON.stringify({ text: 'x'.repeat(5 * 1024 * 1024) }) + '\n' + record(3));
  fs.appendFileSync(file, pending.subarray(0, split));
  assert.equal(open().getSummary().all_time.total_tokens, 3);
  const scanner = open();
  const access = t.mock.method(fs, 'readSync');
  assert.equal(scanner.getSummary().all_time.calls, 1);
  assert.equal(access.mock.callCount(), 0, 'unchanged partial tails need no polling reads');
  access.mock.restore();

  fs.appendFileSync(file, pending.subarray(split));
  const original = fs.readSync;
  t.mock.method(fs, 'readSync', (fd, buf, offset, length, position) =>
    original(fd, buf, offset, Math.min(length, 2), position));
  const resumed = scanner.getSummary({ force: true });
  assert.equal(resumed.all_time.total_tokens, 10);
  assert.equal(resumed.by_model[0].model, '中文');
});
