'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { RemoteSessions } = require('../../scripts/lib/remote-dashboard/sessions');
const { RemoteState } = require('../../scripts/lib/remote-dashboard/state');

class TestCodex extends EventEmitter {
  constructor() { super(); this.calls = []; this.ready = false; }
  async start() { this.ready = true; }
  async close() { this.ready = false; }
  async call(method, params) {
    this.calls.push({ method, params });
    if (method === 'thread/start') this.beforeStart?.(params);
    if (method === 'thread/start' && this.failure) throw this.failure;
    if (method === 'thread/start' || method === 'thread/fork') {
      return { thread: { id: randomUUID(), createdAt: 1, updatedAt: 1 } };
    }
    if (method === 'turn/start') return { turn: { id: randomUUID(), status: 'inProgress', items: [] } };
    return {};
  }
}

function git(project, args) {
  return execFileSync('git', ['-C', project, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function fixture(t, { repository = true } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-own-worktrees-')));
  const projectPath = path.join(dir, 'project');
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(projectPath);
  fs.mkdirSync(stateDir);
  if (repository) {
    git(projectPath, ['init', '-b', 'main']);
    git(projectPath, ['config', 'user.name', 'ECC Test']);
    git(projectPath, ['config', 'user.email', 'ecc-test@example.invalid']);
    fs.writeFileSync(path.join(projectPath, 'version.txt'), 'main\n');
    git(projectPath, ['add', '.']);
    git(projectPath, ['commit', '-m', 'main']);
    git(projectPath, ['checkout', '-b', 'feature']);
    fs.writeFileSync(path.join(projectPath, 'version.txt'), 'feature\n');
    git(projectPath, ['commit', '-am', 'feature']);
    git(projectPath, ['checkout', 'main']);
  }
  const project = { id: 'project', name: '测试项目', path: projectPath };
  const state = new RemoteState(stateDir);
  const engine = new TestCodex();
  const errors = [];
  const sessions = new RemoteSessions({
    config: { stateDir, projects: new Map([[project.id, project]]) }, state, engine,
    files: { publicTurn: value => value }, reportError: error => errors.push(error),
  });
  t.after(async () => {
    await sessions.close();
    state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, project, stateDir, state, engine, errors, sessions };
}

test('ECC lists committed local branches and keeps plain session launches in the project', async t => {
  const f = fixture(t);
  assert.deepEqual(await f.sessions.branches('project'), { available: true, current: 'main', defaultBranch: 'main', branches: ['feature', 'main'] });
  const thread = await f.sessions.create({ projectId: 'project' });
  assert.equal(thread.workspace, 'project');
  assert.equal(thread.workingDir, f.project.path);
  assert.equal(thread.pinned, false);
  assert.deepEqual(f.engine.calls.find(call => call.method === 'thread/start').params.runtimeWorkspaceRoots, [f.project.path]);
});

test('worktree launches select the base branch and persist cwd across resume, turns and forks', async t => {
  const f = fixture(t);
  const thread = await f.sessions.create({ projectId: 'project', workspace: 'worktree', baseBranch: 'feature' });
  assert.equal(thread.workspace, 'worktree');
  assert.equal(thread.baseBranch, 'feature');
  assert.match(thread.branch, /^ecc\/[0-9a-f-]{36}$/);
  assert.equal(fs.readFileSync(path.join(thread.workingDir, 'version.txt'), 'utf8'), 'feature\n');
  assert.equal(git(f.project.path, ['branch', '--show-current']), 'main');
  assert.equal(f.engine.calls.find(call => call.method === 'thread/start').params.cwd, thread.workingDir);
  assert.equal(f.sessions.workingProject(thread).path, thread.workingDir);
  f.sessions.view(thread.id).loaded = false;
  await f.sessions.activate(f.state.thread(thread.id));
  assert.equal(f.engine.calls.find(call => call.method === 'thread/resume').params.cwd, thread.workingDir);
  f.state.saveMessage({ id: randomUUID(), threadId: thread.id, text: '继续', options: thread, skills: [], attachments: [], delivery: 'queue', createdAt: 1, state: 'queued' });
  await f.sessions.drainOne(thread.id);
  assert.deepEqual(f.engine.calls.find(call => call.method === 'turn/start').params.sandboxPolicy.writableRoots, [thread.workingDir]);
  const fork = (await f.sessions.fork(thread, {})).thread;
  assert.equal(fork.workingDir, thread.workingDir);
  assert.equal(fork.workspace, 'worktree');
  assert.equal(f.engine.calls.find(call => call.method === 'thread/fork').params.cwd, thread.workingDir);
});

test('concurrent worktree launches own different paths and branches', async t => {
  const f = fixture(t);
  const [one, two] = await Promise.all([
    f.sessions.create({ projectId: 'project', workspace: 'worktree' }),
    f.sessions.create({ projectId: 'project', workspace: 'worktree' }),
  ]);
  assert.notEqual(one.workingDir, two.workingDir);
  assert.notEqual(one.branch, two.branch);
  assert.equal(fs.readFileSync(path.join(one.workingDir, 'version.txt'), 'utf8'), 'main\n');
  assert.equal(fs.readFileSync(path.join(two.workingDir, 'version.txt'), 'utf8'), 'main\n');
});

test('non-git projects retain plain launches and reject isolated worktrees', async t => {
  const f = fixture(t, { repository: false });
  assert.deepEqual(await f.sessions.branches('project'), { available: false, current: null, defaultBranch: null, branches: [] });
  await f.sessions.create({ projectId: 'project' });
  await assert.rejects(f.sessions.create({ projectId: 'project', workspace: 'worktree' }), error => error.status === 409);
});

test('invalid workspace and branch choices fail before creating a native thread', async t => {
  const f = fixture(t);
  for (const body of [
    { workspace: 'external' },
    { workspace: 'worktree', baseBranch: '--orphan' },
    { workspace: 'worktree', baseBranch: 'main~1' },
    { workspace: 'worktree', baseBranch: 'missing' },
    { workspace: 'worktree', baseBranch: 9 },
  ]) await assert.rejects(f.sessions.create({ projectId: 'project', ...body }), error => error.status === 400);
  assert.equal(f.engine.calls.filter(call => call.method === 'thread/start').length, 0);
  assert.equal(git(f.project.path, ['worktree', 'list', '--porcelain']).split('\n').filter(line => line.startsWith('worktree ')).length, 1);
});

test('a refused native start cleans only its empty worktree and branch', async t => {
  const f = fixture(t);
  f.engine.failure = Object.assign(new Error('start refused'), { code: -32602 });
  await assert.rejects(f.sessions.create({ projectId: 'project', workspace: 'worktree' }), /start refused/);
  assert.equal(f.state.threads().length, 0);
  assert.equal(git(f.project.path, ['for-each-ref', '--format=%(refname)', 'refs/heads/ecc/']), '');
  assert.equal(git(f.project.path, ['worktree', 'list', '--porcelain']).split('\n').filter(line => line.startsWith('worktree ')).length, 1);
});

test('an uncertain native start preserves the potentially active worktree', async t => {
  const f = fixture(t);
  f.engine.failure = Object.assign(new Error('start timed out'), { code: 'ETIMEDOUT' });
  await assert.rejects(f.sessions.create({ projectId: 'project', workspace: 'worktree' }), /start timed out/);
  const worktreePath = f.engine.calls.find(call => call.method === 'thread/start').params.cwd;
  assert.equal(fs.existsSync(path.join(worktreePath, 'version.txt')), true);
  assert.match(git(f.project.path, ['for-each-ref', '--format=%(refname)', 'refs/heads/ecc/']), /refs\/heads\/ecc\//);
});

test('a refused launch preserves files created in its working tree, including ignored files', async t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.project.path, '.gitignore'), 'generated.txt\n');
  git(f.project.path, ['add', '.gitignore']);
  git(f.project.path, ['commit', '-m', 'save generated pattern']);
  f.engine.failure = Object.assign(new Error('start refused'), { code: -32602 });
  f.engine.beforeStart = params => {
    fs.writeFileSync(path.join(params.cwd, 'generated.txt'), 'retained user data\n');
  };
  await assert.rejects(f.sessions.create({ projectId: 'project', workspace: 'worktree' }), /start refused/);
  const workingDir = f.engine.calls.find(call => call.method === 'thread/start').params.cwd;
  assert.equal(fs.readFileSync(path.join(workingDir, 'generated.txt'), 'utf8'), 'retained user data\n');
});

test('persisted worktree directories are validated and missing worktrees never resume in the main project', async t => {
  const f = fixture(t);
  const thread = await f.sessions.create({ projectId: 'project', workspace: 'worktree' });
  f.sessions.view(thread.id).loaded = false;
  git(f.project.path, ['worktree', 'remove', thread.workingDir]);
  await assert.rejects(f.sessions.activate(thread), error => error.status === 409);
  assert.equal(f.engine.calls.filter(call => call.method === 'thread/resume').length, 0);
  assert.throws(() => f.sessions.workingProject({ ...thread, workingDir: f.project.path }), error => error.status === 409);
});

test('worktree storage symlinks are rejected before Git creates a branch', async t => {
  const f = fixture(t);
  fs.symlinkSync(f.project.path, path.join(f.stateDir, 'worktrees'), 'dir');
  await assert.rejects(f.sessions.create({ projectId: 'project', workspace: 'worktree' }), error => error.status === 409);
  assert.equal(f.engine.calls.filter(call => call.method === 'thread/start').length, 0);
  assert.equal(git(f.project.path, ['for-each-ref', '--format=%(refname)', 'refs/heads/ecc/']), '');
});

test('pinning persists without a running Codex and old sessions use their project cwd', async t => {
  const f = fixture(t);
  const thread = f.state.saveThread({ id: randomUUID(), projectId: 'project', name: '已有会话', archived: false, updatedAt: 1 });
  assert.equal(f.sessions.workingProject(thread).path, f.project.path);
  const pinned = await f.sessions.mutate(thread.id, 'pin', { pinned: true });
  assert.equal(pinned.thread.pinned, true);
  assert.equal(f.state.thread(thread.id).pinned, true);
  assert.equal(f.engine.ready, false);
  await assert.rejects(f.sessions.mutate(thread.id, 'pin', { pinned: 'yes' }), error => error.status === 400);
  assert.equal((await f.sessions.mutate(thread.id, 'pin', { pinned: false })).thread.pinned, false);
});

test('creation IDs coalesce concurrent worktree requests and survive a session manager restart', async t => {
  const f = fixture(t);
  const body = { creationId: randomUUID(), projectId: 'project', workspace: 'worktree', baseBranch: 'main', model: 'test-model', effort: 'high' };
  const [first, repeated] = await Promise.all([f.sessions.create(body), f.sessions.create({ ...body })]);
  assert.equal(first.id, repeated.id);
  assert.equal(f.engine.calls.filter(call => call.method === 'thread/start').length, 1);
  assert.equal(git(f.project.path, ['worktree', 'list', '--porcelain']).split('\n').filter(line => line.startsWith('worktree ')).length, 2);
  const otherState = new RemoteState(f.stateDir);
  const nextEngine = new TestCodex();
  const next = new RemoteSessions({ config: f.sessions.config, state: otherState, engine: nextEngine, files: f.sessions.files, reportError: error => f.errors.push(error) });
  try {
    const persisted = await next.create({ ...body });
    assert.equal(persisted.id, first.id);
    assert.equal(persisted.workingDir, first.workingDir);
    assert.equal(nextEngine.calls.length, 0);
    assert.equal(nextEngine.ready, false);
  } finally {
    await next.close();
    otherState.close();
  }
});

test('a creation ID cannot be reused for another workspace, branch, model or project', async t => {
  const f = fixture(t);
  const body = { creationId: randomUUID(), projectId: 'project', workspace: 'worktree', baseBranch: 'main', model: 'test-model' };
  await f.sessions.create(body);
  const other = { ...f.project, id: 'other' };
  f.sessions.config.projects.set(other.id, other);
  for (const change of [{ workspace: 'project' }, { baseBranch: 'feature' }, { model: 'other-model' }, { projectId: 'other' }, { serviceTier: 'priority' }]) {
    await assert.rejects(f.sessions.create({ ...body, ...change }), error => error.status === 409);
  }
  await assert.rejects(f.sessions.create({ ...body, creationId: '../outside' }), error => error.status === 400);
  assert.equal(f.engine.calls.filter(call => call.method === 'thread/start').length, 1);
});

test('uncertain creation IDs stay reserved across retries while a definitive rejection can retry', async t => {
  const f = fixture(t);
  const uncertain = { creationId: randomUUID(), projectId: 'project', workspace: 'worktree', baseBranch: 'main' };
  f.engine.failure = Object.assign(new Error('start timed out'), { code: 'ETIMEDOUT' });
  await assert.rejects(f.sessions.create(uncertain), error => error.code === 'ETIMEDOUT' && !error.publicCode);
  delete f.engine.failure;
  await assert.rejects(f.sessions.create(uncertain), error => error.status === 409);
  assert.equal(f.engine.calls.filter(call => call.method === 'thread/start').length, 1);
  const reopened = new RemoteState(f.stateDir);
  const nextEngine = new TestCodex();
  const nextSessions = new RemoteSessions({ config: f.sessions.config, state: reopened, engine: nextEngine, files: f.sessions.files, reportError: error => f.errors.push(error) });
  try {
    await assert.rejects(nextSessions.create(uncertain), error => error.status === 409);
    assert.equal(nextEngine.calls.length, 0);
  } finally {
    await nextSessions.close();
    reopened.close();
  }
  const refused = { ...uncertain, creationId: randomUUID() };
  f.engine.failure = Object.assign(new Error('start refused'), { code: -32602 });
  await assert.rejects(f.sessions.create(refused), error => error.code === -32602 && error.publicCode === 'thread_creation_retryable');
  delete f.engine.failure;
  const retried = await f.sessions.create(refused);
  assert.equal(retried.workspace, 'worktree');
  assert.equal(f.engine.calls.filter(call => call.method === 'thread/start').length, 3);
});

test('new worktrees prefer the validated repository default branch over the current branch', async t => {
  const f = fixture(t);
  git(f.project.path, ['checkout', 'feature']);
  const fallback = await f.sessions.branches('project');
  assert.equal(fallback.current, 'feature');
  assert.equal(fallback.defaultBranch, 'main');
  const started = await f.sessions.create({ projectId: 'project', workspace: 'worktree' });
  assert.equal(started.baseBranch, 'main');
  git(f.project.path, ['update-ref', 'refs/remotes/origin/feature', 'refs/heads/feature']);
  git(f.project.path, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/feature']);
  assert.equal((await f.sessions.branches('project')).defaultBranch, 'feature');
  git(f.project.path, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/missing-local']);
  assert.equal((await f.sessions.branches('project')).defaultBranch, 'main');
});

test('a rejected workspace preparation releases its creation ID for a corrected attempt', async t => {
  const f = fixture(t);
  const directory = path.join(f.stateDir, 'no-git');
  fs.mkdirSync(directory);
  f.sessions.config.projects.set('no-git', { id: 'no-git', name: 'No Git', path: directory });
  const body = { creationId: randomUUID(), projectId: 'no-git', workspace: 'worktree', baseBranch: 'main' };
  await assert.rejects(f.sessions.create(body), error => error.status === 409 && error.publicCode === 'thread_creation_retryable');
  const corrected = await f.sessions.create({ ...body, workspace: 'project' });
  assert.equal(corrected.workingDir, directory);
  assert.equal(f.engine.calls.filter(call => call.method === 'thread/start').length, 1);
});

test('service tiers persist and reach start, resume, fork and queued turns with explicit reset support', async t => {
  const f = fixture(t);
  const thread = await f.sessions.create({ projectId: 'project', serviceTier: 'ultrafast', model: 'test-model', effort: 'high' });
  assert.equal(thread.serviceTier, 'ultrafast');
  assert.equal(f.engine.calls.find(call => call.method === 'thread/start').params.serviceTier, 'ultrafast');
  f.sessions.view(thread.id).loaded = false;
  await f.sessions.activate(thread);
  assert.equal(f.engine.calls.find(call => call.method === 'thread/resume').params.serviceTier, 'ultrafast');
  await f.sessions.fork(thread, {});
  assert.equal(f.engine.calls.find(call => call.method === 'thread/fork').params.serviceTier, 'ultrafast');
  f.state.saveMessage({ id: randomUUID(), threadId: thread.id, text: '继续', options: thread, skills: [], attachments: [], delivery: 'queue', createdAt: 1, state: 'queued' });
  await f.sessions.drainOne(thread.id);
  assert.equal(f.engine.calls.find(call => call.method === 'turn/start').params.serviceTier, 'ultrafast');
  const inherited = (await f.sessions.mutate(thread.id, 'settings', { mode: 'plan' })).thread;
  assert.equal(inherited.serviceTier, 'ultrafast');
  const reset = (await f.sessions.mutate(thread.id, 'settings', { model: null, effort: null, serviceTier: null })).thread;
  assert.equal(reset.model, null);
  assert.equal(reset.effort, null);
  assert.equal(reset.serviceTier, null);
  f.sessions.view(thread.id).active = null;
  f.state.saveMessage({ id: randomUUID(), threadId: thread.id, text: '恢复默认设置', options: reset, skills: [], attachments: [], delivery: 'queue', createdAt: 2, state: 'queued' });
  await f.sessions.drainOne(thread.id);
  const resetTurn = f.engine.calls.filter(call => call.method === 'turn/start').at(-1).params;
  assert.equal(resetTurn.model, null);
  assert.equal(resetTurn.effort, null);
  assert.equal(resetTurn.serviceTier, null);
  const fast = (await f.sessions.mutate(thread.id, 'settings', { serviceTier: 'fast' })).thread;
  assert.equal(fast.serviceTier, 'priority');
  await assert.rejects(f.sessions.create({ projectId: 'project', serviceTier: 'invented' }), error => error.status === 400);
  const legacy = await f.sessions.create({ projectId: 'project' });
  const starts = f.engine.calls.filter(call => call.method === 'thread/start');
  assert.equal(Object.hasOwn(starts.at(-1).params, 'serviceTier'), false);
  assert.equal(Object.hasOwn(legacy, 'serviceTier'), false);
});
