'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const http = require('node:http');
const test = require('node:test');

const [nodeMajor, nodeMinor] = process.versions.node.split('.').map(Number);
if (nodeMajor < 22 || (nodeMajor === 22 && nodeMinor < 13)) {
  test('remote dashboard requires Node.js 22.13 or newer', { skip: true }, () => {});
} else {

const { createRemoteDashboard } = require('../../scripts/lib/remote-dashboard/server');

class FakeCodex extends EventEmitter {
  constructor(threads = new Map()) {
    super();
    this.ready = false;
    this.calls = [];
    this.responses = [];
    this.threads = threads;
  }

  async start() { this.ready = true; }
  async close() { this.ready = false; }
  respond(id, result) { this.responses.push({ id, result }); }
  reject(id, error) { this.responses.push({ id, error }); }

  notify(method, params) { this.emit('notification', { method, params }); }

  async call(method, params = {}) {
    this.calls.push({ method, params });
    const thread = this.threads.get(params.threadId);
    switch (method) {
      case 'model/list':
        return { data: [{ id: 'test-model', model: 'test-model', displayName: 'Test model', isDefault: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'medium' }] }] };
      case 'account/read': return { account: { type: 'chatgpt', email: 'test@example.invalid' } };
      case 'account/rateLimits/read': return { rateLimits: {} };
      case 'skills/list': return { data: [{ cwd: params.cwds[0], skills: [] }] };
      case 'thread/list': return { data: [...this.threads.values()], nextCursor: null };
      case 'thread/start': {
        const created = { id: randomUUID(), name: null, preview: '', cwd: params.cwd, createdAt: 1, updatedAt: 1, status: { type: 'idle' }, turns: [] };
        this.threads.set(created.id, created);
        return { thread: created, model: 'test-model', modelProvider: 'openai', approvalPolicy: 'on-request', cwd: params.cwd, sandbox: { type: 'workspaceWrite' } };
      }
      case 'thread/resume':
      case 'thread/read':
        if (!thread) throw Object.assign(new Error('Unknown thread'), { code: -32602 });
        return { thread, model: 'test-model', modelProvider: 'openai', approvalPolicy: 'on-request', cwd: thread.cwd, sandbox: { type: 'workspaceWrite' } };
      case 'thread/turns/list': return { data: [...(thread?.turns || [])].reverse(), nextCursor: null };
      case 'thread/goal/get': return { goal: thread?.goal || null };
      case 'thread/goal/set': thread.goal = { objective: params.objective, status: params.status || 'active' }; return { goal: thread.goal };
      case 'thread/goal/clear': thread.goal = null; return {};
      case 'thread/name/set': thread.name = params.name; return {};
      case 'thread/archive': thread.archived = true; return {};
      case 'thread/unarchive': thread.archived = false; return { thread };
      case 'thread/fork': {
        const fork = { ...thread, id: randomUUID(), turns: structuredClone(thread.turns) };
        this.threads.set(fork.id, fork);
        return { thread: fork, model: 'test-model', cwd: fork.cwd };
      }
      case 'turn/start': {
        const turn = { id: randomUUID(), status: 'inProgress', items: [{ id: randomUUID(), type: 'userMessage', content: params.input }] };
        thread.turns.push(turn);
        this.notify('turn/started', { threadId: thread.id, turn });
        return { turn };
      }
      case 'turn/steer': return { turnId: params.expectedTurnId };
      case 'turn/interrupt': {
        const turn = thread.turns.find(item => item.id === params.turnId);
        if (turn) {
          turn.status = 'interrupted';
          this.notify('turn/completed', { threadId: thread.id, turn });
        }
        return {};
      }
      default: throw new Error(`FakeCodex needs a handler for ${method}`);
    }
  }

  complete(threadId, text = '已完成') {
    const thread = this.threads.get(threadId);
    const turn = thread.turns.at(-1);
    const item = { id: randomUUID(), type: 'agentMessage', text };
    turn.items.push(item);
    this.notify('item/completed', { threadId, turnId: turn.id, item });
    turn.status = 'completed';
    this.notify('turn/completed', { threadId, turn });
  }
}

