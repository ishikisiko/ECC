'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const [nodeMajor, nodeMinor] = process.versions.node.split('.').map(Number);
if (nodeMajor < 22 || (nodeMajor === 22 && nodeMinor < 13)) {
  test('ECC remote workbench requires Node.js 22.13 or newer', { skip: true }, () => {});
} else {

const { createControlSurface } = require('../../scripts/lib/remote-dashboard/control-surface');
const { buildControlPaneAction } = require('../../scripts/lib/control-pane/actions');

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-control-remote-'));
  const config = { control: { dbPath: path.join(dir, 'native.db'), stateDbPath: path.join(dir, 'state.db') },
    projects: new Map([['project', { name: '测试项目', path: dir }]]) };
  const surface = createControlSurface({
    stateDir: dir, repoRoot: path.resolve(__dirname, '../..'), config,
    listSessions: () => [{ id: 'native-thread', name: '实际 Codex 任务', projectId: 'project', model: 'codex-model', createdAt: 1, updatedAt: 2, active: true }],
    renderNav: () => '<nav id="workbench-nav">工作台</nav>',
  });
  const server = http.createServer((req, res) => {
    void surface.handle(req, res, new URL(req.url, 'http://127.0.0.1'), { csrf: 'test-csrf', origin: 'http://127.0.0.1' });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await surface.close();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { url: 'http://127.0.0.1:' + server.address().port, surface };
}

test('control integration mounts all original views and injects same-origin authenticated navigation', async t => {
  const { url, surface } = await fixture(t);
  assert.equal(surface.matches('/control'), true);
  assert.equal(surface.matches('/control/api/snapshot'), true);
  assert.equal(surface.matches('/controller'), false);
  for (const route of ['/control', '/control/proximity', '/control/control-plane']) {
    const response = await fetch(url + route);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-security-policy'), /default-src 'self'/);
    const html = await response.text();
    assert.match(html, /workbench-nav/);
    assert.match(html, /X-ECC-CSRF/);
    assert.match(html, /test-csrf/);
    assert.doesNotMatch(html, /<script[^>]+src="https?:/);
    for (const [, script] of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) new vm.Script(script);
  }
});

test('control snapshot and projections include actual remote sessions without creating native history', async t => {
  const { url } = await fixture(t);
  const snapshot = await (await fetch(url + '/control/api/snapshot')).json();
  assert.equal(snapshot.schemaVersion, 'ecc.control-pane.snapshot.v1');
  assert.equal(snapshot.sessions[0].id, 'native-thread');
  assert.equal(snapshot.sessions[0].source, 'ecc-remote');
  assert.equal(snapshot.sessions[0].task, '实际 Codex 任务');
  assert.equal(snapshot.summary.runningSessions, 1);
  assert.equal(snapshot.summary.totalSessions, 1);
  const proximity = await (await fetch(url + '/control/api/proximity')).json();
  assert.equal(proximity.counts.agents, 0);
  const projection = await (await fetch(url + '/control/api/control-plane')).json();
  assert.equal(projection.tasks[0].id, 'native-thread');
});

test('configured native executable preserves original graph command arguments without invoking cargo', () => {
  const action = buildControlPaneAction('recall-knowledge', { repoRoot: '/example', command: ['/bin/ecc-tui', '--flag'], cwd: '/run', query: '需要检索的知识' });
  assert.equal(action.command, '/bin/ecc-tui');
  assert.deepEqual(action.args.slice(0, 4), ['--flag', 'graph', 'recall', '需要检索的知识']);
  assert.equal(action.cwd, '/run');
  assert.equal(buildControlPaneAction('open-dashboard', { repoRoot: '/example' }).executable, false);
});

}
