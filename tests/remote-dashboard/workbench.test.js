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
    }
    async start() { this.ready = true; }
    async close() { this.ready = false; }
    respond() {}
    reject() {}
    async call(method, params) {
      if (method === 'model/list') return { data: [{ id: 'fixture', model: 'fixture', displayName: '测试模型' }] };
      if (method === 'thread/start') {
        const thread = { id: randomUUID(), cwd: params.cwd, createdAt: 1, updatedAt: 1, turns: [] };
        this.threads.set(thread.id, thread);
        return { thread, model: 'fixture' };
      }
      if (method === 'thread/name/set') return {};
      if (method === 'thread/turns/list') return { data: [], nextCursor: null };
      if (method === 'thread/goal/get') return { goal: null };
      if (method === 'skills/list') return { data: [] };
      throw new Error('Unexpected fixture RPC ' + method);
    }
  }

  async function fixture(t, { t3History, legacyT3 = false } = {}) {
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
      projects: [{ id: 'fixture', name: '验收项目', path: project }],
      control: { dbPath: path.join(stateDir, 'ecc2.db'), stateDbPath: path.join(stateDir, 'state.db'), configPath },
      ...(t3History ? { t3History: { baseDir: path.join(dir, 'standalone-t3'), port: 3773 } } : {}),
      ...(legacyT3 ? { t3: { binary: path.join(dir, 'retired-t3'), port: 3457 } } : {}),
    };
    const app = createRemoteDashboard({ config, engine: new TestCodex(), t3History, reportError: () => {} });
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    const f = { dir, project, stateDir, key, app, origin: 'http://127.0.0.1:' + app.server.address().port, cookie: '', csrf: '' };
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
      for (const target of pages) assert.ok(html.includes('href="' + target + '"'), route + ' must link ' + target);
    }
  });

  test('ECC starts its own sessions from the home page with a retired T3 configuration', async t => {
    const f = await fixture(t, { legacyT3: true });
    await f.app.start();
    assert.equal(fs.existsSync(path.join(f.stateDir, 't3-code')), false);
    await login(f);
    const home = await request(f, '/');
    assert.equal(home.status, 200);
    assert.match(await home.text(), /id="new-thread"/);
    assert.equal((await request(f, '/classic-sessions')).status, 200);
    const status = await request(f, '/api/remote/t3-history/status');
    assert.deepEqual(await status.json(), { available: false });
    const created = await request(f, '/api/remote/threads', { projectId: 'fixture', name: 'ECC 离线会话' });
    assert.equal(created.status, 201);
    assert.equal((await created.json()).thread.name, 'ECC 离线会话');
  });

  test('T3 history uses the ECC login, follows availability and exposes read-only routes', async t => {
    let available = false;
    let readCount = 0;
    const thread = { id: 'import:thread%2D1', title: 'T3Code 历史会话' };
    const history = {
      available: async () => available,
      async list({ cursor }) {
        return available ? { threads: [thread], nextCursor: cursor ?? 'second-page' } : null;
      },
      async read(id, { cursor }) {
        readCount += 1;
        assert.equal(id, thread.id);
        return available ? { thread, messages: [], nextCursor: cursor } : null;
      },
    };
    const f = await fixture(t, { t3History: history });
    const api = '/api/remote/t3-history';
    const detail = api + '/' + encodeURIComponent(thread.id);
    assert.equal((await request(f, api + '/status')).status, 401);
    assert.equal((await request(f, detail)).status, 401);
    assert.equal(readCount, 0);
    await login(f);
    const offline = await request(f, api + '/status');
    assert.deepEqual(await offline.json(), { available: false });
    assert.equal(offline.headers.get('cache-control'), 'no-store');
    assert.equal((await request(f, api)).status, 503);
    available = true;
    assert.deepEqual(await (await request(f, api + '/status')).json(), { available: true });
    assert.deepEqual(await (await request(f, api + '?cursor=second')).json(), { threads: [thread], nextCursor: 'second' });
    assert.deepEqual(await (await request(f, detail + '?cursor=earlier')).json(), { thread, messages: [], nextCursor: 'earlier' });
    assert.equal((await request(f, detail, { title: '不允许改名' })).status, 405);
    assert.equal((await request(f, detail, undefined, { headers: { origin: 'https://outside.invalid' } })).status, 403);
    assert.equal((await request(f, '/api/auth/session')).status, 404);
    available = false;
    assert.deepEqual(await (await request(f, api + '/status')).json(), { available: false });
    assert.equal((await request(f, detail)).status, 503);
  });

  test('the browser keeps the ECC worktree session when T3Code becomes available and then stops', {
    skip: !process.env.ECC_REMOTE_PLAYWRIGHT,
    timeout: 30000,
  }, async t => {
    const { chromium } = require(process.env.ECC_REMOTE_PLAYWRIGHT);
    let available = false;
    let listReads = 0;
    const thread = { id: 'import:history%23', title: '外部测试会话', project: 'T3Code 项目' };
    const history = {
      available: async () => available,
      async list() {
        listReads++;
        return available ? { threads: [thread], nextCursor: null } : null;
      },
      async read(id, { cursor }) {
        assert.equal(id, thread.id);
        const message = cursor ? { id: 'old', role: 'user', text: '较早消息' }
          : { id: 'new', role: 'assistant', text: '<b>保留消息原文</b>' };
        return available ? { thread, messages: [message], nextCursor: cursor ? null : 'older' } : null;
      },
    };
    const f = await fixture(t, { t3History: history });
    const git = args => execFileSync('git', args, { cwd: f.project, stdio: 'ignore' });
    git(['init', '-b', 'main']);
    git(['add', '--', '.']);
    git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Start fixture']);
    const browser = await chromium.launch({ executablePath: process.env.ECC_REMOTE_CHROMIUM, headless: true, args: ['--no-sandbox'] });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1440, height: 920 } });
    page.setDefaultTimeout(7000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(f.origin);
    await page.getByLabel('访问密钥').fill(f.key);
    const offline = page.waitForResponse(response => response.url().endsWith('/api/remote/t3-history/status'));
    await page.getByRole('button', { name: '登录', exact: true }).click();
    assert.deepEqual(await (await offline).json(), { available: false });
    const entry = page.locator('#t3-history-entry');
    assert.equal(await entry.isVisible(), false);
    await page.locator('#new-thread').click();
    await page.locator('#new-workspace option[value="worktree"]:not([disabled])').waitFor({ state: 'attached' });
    await page.locator('#new-workspace').selectOption('worktree');
    await page.locator('#new-base-branch').selectOption('main');
    await page.locator('#new-name').fill('独立 ECC 会话');
    const creation = page.waitForResponse(response => response.url().endsWith('/api/remote/threads') && response.status() === 201);
    await page.locator('#create-thread').click();
    const created = (await (await creation).json()).thread;
    assert.equal(created.workspace, 'worktree');
    assert.equal(created.baseBranch, 'main');
    await page.locator('#message').waitFor();
    await page.locator('#details-toggle').click();
    await page.locator('#pin').click();
    await page.locator('#pin[aria-pressed="true"]').waitFor();
    await page.locator('#close-inspector').click();
    await page.locator('#message').fill('切换来源时保留的 ECC 草稿');
    const eccHash = new URL(page.url()).hash;
    assert.equal(eccHash, '#' + created.id);

    available = true;
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await entry.waitFor();
    assert.equal(listReads, 0);
    await entry.click();
    await page.locator('[data-t3-thread]').click();
    const messages = page.locator('#t3-history-messages');
    await messages.getByText('<b>保留消息原文</b>', { exact: true }).waitFor();
    assert.equal(await messages.locator('b').count(), 0);
    await page.locator('#t3-history-older').click();
    await messages.getByText('较早消息', { exact: true }).waitFor();
    assert.deepEqual(await messages.locator('.history-message-text').allTextContents(), ['较早消息', '<b>保留消息原文</b>']);

    available = false;
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await page.locator('#t3-history-dialog').waitFor({ state: 'hidden' });
    assert.equal(await entry.isVisible(), false);
    assert.equal(await messages.locator('article').count(), 0);
    assert.equal(new URL(page.url()).hash, eccHash);
    assert.equal(await page.locator('#message').inputValue(), '切换来源时保留的 ECC 草稿');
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

  test('workbench navigation works in a phone browser for all original surfaces', {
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
    for (const route of pages) {
      await page.locator('.ecc-workbench-nav nav a[href="' + route + '"]').click();
      await page.waitForURL('**' + route);
      await page.locator('.ecc-workbench-nav nav a[aria-current="page"]').waitFor();
      assert.equal(new URL(page.url()).pathname, route);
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
    await page.locator('.ecc-workbench-nav nav a[href="/sessions"]').click();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1), false);
    assert.deepEqual(failedScripts, []);
    assert.deepEqual(errors, []);
  });
}
