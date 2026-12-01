'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const test = require('node:test');
const { createWorkflowSurface, validateDefinition } = require('../../scripts/lib/remote-dashboard/workflow-surface');

const definition = () => ({
  name: 'review', title: '项目检查', version: 1, projectId: 'fixture', sandbox: 'read-only',
  steps: [{ name: '检查', type: 'agent', prompt: '检查项目。' }, { name: '确认', type: 'approval', question: '是否继续？' }],
});

async function fixture(t) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-workflow-'));
  const config = { stateDir, projects: new Map([['fixture', { id: 'fixture', name: '验收项目', path: stateDir }]]) };
  const threads = new Map();
  const messages = new Map();
  let completed = true;
  let failed = false;
  let delayStart = false;
  const delayedStarts = new Map();
  const failedThreads = new Set();
  const calls = [];
  const sessions = {
    draining: new Map(),
    state: { message: id => messages.get(id) },
    async create(body) {
      calls.push({ action: 'create', body });
      if (!threads.has(body.creationId)) threads.set(body.creationId, { id: randomUUID(), ...body });
      return threads.get(body.creationId);
    },
    async mutate(threadId, action, body) {
      calls.push({ action, threadId, body });
      if (action === 'message' && !messages.has(body.id)) {
        const message = { ...body, threadId, state: delayStart ? 'sending' : 'sent' };
        messages.set(body.id, message);
        if (delayStart) {
          const pending = new Promise(resolve => delayedStarts.set(threadId, () => {
            message.state = 'sent';
            completed = false;
            delayedStarts.delete(threadId);
            resolve();
          })).finally(() => sessions.draining.delete(threadId));
          sessions.draining.set(threadId, pending);
        }
      }
      if (action === 'interrupt') completed = true;
      return { ok: true };
    },
    update(threadId) {
      if (delayedStarts.has(threadId)) return {
        thread: { id: threadId }, activeTurn: null, queue: [...messages.values()].filter(message => message.threadId === threadId), liveTurns: [],
      };
      if (failed) failedThreads.add(threadId);
      return { thread: { id: threadId }, activeTurn: completed ? null : 'turn', queue: [], liveTurns: [{
        id: 'turn', status: failedThreads.has(threadId) ? 'failed' : completed ? 'completed' : 'inProgress', items: [{ type: 'agentMessage', text: '检查通过。' }],
      }] };
    },
  };
  let surface = createWorkflowSurface({ sessions, config });
  const server = http.createServer((req, res) => {
    surface.handle(req, res, new URL(req.url, 'http://localhost')).catch(error => {
      res.writeHead(error.status || 500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: error.message }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port + '/api/remote/workflows/';
  const request = async (action, body) => {
    const response = await fetch(origin + action, {
      method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() };
  };
  t.after(async () => { await surface.close(); await new Promise(resolve => server.close(resolve)); fs.rmSync(stateDir, { recursive: true, force: true }); });
  return {
    config, request, calls, sessions,
    complete() { completed = true; failed = false; },
    hold() { completed = false; },
    fail() { failed = true; },
    delayStart() { delayStart = true; },
    releaseStart() { for (const release of delayedStarts.values()) release(); },
    async restart() { await surface.close(); surface = createWorkflowSurface({ sessions, config }); },
  };
}

async function until(f, predicate) {
  for (let i = 0; i < 120; i += 1) {
    const value = (await f.request('snapshot')).body;
    if (predicate(value)) return value;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail('Workflow did not reach its expected state');
}

test('definitions restrict projects and steps and never evaluate JavaScript', async t => {
  const f = await fixture(t);
  assert.throws(() => validateDefinition(JSON.stringify({ ...definition(), projectId: '../outside' }), f.config.projects), /配置的项目/);
  assert.throws(() => validateDefinition(JSON.stringify({ ...definition(), steps: [{ name: 'shell', type: 'shell', command: 'echo bad' }] }), f.config.projects), /agent 和 approval/);
  const invalid = await f.request('save', { name: '../../outside.json', source: JSON.stringify(definition()) });
  assert.equal(invalid.body.changed, false);
  const code = await f.request('save', { name: 'code.json', source: 'process.exit(1)' });
  assert.equal(code.body.changed, false);
  const saved = await f.request('save', { name: 'review.json', source: JSON.stringify(definition()) });
  assert.equal(saved.body.changed, true);
  const files = (await f.request('definitions')).body;
  assert.equal(files.files[0].workflows[0], 'review@1');
  assert.equal(files.files[0].source, JSON.stringify(definition()));
});

test('manual starts are idempotent, execute Codex steps and pause for a durable approval', async t => {
  const f = await fixture(t);
  await f.request('save', { name: 'review.json', source: JSON.stringify(definition()) });
  const body = { name: 'review', requestId: randomUUID() };
  const first = await f.request('start', body);
  const repeated = await f.request('start', body);
  assert.equal(first.body.runId, repeated.body.runId);
  let value = await until(f, snapshot => snapshot.runs[0]?.status === 'waiting');
  assert.equal(value.questions[0].request.title, '是否继续？');
  assert.equal(f.calls.filter(call => call.action === 'create').length, 1);
  assert.equal(f.calls.find(call => call.action === 'create').body.sandbox, 'read-only');
  assert.equal(f.calls.find(call => call.action === 'message').body.text, '检查项目。');
  const details = (await f.request('get?runId=' + first.body.runId)).body;
  assert.equal(details.steps[0].result, '检查通过。');
  await f.restart();
  value = (await f.request('snapshot')).body;
  assert.equal(value.questions.length, 1);
  assert.equal(value.runs[0].status, 'waiting');
  const answered = await f.request('answer', { runId: first.body.runId, name: '确认', choice: '继续' });
  assert.equal(answered.status, 200);
  await until(f, snapshot => snapshot.runs[0]?.status === 'completed');
  assert.equal((await f.request('counts')).body.needsYou, 0);
});

test('a running step resumes after restart with the same message and cancellation interrupts its thread', async t => {
  const f = await fixture(t);
  f.hold();
  await f.request('save', { name: 'review.json', source: JSON.stringify(definition()) });
  const started = await f.request('start', { name: 'review', requestId: randomUUID() });
  await until(f, () => f.calls.some(call => call.action === 'message'));
  const initialMessage = f.calls.find(call => call.action === 'message').body.id;
  await f.restart();
  await until(f, () => f.calls.filter(call => call.action === 'message').length > 1);
  assert.equal(f.calls.filter(call => call.action === 'create').length, 1);
  assert.ok(f.calls.filter(call => call.action === 'message').every(call => call.body.id === initialMessage));
  await f.request('cancel', { runId: started.body.runId });
  assert.equal((await f.request('snapshot')).body.runs[0].status, 'cancelled');
  assert.equal(f.calls.filter(call => call.action === 'interrupt').length, 1);
  await f.restart();
  assert.equal((await f.request('snapshot')).body.runs[0].status, 'cancelled');
});

test('resuming a definitively failed agent step makes an explicit new attempt', async t => {
  const f = await fixture(t);
  f.fail();
  await f.request('save', { name: 'review.json', source: JSON.stringify(definition()) });
  const started = await f.request('start', { name: 'review', requestId: randomUUID() });
  await until(f, snapshot => snapshot.runs[0]?.status === 'paused');
  const initialMessage = f.calls.find(call => call.action === 'message').body.id;
  f.complete();
  const resumed = await f.request('resume', { runId: started.body.runId });
  assert.equal(resumed.status, 200);
  await until(f, snapshot => snapshot.runs[0]?.status === 'waiting');
  const creates = f.calls.filter(call => call.action === 'create');
  assert.equal(creates.length, 2);
  assert.notEqual(creates[0].body.creationId, creates[1].body.creationId);
  assert.notEqual(f.calls.filter(call => call.action === 'message').at(-1).body.id, initialMessage);
  assert.equal((await f.request('get?runId=' + started.body.runId)).body.steps[0].attempts, 2);
});

test('cancelling during a delayed turn start waits and interrupts only the workflow turn once', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  f.delayStart();
  f.sessions.draining.set('unrelated-thread', new Promise(() => {}));
  await f.request('save', { name: 'review.json', source: JSON.stringify(definition()) });
  const started = await f.request('start', { name: 'review', requestId: randomUUID() });
  await until(f, () => f.calls.some(call => call.action === 'message'));
  const message = f.calls.find(call => call.action === 'message');
  assert.equal(f.sessions.state.message(message.body.id).state, 'sending');
  let cancelCompleted = false;
  const cancel = f.request('cancel', { runId: started.body.runId }).then(result => { cancelCompleted = true; return result; });
  const repeated = f.request('cancel', { runId: started.body.runId });
  await until(f, snapshot => snapshot.runs[0]?.status === 'cancelled');
  assert.equal(cancelCompleted, false);
  assert.equal(f.calls.filter(call => call.action === 'interrupt').length, 0);
  f.releaseStart();
  const results = await Promise.all([cancel, repeated]);
  assert.ok(results.every(result => result.status === 200));
  const interrupts = f.calls.filter(call => call.action === 'interrupt');
  assert.equal(interrupts.length, 1);
  assert.equal(interrupts[0].threadId, message.threadId);
  assert.equal((await f.request('snapshot')).body.runs[0].status, 'cancelled');
});

test('cancellation preserves a later active turn in the linked conversation', async t => {
  const f = await fixture(t);
  f.hold();
  await f.request('save', { name: 'review.json', source: JSON.stringify(definition()) });
  const started = await f.request('start', { name: 'review', requestId: randomUUID() });
  await until(f, () => f.calls.some(call => call.action === 'message'));
  f.sessions.update = threadId => ({
    thread: { id: threadId }, activeTurn: 'later-turn', queue: [], liveTurns: [
      { id: 'turn', status: 'completed', items: [] },
      { id: 'later-turn', status: 'inProgress', items: [] },
    ],
  });
  const result = await f.request('cancel', { runId: started.body.runId });
  assert.equal(result.status, 200);
  assert.equal(f.calls.filter(call => call.action === 'interrupt').length, 0);
});
