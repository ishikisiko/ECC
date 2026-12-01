'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { promisify } = require('node:util');
const { execFile } = require('node:child_process');
const test = require('node:test');
const [nodeMajor, nodeMinor] = process.versions.node.split('.').map(Number);
if (nodeMajor < 22 || (nodeMajor === 22 && nodeMinor < 13)) {
  test('远程审阅需要 Node.js 22.13 或更新版本', { skip: true }, () => {});
} else {
const { createCanvasSurface } = require('../../scripts/lib/remote-dashboard/canvas-surface');
const { send } = require('../../scripts/lib/remote-dashboard/http');

const exec = promisify(execFile);

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-review-surface-'));
  const project = path.join(root, 'project');
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(project);
  fs.mkdirSync(stateDir);
  fs.writeFileSync(path.join(project, 'plan.md'), '# A plan\n\nReview this paragraph.');
  fs.writeFileSync(path.join(project, 'ui.html'), '<!doctype html><html><body><h1 id="hello">Hello</h1></body></html>');
  const surface = createCanvasSurface({ stateDir, projects: new Map([['project', { id: 'project', name: '测试项目', path: project }]]), renderNav: () => '<nav><a href="/sessions">远程会话</a></nav>', config: { publicOrigin: 'https://ecc.example.test' } });
  let authorized = true;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    surface.handle(req, res, url, { csrf: 'fixture-csrf', origin: 'http://localhost', isAuthorized: () => authorized })
      .catch(error => send(res, error.status || 500, { error: error.message }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  async function request(route, body) {
    return fetch(origin + route, { method: body ? 'POST' : 'GET', headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  }
  t.after(async () => {
    await surface.close();
    await new Promise(resolve => { server.close(resolve); server.closeIdleConnections(); });
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, project, stateDir, surface, request, origin, revoke: () => { authorized = false; } };
}

async function open(f, mode = 'plan') {
  const response = await f.request('/review/open', { projectId: 'project', path: mode === 'ui' ? 'ui.html' : 'plan.md', mode });
  assert.equal(response.status, 200, await response.clone().text());
  return response.json();
}

test('original plan canvas remains interactive through authenticated-route prefix adaptation', async t => {
  const f = await fixture(t);
  const landing = await f.request('/review');
  assert.match(await landing.text(), /计划与界面审阅/);
  const session = await open(f);
  assert.match(session.url, /^\/review\/canvas\/[a-f0-9]{12}$/);
  const shell = await (await f.request(session.url)).text();
  assert.match(shell, /src="\/review\/client.js"/);
  assert.match(shell, /src="\/review\/artifact\/[a-f0-9]{12}\//);
  assert.match(shell, /ecc-review-csrf/);
  assert.match(shell, /批准计划/);
  const client = await (await f.request('/review/client.js')).text();
  assert.match(client, /fetch\('\/review\/api\/session\//);
  const artifact = await f.request('/review/artifact/' + session.key + '/');
  assert.match(artifact.headers.get('content-security-policy'), /sandbox/);
  assert.match(await artifact.text(), /src="\/review\/sdk.js"/);
  const feedback = await f.request('/review/api/session/' + session.key + '/feedback', { items: [{ kind: 'chat', text: '请补充执行步骤' }, { kind: 'verdict', verdict: 'request-changes', text: '完善后再提交' }] });
  assert.equal(feedback.status, 200);
  const received = await (await f.request('/review/api/await?key=' + session.key + '&timeoutMs=0')).json();
  assert.equal(received.status, 'feedback');
  assert.equal(received.items.length, 2);
  assert.equal(received.items[1].verdict, 'request-changes');
  const reply = await f.request('/review/api/session/' + session.key + '/reply', { text: '步骤已经补充。' });
  assert.equal(reply.status, 200);
  const refreshed = await (await f.request(session.url)).text();
  assert.match(refreshed, /步骤已经补充/);
  const ended = await fetch(f.origin + '/review/api/session/' + session.key + '/end', { method: 'POST' });
  assert.equal(ended.status, 200);
  const refused = await f.request('/review/open', { projectId: 'project', path: 'plan.md' });
  assert.equal(refused.status, 409);
  assert.equal((await f.request('/review/open', { projectId: 'project', path: 'plan.md', reopen: true })).status, 200);
});

test('original UI canvas edits create durable exports and retain their native queue contract', async t => {
  const f = await fixture(t);
  const session = await open(f, 'ui');
  const shell = await (await f.request(session.url)).text();
  assert.match(shell, /src="\/review\/ui-client.js"/);
  assert.match(shell, /href="\/review\/ui-canvas.css"/);
  const artifact = await (await f.request('/review/artifact/' + session.key + '/')).text();
  assert.match(artifact, /src="\/review\/ui-editor.js"/);
  const response = await f.request('/review/api/session/' + session.key + '/feedback', {
    deliveryId: 'b'.repeat(32), items: [{ kind: 'edits', html: '<!doctype html><html><body><h1 id="hello">你好</h1></body></html>', edits: [{ kind: 'text', selector: '#hello', before: 'Hello', after: '你好' }], viewport: { width: 1280, height: 720 } }],
  });
  assert.equal(response.status, 200, await response.clone().text());
  const received = await (await f.request('/review/api/await?key=' + session.key + '&timeoutMs=0')).json();
  assert.equal(received.status, 'feedback');
  assert.match(received.items[0].exportPath, /\.edited\.html$/);
  assert.match(fs.readFileSync(received.items[0].exportPath, 'utf8'), /你好/);
  assert.ok(fs.existsSync(received.items[0].editsPath));
  assert.equal((await f.request('/review/api/session/' + session.key + '/reply', { text: '已应用', acknowledge: [received.items[0].id] })).status, 200);
});

test('review files are confined and an artifact never receives browser credentials', async t => {
  const f = await fixture(t);
  fs.writeFileSync(path.join(f.root, 'private.md'), 'secret');
  fs.symlinkSync(path.join(f.root, 'private.md'), path.join(f.project, 'outside.md'));
  assert.equal((await f.request('/review/open', { projectId: 'project', path: '../private.md' })).status, 403);
  assert.equal((await f.request('/review/open', { projectId: 'project', path: 'outside.md' })).status, 403);
  assert.equal((await f.request('/review/api/sessions', { file: path.join(f.root, 'private.md') })).status, 403);
  fs.writeFileSync(path.join(f.project, 'art.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><script>window.parent.invalid=true</script></svg>');
  const session = await open(f);
  const svg = await f.request('/review/artifact/' + session.key + '/art.svg');
  assert.equal(svg.status, 200);
  assert.match(svg.headers.get('content-security-policy'), /sandbox/);
  const artifact = await f.request('/review/artifact/' + session.key + '/');
  const source = await artifact.text();
  assert.doesNotMatch(source, /fixture-csrf|ecc-review-csrf|remote-client/);
  assert.equal((await f.request('/review/shutdown', {})).status, 404);
});

test('opaque artifact grants load native SDK and siblings and are revoked with the parent login', async t => {
  const f = await fixture(t);
  fs.writeFileSync(path.join(f.project, 'screen.css'), 'h1{color:green}');
  fs.writeFileSync(path.join(f.project, '.env'), 'TOP_SECRET');
  const session = await open(f);
  const shell = await (await f.request(session.url)).text();
  const artifactPath = shell.match(/src="(\/review\/artifact\/[a-f0-9]{12}\/[a-f0-9]{48}\/)"/)[1];
  const artifact = await f.request(artifactPath);
  const markup = await artifact.text();
  assert.match(markup, /src="__ecc-sdk.js"/);
  assert.match(artifact.headers.get('content-security-policy'), /^sandbox/);
  assert.equal(artifact.headers.get('referrer-policy'), 'no-referrer');
  const sdk = await f.request(artifactPath + '__ecc-sdk.js');
  assert.equal(sdk.status, 200);
  assert.equal(sdk.headers.get('cross-origin-resource-policy'), 'cross-origin');
  assert.doesNotMatch(await sdk.text(), /fixture-csrf|ecc-review-csrf/);
  assert.equal((await f.request(artifactPath + 'screen.css')).status, 200);
  assert.equal((await f.request(artifactPath + '.env')).status, 403);
  const bad = artifactPath.replace(/[a-f0-9]{48}/, '0'.repeat(48));
  assert.equal((await f.request(bad)).status, 404);
  f.revoke();
  assert.equal((await f.request(artifactPath + '__ecc-sdk.js')).status, 404);
  assert.equal((await f.request(artifactPath + 'screen.css')).status, 404);
});

test('the original plan CLI uses the managed bridge without creating another state writer', async t => {
  const f = await fixture(t);
  await f.surface.start();
  const cli = path.resolve(__dirname, '../../scripts/plan-canvas.js');
  const env = { ...process.env, ...f.surface.agentEnvironment };
  const response = await exec(process.execPath, [cli, 'open', path.join(f.project, 'plan.md'), '--no-open'], { env, timeout: 10000 });
  const session = JSON.parse(response.stdout);
  assert.match(session.url, /^https:\/\/ecc.example.test\/review\/canvas\/[a-f0-9]{12}$/);
  const list = await (await f.request('/review/api/sessions')).json();
  assert.equal(list.sessions.length, 1);
  const key = list.sessions[0].key;
  await f.request('/review/api/session/' + key + '/feedback', { items: [{ kind: 'chat', text: '远程反馈' }] });
  const awaited = await exec(process.execPath, [cli, 'await', path.join(f.project, 'plan.md'), '--timeout-ms', '0', '--reply', '代理正在处理'], { env, timeout: 10000 });
  assert.equal(JSON.parse(awaited.stdout).items[0].text, '远程反馈');
  const stop = await exec(process.execPath, [cli, 'stop'], { env, timeout: 10000 }).then(() => null, error => error);
  assert.ok(stop);
  assert.match(stop.stdout, /ECC 工作台管理/);
  assert.equal((await f.request('/review/api/sessions')).status, 200);
});

}
