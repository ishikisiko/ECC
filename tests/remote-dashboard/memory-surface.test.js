'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const [nodeMajor, nodeMinor] = process.versions.node.split('.').map(Number);
if (nodeMajor < 22 || (nodeMajor === 22 && nodeMinor < 13)) {
  test('ECC remote workbench requires Node.js 22.13 or newer', { skip: true }, () => {});
} else {

const { createMemorySurface } = require('../../scripts/lib/remote-dashboard/memory-surface');

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-memory-web-'));
  const project = path.join(root, 'project');
  const other = path.join(root, 'other');
  const home = path.join(root, 'home');
  for (const directory of [project, other, home]) fs.mkdirSync(directory);
  const projects = new Map([
    ['one', { id: 'one', name: '项目甲', path: project }],
    ['two', { id: 'two', name: '项目乙', path: other }]
  ]);
  const app = createMemorySurface({ projects, config: { memoryHome: home }, renderNav: () => '<nav>工作台导航</nav>' });
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname === '/workbench/navigation.css') {
        res.writeHead(200, { 'content-type': 'text/css' }).end('');
        return;
      }
      if (!app.matches(url.pathname)) {
        res.writeHead(404).end();
        return;
      }
      await app.handle(req, res, url, { csrf: 'test-csrf' });
    } catch (error) {
      res.writeHead(error.status || 500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: error.message }));
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await app.close();
    await new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    });
    fs.rmSync(root, { force: true, recursive: true });
  });
  return {
    project,
    other,
    home,
    app,
    origin: 'http://127.0.0.1:' + server.address().port,
    async request(route, body) {
      const response = await fetch('http://127.0.0.1:' + server.address().port + route, {
        method: body === undefined ? 'GET' : 'POST',
        headers: body === undefined ? {} : { 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      });
      return { status: response.status, data: await response.json() };
    }
  };
}

test('native vault save, filtered search, read, handoff and doctor operate on the chosen project', async t => {
  const f = await fixture(t);
  const initialized = await f.request('/api/memory/init', { projectId: 'one', scopes: ['project', 'team'] });
  assert.equal(initialized.status, 200);
  assert.equal(fs.readFileSync(path.join(f.project, '.ecc/memory/project/.gitignore'), 'utf8'), '*\n!.gitignore\n');
  const saved = await f.request('/api/memory/save', {
    projectId: 'one',
    title: '道路验收',
    body: '入口道路已经接通。',
    scope: 'project',
    kind: 'fact',
    sourceHarness: 'codex',
    targetHarnesses: ['claude'],
    tags: ['worldgen']
  });
  assert.equal(saved.status, 201);
  assert.equal(saved.data.memory.trust, 'unreviewed');
  const searched = await f.request('/api/memory/search?projectId=one&q=道路&kind=fact&targetHarness=claude');
  assert.equal(searched.data.results.length, 1);
  assert.equal((await f.request('/api/memory/search?projectId=one&targetHarness=other')).data.results.length, 0);
  assert.equal((await f.request('/api/memory/search?projectId=two')).data.results.length, 0);
  const read = await f.request('/api/memory/read?projectId=one&id=' + saved.data.memory.id);
  assert.equal(read.data.memory.body, '入口道路已经接通。');
  assert.match(read.data.document, /^---\n/);
  assert.ok(read.data.sourcePath.startsWith(f.project + '/'));
  const handoff = await f.request('/api/memory/handoff', {
    projectId: 'one',
    title: '继续道路验收',
    body: '检查桥头。',
    sourceHarness: 'codex',
    targetHarnesses: ['claude'],
    links: [saved.data.memory.id]
  });
  assert.equal(handoff.status, 201);
  assert.equal(handoff.data.memory.kind, 'handoff');
  const reread = await f.request('/api/memory/read?projectId=one&id=' + saved.data.memory.id);
  assert.equal(reread.data.backlinks[0].id, handoff.data.memory.id);
  const report = await f.request('/api/memory/doctor', { projectId: 'one' });
  assert.equal(report.data.ok, true);
  assert.equal(report.data.memoryCount, 2);
});

test('user memory must be requested explicitly and a browser cannot choose filesystem roots', async t => {
  const f = await fixture(t);
  const saved = await f.request('/api/memory/save', { projectId: 'one', scope: 'user', title: '用户偏好', body: '使用中文。' });
  assert.equal(saved.status, 201);
  assert.ok(saved.data.sourcePath.startsWith(f.home));
  assert.equal((await f.request('/api/memory/search?projectId=one')).data.results.length, 0);
  assert.equal((await f.request('/api/memory/search?projectId=two&scope=user')).data.results.length, 1);
  assert.equal((await f.request('/api/memory/read?projectId=one&id=' + saved.data.memory.id)).status, 404);
  assert.equal((await f.request('/api/memory/read?projectId=one&scope=user&id=' + saved.data.memory.id)).status, 200);
  assert.equal((await f.request('/api/memory/save', { projectId: 'outside', title: 'x', body: 'x' })).status, 404);
  assert.equal((await f.request('/api/memory/save', { projectId: 'one', title: 'x', body: 'x', roots: { project: '/tmp' } })).status, 400);
  assert.equal((await f.request('/api/memory/read?projectId=one&id=../../auth.json')).status, 400);
});