async function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-remote-http-'));
  const project = path.join(dir, 'project');
  fs.mkdirSync(project);
  const key = randomUUID() + randomUUID();
  const accessKeyFile = path.join(dir, 'access-key');
  fs.writeFileSync(accessKeyFile, key, { mode: 0o600 });
  const engine = options.engine || new FakeCodex();
  const config = { port: 0, stateDir: path.join(dir, 'state'), codexHome: path.join(dir, 'codex'), codexCommand: 'codex', accessKeyFile, projects: [{ id: 'project', name: '测试项目', path: project }], ...options.config };
  const app = createRemoteDashboard({ config, engine });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${app.server.address().port}`;
  const context = { app, config, dir, engine, key, origin, cookie: '', csrf: '' };
  t.after(async () => {
    await context.app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return context;
}

async function restart(f) {
  const port = Number(new URL(f.origin).port);
  await f.app.close();
  f.engine = new FakeCodex(f.engine.threads);
  f.app = createRemoteDashboard({ config: f.config, engine: f.engine });
  await new Promise((resolve, reject) => f.app.server.listen(port, '127.0.0.1', resolve).once('error', reject));
}

async function request(f, route, options = {}) {
  const method = options.method || 'GET';
  const headers = { connection: 'close', ...options.headers };
  if (f.cookie) headers.cookie = f.cookie;
  if (method !== 'GET') {
    headers.origin ??= f.origin;
    if (f.csrf) headers['X-ECC-CSRF'] ??= f.csrf;
    headers['content-type'] ??= 'application/json';
  }
  return fetch(f.origin + route, { method, headers, redirect: 'manual', body: options.body === undefined ? undefined : typeof options.body === 'string' ? options.body : JSON.stringify(options.body), signal: options.signal });
}

function rawRequest(f, route, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(f.origin + route, { method, headers }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function login(f) {
  const response = await request(f, '/login', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ key: f.key }).toString() });
  assert.ok([302, 303].includes(response.status), `Login returned ${response.status}`);
  f.cookie = response.headers.get('set-cookie').split(';')[0];
  const bootstrap = await request(f, '/api/remote/bootstrap');
  assert.equal(bootstrap.status, 200);
  const data = await bootstrap.json();
  f.csrf = data.csrf;
  assert.equal(typeof f.csrf, 'string');
  return { cookieHeader: response.headers.get('set-cookie'), data };
}

async function createThread(f) {
  const response = await request(f, '/api/remote/threads', { method: 'POST', body: { projectId: 'project', name: '测试会话', model: 'test-model', effort: 'medium', sandbox: 'workspace-write', mode: 'default' } });
  assert.ok([200, 201].includes(response.status), await response.clone().text());
  const body = await response.json();
  return body.thread;
}

async function until(predicate, message) {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail(message);
}

async function nextSse(response) {
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  return {
    reader,
    async next() {
      while (true) {
        const boundary = pending.indexOf('\n\n');
        if (boundary >= 0) {
          const frame = pending.slice(0, boundary);
          pending = pending.slice(boundary + 2);
          const data = frame.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trim()).join('\n');
          if (data) return { event: frame.match(/^event:\s*(.*)$/m)?.[1], data: JSON.parse(data) };
          continue;
        }
        const { value, done } = await reader.read();
        assert.equal(done, false, 'SSE closed before a snapshot arrived');
        pending += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
      }
    },
  };
}

test('remote dashboard requires a login for APIs and invalidates the session on logout', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  assert.equal((await request(f, '/api/remote/bootstrap')).status, 401);
  const rejected = await request(f, '/login', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'key=wrong' });
  assert.ok([400, 401, 403].includes(rejected.status));
  const { cookieHeader } = await login(f);
  assert.match(cookieHeader, /HttpOnly/i);
  assert.match(cookieHeader, /SameSite=Lax/i);
  assert.match(cookieHeader, /Max-Age=2592000(?:;|$)/i);
  assert.doesNotMatch(cookieHeader, /;\s*Domain=/i);
  assert.match(cookieHeader, /Path=\//i);
  assert.ok(f.cookie.startsWith('ecc_remote='));
  const logout = await request(f, '/logout', { method: 'POST', body: {} });
  assert.ok([200, 302, 303].includes(logout.status));
  assert.match(logout.headers.get('set-cookie'), /Max-Age=0(?:;|$)/i);
  assert.equal((await request(f, '/api/remote/bootstrap')).status, 401);
  await restart(f);
  assert.equal((await request(f, '/api/remote/bootstrap')).status, 401);
});

test('a remembered ECC login expires at 30 days and a fresh login works afterward', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-01-01T00:00:00Z') });
  const f = await fixture(t);
  await login(f);
  const oneDay = 24 * 60 * 60 * 1000;
  t.mock.timers.tick(29 * oneDay);
  assert.equal((await request(f, '/api/remote/bootstrap')).status, 200);
  t.mock.timers.tick(oneDay);
  assert.equal((await request(f, '/api/remote/bootstrap')).status, 401);
  await login(f);
});

test('changing the ECC access key revokes the remembered cookies even if the prior key is later restored', async t => {
  const f = await fixture(t);
  await login(f);
  const priorKey = f.key;
  const priorCookie = f.cookie;
  f.key = randomUUID() + randomUUID();
  fs.writeFileSync(f.config.accessKeyFile, f.key);
  await restart(f);
  assert.equal((await request(f, '/api/remote/bootstrap')).status, 401);
  await login(f);
  f.key = priorKey;
  f.cookie = priorCookie;
  fs.writeFileSync(f.config.accessKeyFile, f.key);
  await restart(f);
  assert.equal((await request(f, '/api/remote/bootstrap')).status, 401);
  await login(f);
});

test('ECC catalog has its own authenticated destination and loads the native skill panel', async t => {
  const f = await fixture(t);
  const requestForCatalog = await request(f, '/catalog');
  assert.equal(requestForCatalog.status, 303);
  assert.equal(requestForCatalog.headers.get('location'), '/login?next=%2Fcatalog');
  const loginPage = await request(f, '/login?next=%2Fcatalog');
  assert.match(await loginPage.text(), /<form action="\/login\?next=%2Fcatalog"/);
  const loginResponse = await request(f, '/login?next=%2Fcatalog', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ key: f.key }).toString(),
  });
  assert.equal(loginResponse.status, 303);
  assert.equal(loginResponse.headers.get('location'), '/catalog');
  f.cookie = loginResponse.headers.get('set-cookie').split(';')[0];
  const catalog = await request(f, '/catalog');
  assert.equal(catalog.status, 200);
  const html = await catalog.text();
  assert.match(html, /<title>ECC 技能目录<\/title>/);
  assert.match(html, /class="panel active" id="panel-skills"/);
  assert.match(html, /href="\/sessions">返回远程会话/);
  const conversations = await request(f, '/sessions');
  assert.match(await conversations.text(), /href="\/catalog">技能目录/);
  const hostile = await request(f, '/login?next=https%3A%2F%2Fexternal.invalid', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ key: f.key }).toString(),
  });
  assert.equal(hostile.headers.get('location'), '/sessions');
});

test('remote dashboard validates origin and CSRF before any thread mutation', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  await login(f);
  const payload = { projectId: 'project' };
  assert.equal((await request(f, '/api/remote/threads', { method: 'POST', body: payload, headers: { origin: 'https://attacker.invalid' } })).status, 403);
  assert.equal((await request(f, '/api/remote/threads', { method: 'POST', body: payload, headers: { 'X-ECC-CSRF': 'invalid' } })).status, 403);
  assert.equal(f.engine.calls.filter(call => call.method === 'thread/start').length, 0);
});

test('remote dashboard throttles wrong login keys while allowing a correct key', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  for (let attempt = 0; attempt < 12; attempt++) {
    const response = await request(f, '/login', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'key=wrong' });
    assert.equal(response.status, attempt < 10 ? 401 : 429);
  }
  await login(f);
  assert.equal((await request(f, '/api/remote/bootstrap')).status, 200);
});

test('remote dashboard accepts only the configured public origin and sets a Secure public cookie', { timeout: 10000 }, async t => {
  const publicOrigin = 'https://ecc.example.invalid';
  const f = await fixture(t, { config: { publicOrigin } });
  const invalid = await rawRequest(f, '/login', { headers: { host: 'other.example.invalid' } });
  assert.equal(invalid.status, 421);
  const response = await rawRequest(f, '/login', { method: 'POST', headers: { host: 'ecc.example.invalid', origin: publicOrigin, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ key: f.key }).toString() });
  assert.equal(response.status, 303);
  assert.match(response.headers['set-cookie'][0], /; Secure(?:;|$)/i);
  f.cookie = response.headers['set-cookie'][0].split(';')[0];
  assert.equal((await rawRequest(f, '/api/remote/bootstrap', { headers: { host: 'ecc.example.invalid', origin: publicOrigin, cookie: f.cookie } })).status, 200);
  assert.equal((await request(f, '/api/remote/bootstrap')).status, 401);
});

test('remote dashboard confines thread creation and thread access to configured projects', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  await login(f);
  const invalid = await request(f, '/api/remote/threads', { method: 'POST', body: { projectId: '../../outside', cwd: os.tmpdir() } });
  assert.ok([400, 404].includes(invalid.status));
  const thread = await createThread(f);
  assert.equal(f.engine.threads.get(thread.id).cwd, f.config.projects[0].path);
  const secret = { id: randomUUID(), cwd: os.tmpdir(), name: 'outside', turns: [] };
  f.engine.threads.set(secret.id, secret);
  const response = await request(f, `/api/remote/threads/${secret.id}`);
  assert.ok([403, 404].includes(response.status));
});

test('remote dashboard rejects workspace traversal and symlinks out of the project', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  await login(f);
  fs.writeFileSync(path.join(f.config.projects[0].path, 'readme.txt'), '项目文件');
  fs.writeFileSync(path.join(f.dir, 'private.txt'), 'outside');
  fs.symlinkSync(path.join(f.dir, 'private.txt'), path.join(f.config.projects[0].path, 'outside.txt'));
  const good = await request(f, '/api/remote/projects/project/file?path=readme.txt');
  assert.equal(good.status, 200);
  assert.equal((await good.json()).text, '项目文件');
  const traversal = await request(f, '/api/remote/projects/project/file?path=..%2Fprivate.txt');
  assert.equal(traversal.status, 400);
  assert.equal((await request(f, '/api/remote/projects/project/file?path=outside.txt')).status, 404);
  fs.writeFileSync(path.join(f.config.projects[0].path, 'binary.bin'), Buffer.from([0, 1, 2]));
  assert.equal((await request(f, '/api/remote/projects/project/file?path=binary.bin')).status, 415);
  const listed = await (await request(f, '/api/remote/projects/project/files')).json();
  assert.ok(listed.entries.some(entry => entry.name === 'readme.txt' && entry.kind === 'file'));
  assert.ok(!listed.entries.some(entry => entry.name === 'outside.txt'));
  assert.deepEqual((await (await request(f, '/api/remote/projects/project/skills')).json()).skills, []);
});

test('remote dashboard sends native Codex input once when an HTTP request is retried', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  await login(f);
  const thread = await createThread(f);
  const body = { id: randomUUID(), text: '检查代码', delivery: 'queue' };
  const routes = `/api/remote/threads/${thread.id}/message`;
  const responses = await Promise.all([request(f, routes, { method: 'POST', body }), request(f, routes, { method: 'POST', body })]);
  for (const response of responses) assert.ok([200, 202].includes(response.status), await response.text());
  await until(() => f.engine.calls.some(call => call.method === 'turn/start'), 'Message did not reach Codex');
  const turns = f.engine.calls.filter(call => call.method === 'turn/start');
  assert.equal(turns.length, 1);
  assert.equal(turns[0].params.threadId, thread.id);
  assert.ok(turns[0].params.input.some(input => input.type === 'text' && input.text.includes('检查代码')));
});

test('remote dashboard queues input behind an active turn and starts it after completion', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  await login(f);
  const thread = await createThread(f);
  const route = `/api/remote/threads/${thread.id}/message`;
  await request(f, route, { method: 'POST', body: { id: randomUUID(), text: '第一条', delivery: 'queue' } });
  await until(() => f.engine.calls.filter(call => call.method === 'turn/start').length === 1, 'First turn did not start');
  await request(f, route, { method: 'POST', body: { id: randomUUID(), text: '第二条', delivery: 'queue' } });
  assert.equal(f.engine.calls.filter(call => call.method === 'turn/start').length, 1);
  f.engine.complete(thread.id);
  await until(() => f.engine.calls.filter(call => call.method === 'turn/start').length === 2, 'Queued turn did not start');
});

test('remote dashboard keeps uncertain delivery visible and does not automatically send it twice', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  await login(f);
  const thread = await createThread(f);
  const call = f.engine.call.bind(f.engine);
  let attempts = 0;
  f.engine.call = async (method, params) => {
    if (method === 'turn/start') {
      attempts++;
      throw Object.assign(new Error('connection lost after write'), { code: 'ECONNRESET' });
    }
    return call(method, params);
  };
  const body = { id: randomUUID(), text: '只提交一次', delivery: 'queue' };
  const route = `/api/remote/threads/${thread.id}`;
  await request(f, route + '/message', { method: 'POST', body });
  await until(() => attempts > 0, 'Message delivery was not attempted');
  const repeated = await request(f, route + '/message', { method: 'POST', body });
  assert.equal((await repeated.json()).state, 'uncertain');
  const snapshot = await (await request(f, route)).json();
  assert.equal(snapshot.queue.find(message => message.id === body.id).state, 'uncertain');
  assert.equal(attempts, 1);
  f.engine.call = call;
  const retry = await request(f, route + '/queue/retry', { method: 'POST', body: { id: body.id } });
  assert.equal(retry.status, 200);
  await until(() => f.engine.calls.some(entry => entry.method === 'turn/start'), 'Explicit message retry was not delivered');
});

test('remote dashboard streams native output deltas and diff updates to connected clients', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  await login(f);
  const thread = await createThread(f);
  const base = `/api/remote/threads/${thread.id}`;
  await request(f, base + '/message', { method: 'POST', body: { id: randomUUID(), text: '输出进度' } });
  await until(() => f.engine.threads.get(thread.id).turns.length > 0, 'Turn did not start');
  const turnId = f.engine.threads.get(thread.id).turns.at(-1).id;
  const stream = await nextSse(await request(f, base + '/events'));
  assert.equal((await stream.next()).event, 'snapshot');
  f.engine.notify('item/started', { threadId: thread.id, turnId, item: { id: 'answer-1', type: 'agentMessage', text: '' } });
  f.engine.notify('item/agentMessage/delta', { threadId: thread.id, turnId, itemId: 'answer-1', delta: '正在检查' });
  f.engine.notify('turn/diff/updated', { threadId: thread.id, turnId, diff: '+new line' });
  const update = await stream.next();
  assert.equal(update.event, 'update');
  assert.ok(update.data.liveTurns.flatMap(turn => turn.items).some(item => item.id === 'answer-1' && item.text === '正在检查'));
  assert.equal(update.data.diff, '+new line');
  await stream.reader.cancel();
});

test('remote dashboard bounds live output while retaining full native history', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  await login(f);
  const thread = await createThread(f);
  const base = `/api/remote/threads/${thread.id}`;
  await request(f, base + '/message', { method: 'POST', body: { id: randomUUID(), text: '完整检查记录' } });
  await until(() => f.engine.threads.get(thread.id).turns.length > 0, 'Turn did not start');
  const turn = f.engine.threads.get(thread.id).turns.at(-1);
  for (let index = 0; index < 100; index++) {
    const item = { id: 'command-' + index, type: 'commandExecution', command: 'test', aggregatedOutput: 'x'.repeat(100000), status: 'completed' };
    turn.items.push(item);
    f.engine.notify('item/completed', { threadId: thread.id, turnId: turn.id, item });
  }
  const stream = await nextSse(await request(f, base + '/events'));
  const snapshot = (await stream.next()).data;
  assert.ok(snapshot.liveTurns[0].items.length <= 40);
  assert.ok(snapshot.liveTurns[0].items.some(item => item.type === 'userMessage'));
  assert.ok(snapshot.liveTurns[0].items.filter(item => item.type === 'commandExecution').every(item => item.aggregatedOutput.length < 30000));
  assert.equal(snapshot.turns[0].items.length, 101);
  assert.equal(snapshot.turns[0].items.at(-1).aggregatedOutput.length, 100000);
  await stream.reader.cancel();
});

test('remote dashboard steers and interrupts the active native turn', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  await login(f);
  const thread = await createThread(f);
  const base = `/api/remote/threads/${thread.id}`;
  await request(f, base + '/message', { method: 'POST', body: { id: randomUUID(), text: '开始', delivery: 'queue' } });
  await until(() => f.engine.threads.get(thread.id).turns.length > 0, 'Turn did not start');
  const activeId = f.engine.threads.get(thread.id).turns.at(-1).id;
  const steer = await request(f, base + '/message', { method: 'POST', body: { id: randomUUID(), text: '补充条件', delivery: 'steer' } });
  assert.ok([200, 202].includes(steer.status));
  await until(() => f.engine.calls.some(call => call.method === 'turn/steer'), 'Steering did not reach Codex');
  assert.equal(f.engine.calls.find(call => call.method === 'turn/steer').params.expectedTurnId, activeId);
  const stop = await request(f, base + '/interrupt', { method: 'POST', body: {} });
  assert.equal(stop.status, 200);
  assert.equal(f.engine.calls.find(call => call.method === 'turn/interrupt').params.turnId, activeId);
});

test('remote dashboard replays pending approvals after SSE reconnect and resolves each only once', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  await login(f);
  const thread = await createThread(f);
  const base = `/api/remote/threads/${thread.id}`;
  await request(f, base + '/message', { method: 'POST', body: { id: randomUUID(), text: '运行检查', delivery: 'queue' } });
  await until(() => f.engine.threads.get(thread.id).turns.length > 0, 'Turn did not start');
  const nativeId = 71;
  f.engine.emit('request', { id: nativeId, method: 'item/commandExecution/requestApproval', params: { threadId: thread.id, turnId: f.engine.threads.get(thread.id).turns.at(-1).id, itemId: 'command-1', command: 'git status', cwd: f.config.projects[0].path, startedAtMs: Date.now() } });
  const stream = await nextSse(await request(f, base + '/events'));
  const snapshot = await stream.next();
  assert.equal(snapshot.event, 'snapshot');
  assert.equal(snapshot.data.requests.length, 1);
  const approval = snapshot.data.requests[0];
  await stream.reader.cancel();
  const reconnected = await nextSse(await request(f, base + '/events'));
  assert.equal((await reconnected.next()).data.requests[0].id, approval.id);
  await reconnected.reader.cancel();
  const answer = await request(f, base + '/approval', { method: 'POST', body: { id: approval.id, decision: 'accept' } });
  assert.equal(answer.status, 200, await answer.clone().text());
  const repeated = await request(f, base + '/approval', { method: 'POST', body: { id: approval.id, decision: 'accept' } });
  assert.ok([404, 409].includes(repeated.status));
  assert.deepEqual(f.engine.responses.filter(response => response.id === nativeId), [{ id: nativeId, result: { decision: 'accept' } }]);
});

test('remote dashboard preserves browser login, names and native history through a server restart', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  await login(f);
  const thread = await createThread(f);
  const base = `/api/remote/threads/${thread.id}`;
  await request(f, base + '/message', { method: 'POST', body: { id: randomUUID(), text: '保存这条消息', delivery: 'queue' } });
  await until(() => f.engine.threads.get(thread.id).turns.length > 0, 'Turn did not start');
  f.engine.complete(thread.id, '持久化回复');
  await request(f, base + '/rename', { method: 'POST', body: { name: '重启后继续' } });
  await restart(f);
  const bootstrap = await request(f, '/api/remote/bootstrap');
  assert.equal(bootstrap.status, 200);
  assert.equal((await bootstrap.json()).csrf, f.csrf);
  assert.equal((await request(f, '/login')).headers.get('location'), '/sessions');
  const response = await request(f, base);
  assert.equal(response.status, 200, await response.clone().text());
  const data = await response.json();
  assert.equal(data.thread.name, '重启后继续');
  assert.ok(data.turns.flatMap(turn => turn.items).some(item => item.type === 'agentMessage' && item.text === '持久化回复'));
  assert.equal((await request(f, base + '/rename', { method: 'POST', body: { name: '保持登录后重命名' } })).status, 200);
});

test('remote dashboard rejects attachment traversal and serves uploaded files only after login', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  await login(f);
  const thread = await createThread(f);
  const route = `/api/remote/threads/${thread.id}/message`;
  const invalid = await request(f, route, { method: 'POST', body: { id: randomUUID(), text: '读取附件', attachments: [{ name: '../escape.txt', mime: 'text/plain', data: Buffer.from('hello').toString('base64') }] } });
  assert.equal(invalid.status, 400);
  assert.equal(f.engine.calls.filter(call => call.method === 'turn/start').length, 0);
  const accepted = await request(f, route, { method: 'POST', body: { id: randomUUID(), text: '读取附件', attachments: [{ name: '说明.txt', mime: 'text/plain', data: Buffer.from('测试附件内容').toString('base64') }] } });
  assert.equal(accepted.status, 200);
  await until(() => f.engine.calls.some(call => call.method === 'turn/start'), 'Attachment message was not delivered');
  const input = f.engine.calls.find(call => call.method === 'turn/start').params.input;
  assert.ok(input.some(item => item.type === 'text' && item.text.includes('说明.txt')));
  const attachmentDirectory = path.join(f.config.stateDir, 'attachments');
  const saved = fs.readdirSync(attachmentDirectory);
  assert.equal(saved.length, 1);
  const id = path.parse(saved[0]).name;
  const download = await request(f, '/api/remote/attachment/' + id);
  assert.equal(download.status, 200);
  assert.equal(await download.text(), '测试附件内容');
  assert.match(download.headers.get('content-disposition'), /^attachment/);
  assert.equal((await request({ ...f, cookie: '' }, '/api/remote/attachment/' + id)).status, 401);
});

test('remote dashboard archives and restores a thread and forks its native history', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  await login(f);
  const thread = await createThread(f);
  const base = `/api/remote/threads/${thread.id}`;
  assert.equal((await request(f, base + '/archive', { method: 'POST', body: { archived: true } })).status, 200);
  assert.equal((await request(f, base + '/message', { method: 'POST', body: { id: randomUUID(), text: '归档后发送' } })).status, 409);
  assert.equal((await request(f, base + '/archive', { method: 'POST', body: { archived: false } })).status, 200);
  const fork = await request(f, base + '/fork', { method: 'POST', body: { name: '分支会话' } });
  assert.equal(fork.status, 200);
  const { thread: created } = await fork.json();
  assert.notEqual(created.id, thread.id);
  assert.equal(created.projectId, thread.projectId);
  const goal = await request(f, base + '/goal', { method: 'POST', body: { objective: '完成代码检查' } });
  assert.equal(goal.status, 200);
  assert.equal((await (await request(f, base)).json()).goal.objective, '完成代码检查');
});

test('a browser can close, reopen and follow an external link to ECC after a service restart', {
  timeout: 30000,
  skip: !process.env.ECC_REMOTE_PLAYWRIGHT,
}, async t => {
  const { chromium } = require(process.env.ECC_REMOTE_PLAYWRIGHT);
  const f = await fixture(t);
  const linkSite = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end('<!doctype html><a href="' + f.origin + '/sessions">ECC</a>');
  });
  await new Promise(resolve => linkSite.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => linkSite.close(resolve)));
  const profile = path.join(f.dir, 'browser');
  const launch = () => chromium.launchPersistentContext(profile, {
    executablePath: process.env.ECC_REMOTE_CHROMIUM, headless: true, args: ['--no-sandbox'],
  });
  let context = await launch();
  try {
    const first = context.pages()[0];
    await first.goto(f.origin);
    await first.getByLabel('访问密钥').fill(f.key);
    await first.getByRole('button', { name: '登录', exact: true }).click();
    await first.locator('#new-thread').waitFor({ timeout: 5000 });
    await context.close();
    context = null;
    await restart(f);
    context = await launch();
    const reopened = context.pages()[0];
    await reopened.goto(`http://localhost:${linkSite.address().port}`);
    await reopened.getByRole('link', { name: 'ECC', exact: true }).click();
    await reopened.locator('#new-thread').waitFor({ timeout: 5000 });
    assert.equal(reopened.url(), f.origin + '/sessions');
  } finally {
    await context?.close();
  }
});

