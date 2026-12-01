'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { createT3History } = require('../../scripts/lib/remote-dashboard/t3-history');

const at = number => new Date(Date.UTC(2026, 11, 1, 0, 0, number)).toISOString();

async function fixture(t) {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-t3-history-'));
  const dataDir = path.join(baseDir, 'userdata');
  fs.mkdirSync(dataDir);
  const databasePath = path.join(dataDir, 'statev2.sqlite');
  const db = new DatabaseSync(databasePath);
  db.exec(`
    CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, title TEXT, deleted_at TEXT);
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY, project_id TEXT, title TEXT, created_at TEXT,
      updated_at TEXT, archived_at TEXT, deleted_at TEXT, payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_messages (
      message_id TEXT PRIMARY KEY, thread_id TEXT, role TEXT, created_at TEXT, payload_json TEXT
    );
    CREATE INDEX messages_thread_created ON orchestration_v2_projection_messages(thread_id, created_at, message_id);
    INSERT INTO projection_projects VALUES ('project', '测试项目', NULL);
  `);
  const insertThread = db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  function thread(id, options = {}) {
    insertThread.run(id, 'project', options.title || '会话 ' + id, at(1), options.updatedAt || at(2),
      options.archived ? at(3) : null, options.deleted ? at(3) : null,
      JSON.stringify({ lineage: options.lineage || {} }));
  }
  const insertMessage = db.prepare('INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?)');
  function message(id, threadId, number, text = id) {
    insertMessage.run(id, threadId, number % 2 ? 'user' : 'assistant', at(number), JSON.stringify({ text }));
  }
  let healthy = true;
  let probes = 0;
  const server = http.createServer((req, res) => {
    probes++;
    assert.equal(req.method, 'GET');
    assert.equal(req.url, '/.well-known/t3/environment');
    if (healthy === null) return;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(healthy ? { serverVersion: '0.1.12', orchestrationProtocolVersion: 2 } : { unrelated: true }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const runtimeFile = path.join(dataDir, 'server-runtime.json');
  const runtime = { version: 1, pid: process.pid, port, origin: `http://127.0.0.1:${port}`, serviceManaged: true, serverVersion: '0.1.12' };
  function saveRuntime(changes = {}) { fs.writeFileSync(runtimeFile, JSON.stringify({ ...runtime, ...changes })); }
  saveRuntime();
  const readFile = fsp.readFile.bind(fsp);
  let owned = true;
  t.mock.method(fsp, 'readFile', async (filename, ...args) => {
    if (filename === `/proc/${process.pid}/cgroup`) return owned
      ? '0::/user.slice/user-1000.slice/user@1000.service/app.slice/t3code.service\n'
      : '0::/unrelated.service\n';
    return readFile(filename, ...args);
  });
  const errors = [];
  const reader = createT3History({ baseDir, port, reportError: error => errors.push(error.message) });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    db.close();
    fs.rmSync(baseDir, { recursive: true, force: true });
  });
  return { reader, db, thread, message, saveRuntime, databasePath, runtimeFile, errors,
    get probes() { return probes; }, set owned(value) { owned = value; }, set healthy(value) { healthy = value; } };
}

test('T3 history is available only while the managed service owns a live T3 endpoint', async t => {
  const f = await fixture(t);
  assert.equal(await f.reader.available(), true);
  f.saveRuntime({ serviceManaged: false });
  assert.equal(await f.reader.available(), false);
  f.saveRuntime();
  f.owned = false;
  assert.equal(await f.reader.available(), false);
  f.owned = true;
  f.healthy = false;
  assert.equal(await f.reader.available(), false);
  f.healthy = true;
  f.saveRuntime({ pid: 2147483647 });
  assert.equal(await f.reader.available(), false);
  f.saveRuntime({ port: 1 });
  assert.equal(await f.reader.available(), false);
  f.saveRuntime({ serverVersion: '0.1.13' });
  assert.equal(await f.reader.available(), false);
  assert.deepEqual(f.errors, []);
});

test('offline requests never open or create the T3 database', async t => {
  const f = await fixture(t);
  fs.rmSync(f.runtimeFile);
  assert.equal(await f.reader.available(), false);
  assert.equal(await f.reader.list(), null);
  assert.equal(await f.reader.read('session'), null);
  assert.equal(f.probes, 0);
  const emptyDir = path.join(path.dirname(f.runtimeFile), 'missing');
  const reader = createT3History({ baseDir: emptyDir, port: 1 });
  assert.equal(await reader.list(), null);
  assert.equal(fs.existsSync(emptyDir), false);
});

test('thread listing paginates parent sessions and preserves archived sessions', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 86; i++) f.thread('root-' + String(i).padStart(3, '0'), { updatedAt: at(i), archived: i === 85 });
  f.thread('child', { lineage: { relationshipToParent: 'subagent', parentThreadId: 'root-000' } });
  f.thread('side', { lineage: { sideChat: true } });
  f.thread('workflow', { lineage: { workflowStep: true } });
  f.thread('deleted', { deleted: true });
  const ids = [];
  let cursor;
  do {
    const page = await f.reader.list({ cursor });
    assert.ok(page.threads.length <= 40);
    ids.push(...page.threads.map(thread => thread.id));
    if (!cursor) {
      assert.deepEqual(page.threads[0], { id: 'root-085', title: '会话 root-085', project: '测试项目', createdAt: at(1), updatedAt: at(85), archived: true });
    }
    cursor = page.nextCursor;
  } while (cursor);
  assert.equal(ids.length, 86);
  assert.equal(new Set(ids).size, 86);
  assert.equal(ids[85], 'root-000');
});

