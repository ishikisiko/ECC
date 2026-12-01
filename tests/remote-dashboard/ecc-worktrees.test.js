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
  assert.deepEqual(await f.sessions.branches('project'), { available: true, current: 'main', branches: ['feature', 'main'] });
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
  assert.deepEqual(await f.sessions.branches('project'), { available: false, current: null, branches: [] });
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