test('native create-only and secret detection rules remain effective through the web API', async t => {
  const f = await fixture(t);
  assert.equal((await f.request('/api/memory/save', { projectId: 'one', title: 'token', body: 'sk-' + 'a'.repeat(35) })).status, 400);
  assert.equal((await f.request('/api/memory/handoff', { projectId: 'one', title: '交接', body: '继续' })).status, 400);
  const saved = await f.request('/api/memory/save', { projectId: 'one', title: '<script>title</script>', body: '<img src=x onerror=alert(1)>' });
  assert.equal(saved.status, 201);
  assert.equal((await f.request('/api/memory/save', { projectId: 'one', id: saved.data.memory.id, title: 'overwrite', body: 'replace' })).status, 400);
  assert.equal((await f.request('/api/memory/read?projectId=one&id=' + saved.data.memory.id)).data.memory.title, '<script>title</script>');
});

test('memory page and assets expose the native operation controls and keep inline scripts out', async t => {
  const f = await fixture(t);
  const metadata = await f.request('/api/memory/bootstrap?projectId=two');
  assert.equal(metadata.status, 200);
  assert.equal(metadata.data.csrf, 'test-csrf');
  assert.equal(metadata.data.projectId, 'two');
  assert.equal(metadata.data.kinds.length, 8);
  assert.equal(metadata.data.roots.project.path, path.join(f.other, '.ecc', 'memory', 'project'));
  const address = 'http://127.0.0.1:';
  // Use a small response recorder so all static routes exercise the same surface.
  for (const route of ['/memory', '/memory/app.js', '/memory/style.css']) {
    let status;
    let body;
    const headers = {};
    const res = {
      writeHead(code, values) {
        status = code;
        Object.assign(headers, values);
      },
      end(value) {
        body = String(value);
      }
    };
    await f.app.handle({ method: 'GET' }, res, new URL(route, address + '1'), { csrf: 'unused' });
    assert.equal(status, 200);
    assert.equal(headers['Cache-Control'], 'no-store');
    if (route === '/memory') {
      assert.match(body, /工作台导航/);
      assert.match(body, /id="write-operation"/);
      assert.match(body, /id="doctor"/);
      assert.doesNotMatch(body, /<script(?![^>]*src=)[^>]*>/);
    }
  }
  assert.equal((await f.request('/api/memory/search?projectId=one&scope=outside')).status, 400);
  assert.equal((await f.request('/api/memory/init', { projectId: 'one', scopes: [] })).status, 400);
  assert.equal((await f.request('/api/memory/unknown', {})).status, 404);
});

test('memory roots reject a symlink installed below the configured project', async t => {
  const f = await fixture(t);
  fs.mkdirSync(path.join(f.project, '.ecc'));
  fs.symlinkSync(f.other, path.join(f.project, '.ecc', 'memory'));
  assert.equal((await f.request('/api/memory/save', { projectId: 'one', title: 'blocked', body: 'outside' })).status, 400);
  assert.equal(fs.existsSync(path.join(f.other, 'project')), false);
});

test(
  'phone browser can save, inspect and search a native memory without executing its body',
  {
    skip: !process.env.ECC_REMOTE_PLAYWRIGHT,
    timeout: 20000
  },
  async t => {
    const { chromium } = require(process.env.ECC_REMOTE_PLAYWRIGHT);
    const f = await fixture(t);
    const browser = await chromium.launch({ executablePath: process.env.ECC_REMOTE_CHROMIUM, headless: true, args: ['--no-sandbox'] });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(f.origin + '/memory');
    await page.locator('#project option').first().waitFor({ state: 'attached' });
    await page.locator('#new-memory').click();
    await page.locator('#write-title').fill('手机记忆验收');
    const body = '<script>window.memoryExecuted = true</script>\n需要继续检查桥头道路。';
    await page.locator('#write-body').fill(body);
    await page.locator('#save-memory').click();
    await page.locator('#memory-detail h2').getByText('手机记忆验收', { exact: true }).waitFor();
    assert.equal(await page.locator('.memory-body').textContent(), body);
    assert.equal(await page.evaluate(() => window.memoryExecuted), undefined);
    await page.locator('#query').fill('桥头道路');
    await page.locator('#search').click();
    await page.locator('#results .memory-card').waitFor();
    assert.equal(await page.locator('#results .memory-card').count(), 1);
    await page.locator('#doctor').click();
    await page.locator('#diagnostics').getByText('检查通过', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors, []);
  }
);

}