test('remote dashboard browser keeps approval and conversation state through a reload on a phone viewport', {
  timeout: 30000,
  skip: !process.env.ECC_REMOTE_PLAYWRIGHT,
}, async t => {
  const { chromium } = require(process.env.ECC_REMOTE_PLAYWRIGHT);
  const f = await fixture(t);
  const browser = await chromium.launch({ executablePath: process.env.ECC_REMOTE_CHROMIUM, headless: true, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(f.origin + '/catalog');
  await page.getByLabel('访问密钥').fill(f.key);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.waitForURL('**/catalog');
  await page.locator('#panel-skills.active #sg').waitFor();
  await page.getByRole('link', { name: '返回远程会话' }).click();
  await page.getByRole('link', { name: '技能目录', exact: true }).click();
  await page.waitForURL('**/catalog');
  await page.locator('#panel-skills.active #sg').waitFor();
  await page.getByRole('link', { name: '返回远程会话' }).click();
  t.diagnostic('Browser signed in and navigated between the catalog and sessions');
  await page.locator('#empty-new-thread').click();
  await page.locator('#new-name').fill('手机上的会话');
  await page.locator('#create-thread').click();
  t.diagnostic('Browser created a thread');
  await page.locator('#message').fill('检查项目并等待审批');
  await page.locator('#send').click();
  await until(() => f.engine.calls.some(call => call.method === 'turn/start'), 'Browser message did not reach Codex');
  t.diagnostic('Browser message reached Codex');
  const thread = [...f.engine.threads.values()][0];
  const nativeId = 81;
  f.engine.emit('request', { id: nativeId, method: 'item/commandExecution/requestApproval', params: { threadId: thread.id, turnId: thread.turns.at(-1).id, itemId: 'command-2', command: 'git status', cwd: f.config.projects[0].path, startedAtMs: Date.now() } });
  await page.getByText('git status', { exact: false }).waitFor();
  t.diagnostic('Browser displayed approval');
  await page.reload();
  await page.getByText('git status', { exact: false }).waitFor();
  t.diagnostic('Browser restored approval after reload');
  await page.locator('#approval-list').getByRole('button', { name: /允许|批准/, exact: false }).first().click();
  await until(() => f.engine.responses.some(response => response.id === nativeId), 'Approval did not reach Codex');
  f.engine.complete(thread.id, '检查完成。<script>window.invalid = true</script>');
  await page.getByText('检查完成。<script>window.invalid = true</script>', { exact: false }).waitFor();
  assert.equal(await page.evaluate(() => window.invalid), undefined);
  await page.reload();
  await page.getByText('检查完成。<script>window.invalid = true</script>', { exact: false }).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
  assert.deepEqual(errors, []);
});

module.exports = { FakeCodex, fixture, login, request, createThread, nextSse };
}