test('history returns recent messages in display order and pages backwards without duplicates', async t => {
  const f = await fixture(t);
  f.thread('session');
  for (let i = 0; i < 173; i++) f.message('message-' + String(i).padStart(3, '0'), 'session', i);
  const page = await f.reader.read('session');
  assert.equal(page.messages.length, 80);
  assert.equal(page.messages[0].id, 'message-093');
  assert.deepEqual(page.messages.at(-1), { id: 'message-172', role: 'assistant', text: 'message-172', createdAt: at(172) });
  const before = await f.reader.read('session', { cursor: page.nextCursor });
  assert.equal(before.messages.length, 80);
  assert.equal(before.messages.at(-1).id, 'message-092');
  const first = await f.reader.read('session', { cursor: before.nextCursor });
  assert.equal(first.messages.length, 13);
  assert.equal(first.messages[0].id, 'message-000');
  assert.equal(first.nextCursor, null);
  await assert.rejects(f.reader.read('absent'), { status: 404 });
});

test('cursors and identifiers are validated and bound to the resource', async t => {
  const f = await fixture(t);
  f.thread('one');
  f.thread('two');
  for (let i = 0; i < 82; i++) f.message('m' + i, 'one', i);
  const page = await f.reader.read('one');
  await assert.rejects(f.reader.read('two', { cursor: page.nextCursor }), { status: 400 });
  await assert.rejects(f.reader.list({ cursor: page.nextCursor }), { status: 400 });
  for (const cursor of ['x', 'a'.repeat(4097), 12, 'eyJ0eXBlIjoidGhyZWFkcyJ9']) {
    await assert.rejects(f.reader.list({ cursor }), { status: 400 });
  }
  await assert.rejects(f.reader.read("session' OR 1=1"), { status: 400 });
});

test('reading is read-only, bounded, and stops exposing records immediately when T3 stops', async t => {
  const f = await fixture(t);
  f.thread('session');
  f.message('long', 'session', 1, '文'.repeat(100000));
  const before = fs.readFileSync(f.databasePath);
  const page = await f.reader.read('session');
  assert.ok(page.messages[0].text.length <= 65537);
  assert.deepEqual(fs.readFileSync(f.databasePath), before);
  assert.equal(fs.existsSync(f.databasePath + '-journal'), false);
  f.saveRuntime({ serviceManaged: false });
  assert.equal(await f.reader.list(), null);
  assert.equal(await f.reader.read('session'), null);
});


test('a hanging loopback endpoint has a bounded availability check', async t => {
  const f = await fixture(t);
  f.healthy = null;
  const started = performance.now();
  assert.equal(await f.reader.available(), false);
  assert.ok(performance.now() - started < 1500);
});

test('history supports imported thread identifiers and equal message timestamps', async t => {
  const f = await fixture(t);
  const id = 'imported:codex:%2Fhome%2Fubuntu:' + 'a'.repeat(125);
  f.thread(id);
  for (let i = 0; i < 82; i++) f.message('same-' + String(i).padStart(3, '0'), id, 1);
  const page = await f.reader.read(id);
  assert.equal(page.thread.id, id);
  assert.equal(page.messages[0].id, 'same-002');
  const earlier = await f.reader.read(id, { cursor: page.nextCursor });
  assert.deepEqual(earlier.messages.map(message => message.id), ['same-000', 'same-001']);
  assert.equal(earlier.nextCursor, null);
});

test('a missing database stays missing and reports only a generic read failure', async t => {
  const f = await fixture(t);
  fs.rmSync(f.databasePath);
  assert.equal(await f.reader.list(), null);
  assert.equal(fs.existsSync(f.databasePath), false);
  assert.deepEqual(f.errors, ['暂时无法读取 T3 Code 会话历史。']);
});

test('large multibyte histories have bounded text pages with no skipped messages', async t => {
  const f = await fixture(t);
  f.thread('large');
  for (let i = 0; i < 20; i++) {
    f.message('large-' + String(i).padStart(3, '0'), 'large', i, '😀'.repeat(65536));
  }
  let cursor;
  const ids = [];
  do {
    const page = await f.reader.read('large', { cursor });
    const bytes = page.messages.reduce((total, message) => total + Buffer.byteLength(message.text, 'utf8'), 0);
    assert.ok(bytes <= 768 * 1024, 'page text must fit within the UTF-8 byte budget');
    assert.ok(page.messages.length > 0 && page.messages.length <= 3);
    ids.unshift(...page.messages.map(message => message.id));
    cursor = page.nextCursor;
  } while (cursor);
  assert.deepEqual(ids, Array.from({ length: 20 }, (_, i) => 'large-' + String(i).padStart(3, '0')));
  f.saveRuntime({ serviceManaged: false });
  assert.equal(await f.reader.read('large'), null);
});
