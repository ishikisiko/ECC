'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { once } = require('node:events');
const { mkdtempSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { CodexConnection } = require('../../scripts/lib/remote-dashboard/codex');

const FIXTURE = `
const readline = require('node:readline');
const input = readline.createInterface({input:process.stdin});
input.on('line', line => {
 const msg=JSON.parse(line);
 if (msg.method === 'initialized') return;
 if (msg.method === 'hang') return;
 if (msg.method === 'exit') return process.exit(7);
 if (msg.method === 'invalid') return process.stdout.write('not-json\\n');
 if (msg.method === 'array') return process.stdout.write('[]\\n');
 if (msg.method === 'incomplete') return process.stdout.write(JSON.stringify({id:msg.id})+'\\n');
 if (msg.method === 'late') process.stdout.write(JSON.stringify({id:999999,result:{}})+'\\n');
 if (msg.method === 'oversize') return process.stdout.write('x'.repeat(17 * 1024 * 1024));
 if (msg.method === 'error') return process.stdout.write(JSON.stringify({id:msg.id,error:{code:-32602,message:'Invalid params',data:{field:'x'}}})+'\\n');
 if (msg.method === 'notify') process.stdout.write(JSON.stringify({method:'turn/completed',params:{threadId:'thread'}})+'\\n');
 if (msg.method === 'request') process.stdout.write(JSON.stringify({id:'approval-1',method:'item/fileChange/requestApproval',params:{threadId:'thread'}})+'\\n');
 if (msg.method === undefined) return process.stdout.write(JSON.stringify({method:'received',params:msg})+'\\n');
 process.stdout.write(JSON.stringify({id:msg.id,result:msg.method==='initialize'?{userAgent:'fixture'}:{echo:msg.params}})+'\\n');
});
`;

function connection(t, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'ecc-codex-test-'));
  const file = join(directory, 'server.cjs');
  writeFileSync(file, FIXTURE);
  const conn = new CodexConnection({ command: [process.execPath, file], cwd: directory, ...options });
  t.after(async () => { await conn.close(); rmSync(directory, { recursive: true, force: true }); });
  return conn;
}

test('stdio connection initializes once and routes replies, notifications and requests', async t => {
  const conn = connection(t);
  assert.equal(conn.ready, false);
  await Promise.all([conn.start(), conn.start()]);
  assert.equal(conn.ready, true);
  assert.deepEqual(await conn.call('echo', { text: 'hello' }), { echo: { text: 'hello' } });
  const notification = once(conn, 'notification');
  await conn.call('notify');
  assert.equal((await notification)[0].method, 'turn/completed');
  const request = once(conn, 'request');
  await conn.call('request');
  assert.equal((await request)[0].id, 'approval-1');
  const response = once(conn, 'notification');
  conn.respond('approval-1', { decision: 'accept' });
  assert.deepEqual((await response)[0].params, { id: 'approval-1', result: { decision: 'accept' } });
  const rejection = once(conn, 'notification');
  conn.reject('approval-2', { code: -32601, message: 'Unsupported' });
  assert.deepEqual((await rejection)[0].params.error, { code: -32601, message: 'Unsupported' });
});

test('native protocol errors and request timeouts reject without retrying', async t => {
  const conn = connection(t);
  await conn.start();
  await assert.rejects(conn.call('error'), error => error.code === -32602 && error.data.field === 'x');
  await assert.rejects(conn.call('hang', {}, { timeout: 30 }), error => error.code === 'ETIMEDOUT');
  assert.equal(conn.ready, true);
  assert.deepEqual(await conn.call('echo'), { echo: {} });
});

test('child failure rejects outstanding work, emits offline once and permits restart', async t => {
  const conn = connection(t);
  await conn.start();
  let offlineCount = 0;
  conn.on('offline', () => offlineCount++);
  const pending = assert.rejects(conn.call('hang'), error => error.code === 'EOFFLINE');
  await assert.rejects(conn.call('exit'), error => error.code === 'EOFFLINE');
  await pending;
  assert.equal(conn.ready, false);
  assert.equal(offlineCount, 1);
  await conn.start();
  assert.equal(conn.ready, true);
});

test('malformed protocol and oversized output fail closed', async t => {
  const conn = connection(t);
  await conn.start();
  await assert.rejects(conn.call('invalid'), error => error.code === 'EPROTOCOL');
  assert.equal(conn.ready, false);
  await conn.start();
  await assert.rejects(conn.call('oversize'), error => error.code === 'EPROTOCOL');
  assert.equal(conn.ready, false);
});

test('close rejects pending work and prevents writes until restarted', async t => {
  const conn = connection(t);
  await conn.start();
  const pending = assert.rejects(conn.call('hang'), error => error.code === 'EOFFLINE');
  await conn.close();
  await pending;
  await assert.rejects(conn.call('echo'), error => error.code === 'EOFFLINE');
  assert.throws(() => conn.respond('approval', {}), error => error.code === 'EOFFLINE');
  await conn.start();
  assert.equal(conn.ready, true);
});

test('missing executable reports a bounded startup error', async t => {
  const conn = connection(t, { command: '/nonexistent/ecc-codex' });
  let count = 0;
  conn.on('offline', () => count++);
  await assert.rejects(conn.start(), error => error.code === 'EOFFLINE');
  assert.equal(count, 1);
  assert.equal(conn.ready, false);
});


test('queue and size limits reject work before writing an unbounded request', async t => {
  const conn = connection(t);
  await conn.start();
  await assert.rejects(conn.call('', {}), TypeError);
  await assert.rejects(conn.call('echo', {}, { timeout: 0 }), TypeError);
  await assert.rejects(conn.call('echo', { text: 'x'.repeat(17 * 1024 * 1024) }), error => error.code === 'ETOOBIG');
  const calls = Array.from({ length: 256 }, () => conn.call('hang').catch(error => error.code));
  await assert.rejects(conn.call('echo'), error => error.code === 'EBUSY');
  await conn.close();
  assert.deepEqual(new Set(await Promise.all(calls)), new Set(['EOFFLINE']));
});

test('invalid response envelopes fail the connection and unmatched replies are ignored', async t => {
  const conn = connection(t);
  await conn.start();
  await conn.call('late');
  await assert.rejects(conn.call('incomplete'), error => error.code === 'EPROTOCOL');
  await conn.start();
  await assert.rejects(conn.call('array'), error => error.code === 'EPROTOCOL');
});
