'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const test = require('node:test');

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  test('ECC workbench needs Node.js 22.13 or newer', { skip: true }, () => {});
} else {
  const { createRemoteDashboard } = require('../../scripts/lib/remote-dashboard/server');
  const pages = ['/sessions', '/catalog', '/control', '/review', '/memory', '/terminal'];

  class TestCodex extends EventEmitter {
    constructor() {
      super();
      this.ready = false;
      this.threads = new Map();
      this.calls = [];
    }
    async start() { this.ready = true; }
    async close() { this.ready = false; }
    respond() {}
    reject() {}
    async call(method, params) {
      this.calls.push({ method, params });
      if (method === 'config/read') return { config: {
        model: 'fixture-alt', model_reasoning_effort: 'high', service_tier: 'priority',
        mcp_servers: { fixture: { env: { PRIVATE_VALUE: 'server-only-fixture' } } },
      } };
      if (method === 'model/list') return { data: [
        { id: 'fixture', model: 'fixture', displayName: '测试模型', isDefault: true, defaultReasoningEffort: 'medium',
          supportedReasoningEfforts: [{ reasoningEffort: 'medium' }] },
        { id: 'fixture-alt', model: 'fixture-alt', displayName: '备用推理模型', defaultReasoningEffort: 'low',
          supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }],
          serviceTiers: [{ id: 'priority', name: 'Fast' }] },
      ] };
      if (method === 'thread/start') {
        const thread = { id: randomUUID(), cwd: params.cwd, createdAt: 1, updatedAt: 1, turns: [] };
        this.threads.set(thread.id, thread);
        return { thread, model: params.model || 'fixture' };
      }
      if (method === 'thread/name/set') return {};
      if (method === 'thread/turns/list') return { data: this.threads.get(params.threadId)?.turns || [], nextCursor: null };
      if (method === 'turn/start') {
        const turn = { id: randomUUID(), status: 'completed', items: [] };
        this.threads.get(params.threadId).turns.push(turn);
        return { turn };
      }
      if (method === 'thread/goal/get') return { goal: null };
      if (method === 'skills/list') return { data: [] };
      throw new Error('Unexpected fixture RPC ' + method);
    }
  }

  async function fixture(t, { legacyT3 = false, sessionClientDir = null } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-workbench-test-'));
    const project = path.join(dir, 'project');
    const stateDir = path.join(dir, 'state');
    fs.mkdirSync(project);
    fs.mkdirSync(stateDir);
    fs.mkdirSync(path.join(dir, 'memory-home'));
    fs.writeFileSync(path.join(project, 'review.plan.md'), '# 项目计划\n\n验证原版评审操作。\n');
    fs.writeFileSync(path.join(project, 'screen.html'), '<!doctype html><html><body><h1>界面验收</h1><button>保存</button></body></html>');
    const accessKeyFile = path.join(dir, 'access.key');
    const key = randomUUID() + randomUUID();
    fs.writeFileSync(accessKeyFile, key, { mode: 0o600 });
    const configPath = path.join(dir, 'ecc2.toml');
    fs.writeFileSync(configPath, 'db_path = ' + JSON.stringify(path.join(stateDir, 'ecc2.db')) + '\n');
    const config = {
      port: 0, stateDir, accessKeyFile, codexHome: path.join(dir, 'codex'),
      memoryHome: path.join(dir, 'memory-home'),
      ...(sessionClientDir ? { sessionClientDir } : {}),
      projects: [{ id: 'fixture', name: '验收项目', path: project }],
      control: { dbPath: path.join(stateDir, 'ecc2.db'), stateDbPath: path.join(stateDir, 'state.db'), configPath },
      ...(legacyT3 ? { t3: { binary: path.join(dir, 'retired-t3'), port: 3457 }, t3History: { baseDir: 'retired' } } : {}),
    };
    const engine = new TestCodex();
    const app = createRemoteDashboard({ config, engine, reportError: () => {} });
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    const f = { dir, project, stateDir, key, app, engine, origin: 'http://127.0.0.1:' + app.server.address().port, cookie: '', csrf: '' };
    t.after(async () => {
      await app.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    return f;
  }

  async function request(f, route, body, extra = {}) {
    return fetch(f.origin + route, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        ...(f.cookie ? { cookie: f.cookie } : {}),
        ...(body === undefined ? {} : { origin: f.origin, 'content-type': 'application/json', 'x-ecc-csrf': f.csrf }),
        ...extra.headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: 'manual',
    });
  }

  async function login(f, next = '/sessions') {
    const response = await fetch(f.origin + '/login?next=' + encodeURIComponent(next), {
      method: 'POST', headers: { origin: f.origin, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ key: f.key }), redirect: 'manual',
    });
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), next);
    f.cookie = response.headers.get('set-cookie').split(';')[0];
    const bootstrap = await (await request(f, '/api/remote/bootstrap')).json();
    f.csrf = bootstrap.csrf;
  }

  test('every workbench surface keeps its login destination and requires authentication', async t => {
    const f = await fixture(t);
    for (const route of pages) {
      const response = await request(f, route);
      assert.equal(response.status, 303, route);
      const expected = route === '/sessions' ? '/login' : '/login?next=' + encodeURIComponent(route);
      assert.equal(response.headers.get('location'), expected, route);
    }
    await login(f, '/control');
    for (const route of pages) {
      const response = await request(f, route);
      const html = await response.text();
      assert.equal(response.status, 200, route + ': ' + html.slice(0, 300));
      assert.match(html, /aria-label="ECC 工作台"/, route);
      assert.equal((html.match(/href="\/workbench\/navigation\.css"/g) || []).length, 1, route);
      assert.equal((html.match(/src="\/workbench\/appearance\.js"/g) || []).length, 1, route);
      for (const target of pages) assert.ok(html.includes('href="' + target + '"'), route + ' must link ' + target);
    }
  });

  test('the native workspace shares ECC auth, existing sessions and scoped assets', async t => {
    const client = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-native-client-test-'));
    t.after(() => fs.rmSync(client, { recursive: true, force: true }));
    fs.mkdirSync(path.join(client, 'assets'));
    fs.writeFileSync(path.join(client, 'index.html'), '<div id="root"></div><script>window.ecc = true;</script>');
    fs.writeFileSync(path.join(client, 'assets', 'module-8AbCdEfG.js'), 'export default true;');
    fs.symlinkSync('/etc/passwd', path.join(client, 'assets', 'outside.txt'));
    const f = await fixture(t, { sessionClientDir: client });
    const threadId = randomUUID();
    const route = '/sessions/ecc-local/' + threadId;
    assert.equal((await request(f, route)).headers.get('location'), '/login?next=' + encodeURIComponent(route));
    assert.equal((await request(f, '/api/auth/session')).status, 401);
    assert.equal((await request(f, '/api/remote/workflows/snapshot')).status, 401);
    await login(f, route);
    const page = await request(f, route);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /<div id="root">/);
    assert.match(page.headers.get('content-security-policy'), /sha256-/);
    assert.match((await request(f, '/assets/module-8AbCdEfG.js')).headers.get('cache-control'), /private/);
    assert.equal((await request(f, '/assets/outside.txt')).status, 404);
    const discovery = await (await request(f, '/.well-known/t3/environment')).json();
    assert.equal(discovery.environmentId, 'ecc-local');
    const auth = await (await request(f, '/api/auth/session')).json();
    assert.equal(auth.authenticated, true);
    assert.equal(auth.auth.sessionCookieName, 'ecc_remote');
    const create = { projectId: 'fixture', creationId: threadId, clientThreadId: threadId, name: '原生会话' };
    const a = await (await request(f, '/api/remote/threads', create)).json();
    const b = await (await request(f, '/api/remote/threads', create)).json();
    assert.notEqual(a.thread.id, threadId);
    assert.equal(a.thread.clientThreadId, threadId);
    assert.equal(a.thread.id, b.thread.id);
    assert.equal(f.engine.calls.filter(call => call.method === 'thread/start').length, 1);
    assert.equal((await request(f, '/api/remote/threads', { ...create, creationId: a.thread.id, clientThreadId: a.thread.id })).status, 409);
    assert.equal((await request(f, '/api/remote/browser/open', {}, { headers: { 'x-ecc-csrf': '' } })).status, 403);
    assert.equal((await request(f, '/control/api/snapshot')).status, 200);
    assert.equal(fs.existsSync(path.join(f.stateDir, 't3-code')), false);
  });

  test('ECC starts its own sessions from the home page with a retired T3 configuration', async t => {
    const f = await fixture(t, { legacyT3: true });
    await f.app.start();
    assert.equal(fs.existsSync(path.join(f.stateDir, 't3-code')), false);
    await login(f);
    const home = await request(f, '/');
    assert.equal(home.status, 200);
    const html = await home.text();
    assert.match(html, /id="new-thread"/);
    assert.doesNotMatch(html, /t3-history|T3Code/);
    assert.equal((await request(f, '/classic-sessions')).status, 200);
    for (const route of ['/api/remote/t3-history/status', '/api/remote/t3-history', '/sessions/t3-history.js']) {
      assert.equal((await request(f, route)).status, 404, route);
    }
    const created = await request(f, '/api/remote/threads', { projectId: 'fixture', name: 'ECC 离线会话' });
    assert.equal(created.status, 201);
    assert.equal((await created.json()).thread.name, 'ECC 离线会话');
  });

  test('the T3-style composer restores its draft and only creates a worktree on the first message', {
    skip: !process.env.ECC_REMOTE_PLAYWRIGHT,
    timeout: 30000,
  }, async t => {
    const { chromium } = require(process.env.ECC_REMOTE_PLAYWRIGHT);
    const f = await fixture(t, { legacyT3: true });
    const git = args => execFileSync('git', args, { cwd: f.project, stdio: 'ignore' });
    git(['init', '-b', 'main']);
    git(['add', '--', '.']);
    git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Start fixture']);
    git(['switch', '-c', 'feature']);
    const browser = await chromium.launch({ executablePath: process.env.ECC_REMOTE_CHROMIUM, headless: true, args: ['--no-sandbox'] });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1440, height: 920 } });
    page.setDefaultTimeout(7000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(f.origin);
    await page.getByLabel('访问密钥').fill(f.key);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await page.locator('#new-thread').click();
    await page.locator('[data-draft-project-trigger]').waitFor();
    assert.match(await page.locator('[data-model-picker-trigger]').innerText(), /备用推理模型.*高/s);
    await page.locator('[data-draft-workspace-trigger]').click();
    await page.getByText('新的工作树', { exact: true }).click();
    await page.locator('[data-draft-branch-trigger]').getByText('main', { exact: false }).waitFor();
    await page.locator('[data-model-picker-trigger]').click();
    assert.equal(await page.locator('[data-service-tier="priority"]').getAttribute('aria-checked'), 'true');
    await page.locator('[data-model-option="fixture"]').click();
    await page.locator('[data-model-search]').fill('备用');
    await page.locator('[data-model-option]').filter({ hasText: '备用推理模型' }).click();
    await page.locator('[data-effort-option]').filter({ hasText: '高' }).click();
    await page.locator('[data-service-tier="priority"]').click();
    await page.keyboard.press('Escape');
    await page.locator('#message').fill('从工作树启动 ECC 会话');
    await page.locator('#attachments').setInputFiles({ name: 'context.txt', mimeType: 'text/plain', buffer: Buffer.from('fixture context') });
    await page.getByText('context.txt', { exact: true }).waitFor();
    await page.reload();
    await page.locator('#message').waitFor();
    assert.equal(await page.locator('#message').inputValue(), '从工作树启动 ECC 会话');
    await page.getByText('context.txt', { exact: true }).waitFor();
    assert.equal(f.app.config.projects.size, 1);
    const before = await page.evaluate(async () => (await fetch('/api/remote/bootstrap')).json());
    assert.equal(before.threads.length, 0);
    assert.equal(fs.existsSync(path.join(f.stateDir, 'worktrees')), false);
    assert.deepEqual(before.modelDefaults, { model: 'fixture-alt', effort: 'high', serviceTier: 'priority' });
    assert.doesNotMatch(JSON.stringify(before), /server-only-fixture/);
    assert.match(await page.locator('[data-model-picker-trigger]').innerText(), /备用推理模型/);
    await page.locator('#send:enabled').waitFor();
    const gitDirectory = path.join(f.project, '.git');
    const removedGitDirectory = path.join(f.dir, 'project.git');
    fs.renameSync(gitDirectory, removedGitDirectory);
    try {
      const failure = page.waitForResponse(response => response.url().endsWith('/api/remote/threads') && response.status() === 409);
      await page.locator('#message').press('Enter');
      assert.equal((await (await failure).json()).code, 'thread_creation_retryable');
      await page.locator('[data-draft-workspace-trigger]:enabled').waitFor();
      await page.locator('[data-model-picker-trigger]:enabled').waitFor();
    } finally {
      fs.renameSync(removedGitDirectory, gitDirectory);
    }
    let first;
    await page.route('**/api/remote/threads', async route => {
      const response = await route.fetch();
      first = (await response.json()).thread;
      await route.abort();
    }, { times: 1 });
    await page.locator('#message').press('Enter');
    await page.locator('#notice').waitFor();
    assert.ok(first);
    assert.ok(new URL(page.url()).hash.startsWith('#draft/'));
    await page.reload();
    await page.getByText('context.txt', { exact: true }).waitFor();
    const creation = page.waitForResponse(response => response.url().endsWith('/api/remote/threads') && response.status() === 201);
    await page.locator('#message').press('Enter');
    const created = (await (await creation).json()).thread;
    assert.equal(created.workspace, 'worktree');
    assert.equal(created.baseBranch, 'main');
    assert.equal(created.name, '从工作树启动 ECC 会话');
    assert.equal(created.model, 'fixture-alt');
    assert.equal(created.effort, 'high');
    assert.equal(created.serviceTier, 'priority');
    assert.equal(created.id, first.id);
    assert.equal(f.engine.calls.filter(call => call.method === 'thread/start').length, 1);
    await page.waitForURL(url => url.hash === '#' + created.id);
    const turns = f.engine.calls.filter(call => call.method === 'turn/start');
    assert.equal(turns.length, 1);
    assert.equal(turns[0].params.serviceTier, 'priority');
    assert.equal(turns[0].params.effort, 'high');
    assert.match(turns[0].params.input[0].text, /context\.txt/);
    await page.locator('#message').waitFor();
    await page.locator('#details-toggle').click();
    await page.locator('#pin').click();
    await page.locator('#pin[aria-pressed="true"]').waitFor();
    await page.locator('#close-inspector').click();
    await page.locator('#message').fill('刷新后保留的 ECC 草稿');
    await page.reload();
    await page.locator('#message').waitFor();
    assert.equal(new URL(page.url()).hash, '#' + created.id);
    assert.equal(await page.locator('#message').inputValue(), '刷新后保留的 ECC 草稿');
    assert.deepEqual(errors, []);
  });

  test('cross-surface mutations reject missing CSRF and foreign origins', async t => {
    const f = await fixture(t);
    await login(f);
    for (const route of ['/control/api/actions/recall-knowledge', '/review/api/sessions', '/api/memory/save', '/terminal/start']) {
      const csrf = await request(f, route, {}, { headers: { 'x-ecc-csrf': '' } });
      assert.equal(csrf.status, 403, route);
      const origin = await request(f, route, {}, { headers: { origin: 'https://outside.invalid' } });
      assert.equal(origin.status, 403, route);
    }
  });

  test('native control surfaces expose real snapshots and include remote Codex sessions', async t => {
    const f = await fixture(t);
    await login(f);
    const created = await request(f, '/api/remote/threads', { projectId: 'fixture', name: '控制面板会话', model: 'fixture' });
    assert.equal(created.status, 201);
    const thread = (await created.json()).thread;
    const snapshotResponse = await request(f, '/control/api/snapshot');
    const snapshot = await snapshotResponse.json();
    assert.equal(snapshotResponse.status, 200, JSON.stringify(snapshot));
    assert.ok(JSON.stringify(snapshot).includes(thread.id), 'Control Pane must include the remote session');
    assert.ok(JSON.stringify(snapshot).includes('控制面板会话'));
    for (const route of ['/control/proximity', '/control/control-plane']) {
      const response = await request(f, route);
      const html = await response.text();
      assert.equal(response.status, 200, route);
      assert.match(html, /aria-label="ECC 工作台"/, route);
    }
    const graph = await request(f, '/control/api/control-plane');
    assert.equal(graph.status, 200);
    assert.ok((await graph.json()).schemaVersion);
  });

  test('original Control Pane claim and lane mutations persist in the native ECC state store', async t => {
    const f = await fixture(t);
    const { createStateStore } = require('../../scripts/lib/state-store');
    const dbPath = path.join(f.stateDir, 'state.db');
    const store = await createStateStore({ dbPath });
    try { store.upsertWorkItem({ id: 'review-task', title: '检查评审功能', source: 'manual', status: 'open' }); }
    finally { store.close(); }
    await login(f);
    const claimed = await request(f, '/control/api/work-items/review-task/claim', { owner: '验收用户', as: 'human' });
    assert.equal(claimed.status, 200);
    assert.equal((await claimed.json()).item.owner, '验收用户');
    const moved = await request(f, '/control/api/work-items/review-task/move', { lane: 'blocked' });
    assert.equal(moved.status, 200);
    assert.equal((await moved.json()).item.status, 'blocked');
    const loaded = await createStateStore({ dbPath });
    try {
      const item = loaded.getWorkItemById('review-task');
      assert.equal(item.owner, '验收用户');
      assert.equal(item.status, 'blocked');
    } finally { loaded.close(); }
  });

  test('review uses the original plan feedback, replies, end and reopen flow', async t => {
    const f = await fixture(t);
    await login(f);
    const openedResponse = await request(f, '/review/open', { projectId: 'fixture', path: 'review.plan.md', mode: 'plan' });
    assert.equal(openedResponse.status, 200);
    const opened = await openedResponse.json();
    assert.match(opened.url, /^\/review\/canvas\/[a-f0-9]{12}$/);
    const viewer = await request(f, opened.url);
    assert.equal(viewer.status, 200);
    const html = await viewer.text();
    assert.match(html, /id="chatInput"/);
    const delivery = await request(f, '/review/api/await?key=' + opened.key + '&timeoutMs=2000');
    assert.equal(delivery.status, 200);
    await new Promise(resolve => setTimeout(resolve, 25));
    const feedback = await request(f, '/review/api/session/' + opened.key + '/feedback', {
      items: [{ kind: 'chat', text: '检查文件路径后继续。' }],
    });
    assert.equal(feedback.status, 200);
    assert.equal((await feedback.json()).accepted, 1);
    assert.ok(JSON.stringify(await delivery.json()).includes('检查文件路径后继续。'));
    const replied = await request(f, '/review/api/session/' + opened.key + '/reply', { text: '已检查路径。' });
    assert.equal(replied.status, 200);
    const ended = await request(f, '/review/api/session/' + opened.key + '/end', {});
    assert.equal(ended.status, 200);
    const refused = await request(f, '/review/open', { projectId: 'fixture', path: 'review.plan.md', mode: 'plan' });
    assert.equal(refused.status, 409);
    const reopened = await request(f, '/review/open', { projectId: 'fixture', path: 'review.plan.md', mode: 'plan', reopen: true });
    assert.equal(reopened.status, 200);
    assert.equal((await reopened.json()).key, opened.key);
    const outside = await request(f, '/review/open', { projectId: 'fixture', path: '../access.key', mode: 'plan' });
    assert.ok([400, 403].includes(outside.status));
  });

  test('native memory save, handoff, search, read and diagnostics work behind shared authentication', async t => {
    const f = await fixture(t);
    await login(f);
    const initialized = await request(f, '/api/memory/init', { projectId: 'fixture', scopes: ['project', 'team'] });
    assert.equal(initialized.status, 200);
    const savedResponse = await request(f, '/api/memory/save', {
      projectId: 'fixture', title: '工作台验收', body: '评审文件路径已经核对。', scope: 'project', kind: 'fact',
      sourceHarness: 'codex', targetHarnesses: ['claude'],
    });
    assert.equal(savedResponse.status, 201);
    const saved = await savedResponse.json();
    assert.equal(saved.memory.trust, 'unreviewed');
    const found = await request(f, '/api/memory/search?projectId=fixture&q=评审&targetHarness=claude');
    assert.equal((await found.json()).results.length, 1);
    const read = await request(f, '/api/memory/read?projectId=fixture&id=' + saved.memory.id);
    assert.equal((await read.json()).memory.body, '评审文件路径已经核对。');
    const handoff = await request(f, '/api/memory/handoff', {
      projectId: 'fixture', title: '继续评审', body: '检查反馈后继续。', sourceHarness: 'codex', targetHarnesses: ['claude'],
    });
    assert.equal(handoff.status, 201);
    const doctor = await request(f, '/api/memory/doctor', { projectId: 'fixture' });
    assert.equal((await doctor.json()).ok, true);
  });

  test('all workbench pages share navigation and theme while original tools work on a phone', {
    skip: !process.env.ECC_REMOTE_PLAYWRIGHT,
    timeout: 30000,
  }, async t => {
    const { chromium } = require(process.env.ECC_REMOTE_PLAYWRIGHT);
    const f = await fixture(t);
    const browser = await chromium.launch({ executablePath: process.env.ECC_REMOTE_CHROMIUM, headless: true, args: ['--no-sandbox'] });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true });
    page.setDefaultTimeout(7000);
    const errors = [];
    const failedScripts = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('response', response => {
      if (response.url().includes('/review/api/')) t.diagnostic('review response ' + response.status() + ' ' + new URL(response.url()).pathname);
    });
    page.on('requestfailed', req => {
      if (/\/(?:__ecc-)?(?:sdk|ui-editor)\.js/.test(req.url())) failedScripts.push(req.failure()?.errorText);
    });
    await page.goto(f.origin + '/control');
    await page.getByLabel('访问密钥').fill(f.key);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await page.waitForURL('**/control');
    const themeToggle = page.locator('[data-ecc-theme-toggle]');
    await themeToggle.click();
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
    const appearance = () => page.locator('.ecc-workbench-nav').evaluate(header => {
      const style = getComputedStyle(header);
      const bounds = header.getBoundingClientRect();
      return {
        background: style.backgroundColor, bodyBackground: getComputedStyle(document.body).backgroundColor,
        color: style.color, font: style.fontFamily, height: bounds.height, left: bounds.left, top: bounds.top,
      };
    });
    const lightAppearance = await appearance();
    assert.equal(lightAppearance.height, 52);
    assert.equal(lightAppearance.top, 0);
    assert.equal(lightAppearance.left, 0);
    for (const route of pages) {
      await page.locator('.ecc-workbench-nav nav a[href="' + route + '"]').click();
      await page.waitForURL('**' + route);
      await page.locator('.ecc-workbench-nav nav a[href="' + route + '"][aria-current="page"]').waitFor();
      await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
      assert.equal(new URL(page.url()).pathname, route);
      assert.deepEqual(await appearance(), lightAppearance, route);
      assert.equal(await themeToggle.count(), 1, route);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1), false, route);
    }
    await page.locator('.ecc-workbench-nav nav a[href="/memory"]').click();
    t.diagnostic('Opening memory form');
    await page.locator('#new-memory').click();
    await page.locator('#write-title').fill('手机记忆验收');
    await page.locator('#write-body').fill('已通过手机保存并读取这条记忆。');
    await page.locator('#save-memory').click();
    t.diagnostic('Submitted memory form');
    await page.locator('#results .memory-card').getByText('手机记忆验收', { exact: true }).waitFor();
    await page.locator('#results .memory-card').getByText('手机记忆验收', { exact: true }).click();
    await page.locator('#memory-detail').getByText('已通过手机保存并读取这条记忆。', { exact: true }).waitFor();
    await page.locator('.ecc-workbench-nav nav a[href="/review"]').click();
    t.diagnostic('Opening review from file picker');
    await page.locator('#review-open input[name="path"]').fill('review.plan.md');
    await page.locator('#review-open button').click();
    await page.waitForURL('**/review/canvas/*');
    t.diagnostic('Review viewer loaded');
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
    assert.deepEqual(await appearance(), lightAppearance);
    await page.frameLocator('#artifact').getByRole('heading', { name: '项目计划', exact: true }).waitFor();
    assert.ok((await page.locator('#artifact').boundingBox()).width >= 300);
    await page.locator('#chatInput').fill('请在计划中补充运行验证。');
    await page.locator('#send').click();
    await page.locator('.msg').filter({hasText: '请在计划中补充运行验证。'}).waitFor().catch(async error => {
      t.diagnostic((await page.locator('body').innerText()).slice(-1800));
      throw error;
    });
    t.diagnostic('Review feedback displayed');
    await page.reload();
    await page.locator('.msg').filter({hasText: '请在计划中补充运行验证。'}).waitFor();
    await themeToggle.click();
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
    const darkAppearance = await appearance();
    assert.notEqual(darkAppearance.background, lightAppearance.background);
    await page.locator('.ecc-workbench-nav nav a[href="/sessions"]').click();
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
    assert.deepEqual(await appearance(), darkAppearance);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1), false);
    assert.deepEqual(failedScripts, []);
    assert.deepEqual(errors, []);
  });
}
