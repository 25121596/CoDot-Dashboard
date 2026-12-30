import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { Writable } from 'node:stream';
import test from 'node:test';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { createCodotServer } from '../src/adapters/server.mjs';
import { CodotStore } from '../src/core/store.mjs';

async function fixture(t) {
  const config = { host: '127.0.0.1', port: 0, token: 'test-export' };
  const store = new CodotStore(':memory:', config);
  const server = createCodotServer(config, Object.assign(new EventEmitter(), { store }));
  server.listen(0, config.host);
  await once(server, 'listening');
  t.after(async () => {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    store.close();
  });
  const headers = { authorization: 'Bearer ' + config.token };
  const get = (query = '') => fetch(`http://127.0.0.1:${server.address().port}/api/export${query}`, { headers });
  return { server, store, get, headers };
}

test('JSONL export preserves event order, project filters and the starting sequence across pages', async t => {
  const { store, get } = await fixture(t);
  const add = store.db.prepare(`INSERT INTO messages
    (message_id, project_id, task_id, revision, type, sender, recipients_json, workspace_root, payload_json, dedup_key, timestamp)
    VALUES (?, ?, 'task', 1, 'PROGRESS', 'worker-2', '["commander"]', '.', ?, ?, '2026-01-01T00:00:00Z')`);
  for (let i = 0; i < 257; i++) {
    add.run(String(i), i % 2 ? 'other' : 'sample', JSON.stringify({ text: '进度\n' + i }), String(i));
  }
  const expected = projectId => store.listMessages({ projectId, limit: 500 })
    .map(event => JSON.stringify(event) + '\n').join('');
  assert.equal(store.exportJsonl(), expected());
  assert.equal(store.exportJsonl('empty'), '');
  const original = store.exportJsonlChunks.bind(store);
  const before = expected('sample');
  let pages = 0;
  let relayTurn = false;
  store.exportJsonl = () => assert.fail('HTTP export must not buffer the full history');
  store.exportJsonlChunks = function* (projectId) {
    for (const chunk of original(projectId)) {
      if (++pages === 1) {
        add.run('late', 'sample', '{}', 'late');
        setImmediate(() => { relayTurn = true; });
      }
      if (pages === 2) assert.ok(relayTurn, 'yield to other requests between pages');
      yield chunk;
    }
  };
  const response = await get('?project_id=sample');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /application\/x-ndjson/);
  assert.match(response.headers.get('content-disposition'), /codot-events\.jsonl/);
  assert.equal(await response.text(), before);
  assert.ok(pages > 1);
  assert.equal(await (await get()).text(), expected());
  assert.equal(await (await get('?project_id=empty')).text(), '');
});

test('a stalled export stops fetching pages on disconnect', async t => {
  const { store, server, headers } = await fixture(t);
  let reads = 0;
  store.exportJsonlChunks = function* () {
    while (reads < 10) yield JSON.stringify({ seq: ++reads }) + '\n';
  };
  // Hold the write callback so the destination never drains.
  const res = new Writable({ highWaterMark: 1, write() {} });
  res.writeHead = () => {};
  const [handler] = server.listeners('request');
  const request = handler({ headers, method: 'GET', url: '/api/export' }, res);
  await yieldTurn();
  await yieldTurn();
  assert.equal(reads, 1);
  res.destroy();
  await request;
  assert.equal(reads, 1);
});

test('export reports an initial query failure but aborts a failed partial response', async t => {
  const { store, get } = await fixture(t);
  store.exportJsonlChunks = function* () { throw new Error('initial query failed'); };
  const first = await get();
  assert.equal(first.status, 500);
  assert.equal((await first.json()).error, 'INTERNAL_ERROR');
  store.exportJsonlChunks = function* () {
    yield '{"seq":1}\n';
    throw new Error('later query failed');
  };
  await assert.rejects(async () => (await get()).text());
});
