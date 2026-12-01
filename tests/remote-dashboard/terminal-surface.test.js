'use strict';

const test = require('node:test');
const [nodeMajor, nodeMinor] = process.versions.node.split('.').map(Number);
if (nodeMajor < 22 || (nodeMajor === 22 && nodeMinor < 13)) {
  test('ECC remote workbench requires Node.js 22.13 or newer', { skip: true }, () => {});
} else {

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const http = require('node:http');
const { once } = require('node:events');
const { createTerminalSurface, terminalOutputFilter } = require('../../scripts/lib/remote-dashboard/terminal-surface');

const browserA = 'browser-a-0123456789';
const browserB = 'browser-b-0123456789';

class FakePty extends EventEmitter {
  constructor() { super(); this.written = []; this.resized = []; this.alive = true; }
  onData(callback) { this.on('data', callback); }
  onExit(callback) { this.on('exit', callback); }
  write(data) { this.written.push(data); }
  resize(cols, rows) { this.resized.push([cols, rows]); }
  pause() { this.paused = true; }
  resume() { this.paused = false; }
  kill() { if (this.alive) { this.alive = false; this.emit('exit', { exitCode: 0 }); } }
}

async function fixture(t) {
  const processes = [];
  const pty = { spawn(command, args, options) {
    const process = new FakePty();
    processes.push({ command, args, options, process });
    return process;
  } };
  const surface = createTerminalSurface({
    stateDir: '/tmp/unused', config: { control: { command: ['/known/ecc-tui', '--configured'], configPath: '/tmp/native/ecc2.toml' } },
    repoRoot: process.cwd(), renderNav: () => '<nav>工作台导航</nav>',
  }, { pty });
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (!surface.matches(url.pathname)) { res.writeHead(404).end(); return; }
    const context = { csrf: 'test-token', origin: 'http://127.0.0.1', session: { token: req.headers['test-session'] || 'session-a', expires: Date.now() + 60000 } };
    surface.handle(req, res, url, context).catch(error => {
      if (res.headersSent) return res.end();
      res.writeHead(error.status || 500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: error.message }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const request = (route, body, headers = {}) => fetch(base + '/terminal' + route, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  t.after(async () => {
    await surface.close();
    await new Promise(resolve => server.close(resolve));
  });
  return { surface, processes, request, base };
}

const eventBuffers = new WeakMap();
async function nextEvent(reader) {
  let text = eventBuffers.get(reader) || '';
  while (true) {
    const end = text.indexOf('\n\n');
    if (end >= 0) {
      const frame = text.slice(0, end);
      text = text.slice(end + 2);
      eventBuffers.set(reader, text);
      const data = frame.split('\n').find(line => line.startsWith('data: '));
      if (data) return JSON.parse(data.slice(6));
      continue;
    }
    const { value, done } = await reader.read();
    if (done) throw new Error('Unexpected end of terminal events');
    text += Buffer.from(value).toString('utf8');
  }
}

test('terminal output blocks fragmented string controls and preserves native TUI cursor sequences', () => {
  const filter = terminalOutputFilter();
  assert.equal(filter('start\x1b]52;c;'), 'start');
  assert.equal(filter('private clipboard\x1b'), '');
  assert.equal(filter('\\\x1b[2J\x1b[31mtext'), '\x1b[2J\x1b[31mtext');
  assert.equal(filter('\x1bPdevice\x1b\\\x1b]8;;https://external.invalid\x07link\x1b]8;;\x07'), 'link');
  assert.equal(filter('\x9dtitle\x9cend'), 'end');
});

test('terminal runs only the configured native dashboard and validates controls', async t => {
  const f = await fixture(t);
  const page = await f.request('');
  assert.equal(page.status, 200);
  assert.match(await page.text(), /工作台导航/);
  assert.match(page.headers.get('content-security-policy'), /default-src 'self'/);
  const started = await f.request('/start', { clientId: browserA, cols: 100, rows: 30, command: 'ignored untrusted command' });
  assert.equal(started.status, 200);
  assert.equal((await started.json()).owned, true);
  assert.equal(f.processes[0].command, '/known/ecc-tui');
  assert.deepEqual(f.processes[0].args, ['--configured', 'dashboard']);
  assert.equal(f.processes[0].options.cwd, '/tmp/native');
  assert.equal((await f.request('/input', { clientId: browserA, data: '\x1b[A' })).status, 200);
  assert.deepEqual(f.processes[0].process.written, ['\x1b[A']);
  assert.equal((await f.request('/resize', { clientId: browserA, cols: 110, rows: 35 })).status, 200);
  assert.deepEqual(f.processes[0].process.resized.at(-1), [110, 35]);
  assert.equal((await f.request('/resize', { clientId: browserA, cols: 100000, rows: 35 })).status, 400);
  assert.equal((await f.request('/input', { clientId: browserA, data: 'x'.repeat(9000) })).status, 400);
  assert.equal((await f.request('/start', { clientId: 'invalid' })).status, 400);
});

test('terminal keeps one PTY through refresh and detach and allows explicit takeover', async t => {
  const f = await fixture(t);
  await f.request('/start', { clientId: browserA });
  await f.request('/start', { clientId: browserA });
  assert.equal(f.processes.length, 1);
  assert.equal((await f.request('/start', { clientId: browserB }, { 'test-session': 'session-b' })).status, 409);
  assert.equal((await f.request('/input', { clientId: browserB, data: 'x' }, { 'test-session': 'session-b' })).status, 409);
  const claimed = await f.request('/start', { clientId: browserB, takeover: true }, { 'test-session': 'session-b' });
  assert.equal((await claimed.json()).owned, true);
  assert.equal(f.processes.length, 1);
  assert.equal((await f.request('/input', { clientId: browserA, data: 'x' })).status, 409);
  assert.equal((await f.request('/detach', { clientId: browserB }, { 'test-session': 'session-b' })).status, 200);
  assert.equal(f.processes[0].process.alive, true);
  assert.equal((await f.request('/start', { clientId: browserA })).status, 200);
  assert.equal((await f.request('/lease', { clientId: browserA })).status, 200);
  assert.equal((await f.request('/stop', { clientId: browserA })).status, 200);
  assert.equal(f.processes[0].process.alive, false);
  const stopped = await (await f.request('/state?clientId=' + browserA)).json();
  assert.equal(stopped.running, false);
  assert.equal(stopped.exitCode, 0);
});

test('terminal reconnect reconstructs the current native screen and streams later output', async t => {
  const f = await fixture(t);
  await f.request('/start', { clientId: browserA, cols: 100, rows: 30 });
  const process = f.processes[0].process;
  process.emit('data', '\x1b[2J\x1b[HECC native screen\x1b]52;c;blocked\x07');
  const stream = await fetch(f.base + '/terminal/events?clientId=' + browserA);
  const reader = stream.body.getReader();
  try {
    const snapshot = await nextEvent(reader);
    assert.match(snapshot.data, /ECC native screen/);
    assert.doesNotMatch(snapshot.data, /blocked|52;c/);
    assert.equal(snapshot.owned, true);
    process.emit('data', '\r\nnext native output');
    const output = await nextEvent(reader);
    assert.ok(output.sequence > snapshot.sequence);
    assert.equal(output.generation, snapshot.generation);
    assert.equal(output.data, '\r\nnext native output');
  } finally {
    await reader.cancel();
  }
  const again = await fetch(f.base + '/terminal/events?clientId=' + browserA);
  const restoredReader = again.body.getReader();
  try {
    const snapshot = await nextEvent(restoredReader);
    assert.match(snapshot.data, /ECC native screen/);
    assert.match(snapshot.data, /next native output/);
    assert.equal(f.processes.length, 1);
  } finally {
    await restoredReader.cancel();
  }
});

test('terminal reset uses a new generation and close terminates the native process', async t => {
  const f = await fixture(t);
  const first = await (await f.request('/start', { clientId: browserA })).json();
  await f.request('/stop', { clientId: browserA });
  const second = await (await f.request('/start', { clientId: browserA })).json();
  assert.notEqual(first.generation, second.generation);
  assert.equal(f.processes.length, 2);
  await f.surface.close();
  assert.equal(f.processes[1].process.alive, false);
  assert.equal((await f.request('/start', { clientId: browserA })).status, 503);
});

test('terminal serves local xterm assets and rejects unknown routes and invalid input', async t => {
  const f = await fixture(t);
  for (const asset of ['/app.js', '/style.css', '/xterm.js', '/xterm.css', '/fit.js']) {
    const response = await f.request(asset);
    assert.equal(response.status, 200);
    assert.ok(Number(response.headers.get('content-length')) > 0 || (await response.text()).length > 0);
  }
  assert.equal((await f.request('/unknown')).status, 404);
  assert.equal((await f.request('/unknown', { clientId: browserA })).status, 404);
  assert.equal((await f.request('/input', { clientId: browserA, data: 'x' })).status, 409);
  assert.equal((await f.request('/state?clientId=x')).status, 400);
  await f.request('/start', { clientId: browserA });
  assert.equal((await f.request('/input', { clientId: browserA, data: '' })).status, 400);
  assert.equal((await f.request('/resize', { clientId: browserA, cols: 100, rows: 1 })).status, 400);
});

test('terminal startup failure releases ownership and produces a clear service error', async () => {
  const surface = createTerminalSurface({ config: { control: { command: '/missing/ecc-tui' } }, repoRoot: process.cwd() }, {
    pty: { spawn() { throw new Error('not found'); } },
  });
  const req = require('node:stream').Readable.from([Buffer.from(JSON.stringify({ clientId: browserA }))]);
  req.method = 'POST';
  req.headers = { 'content-type': 'application/json' };
  await assert.rejects(surface.handle(req, {}, new URL('http://localhost/terminal/start'), {
    csrf: 'test', session: { token: 'session' },
  }), error => error.status === 503 && error.message.includes('无法启动'));
  await surface.close();
});

test('native pseudo-terminal executes a fixed application and accepts keyboard input', async t => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-native-terminal-'));
  const filename = path.join(directory, 'dashboard.cjs');
  fs.writeFileSync(filename, `
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdout.write('ECC_NATIVE_TERMINAL_READY\\r\\n');
    process.stdin.on('data', data => process.stdout.write('KEY:' + data.toString() + '\\r\\n'));
  `);
  const surface = createTerminalSurface({ config: { control: { command: [process.execPath, filename], cwd: directory } }, repoRoot: directory });
  const server = http.createServer((req, res) => surface.handle(req, res, new URL(req.url, 'http://localhost'), {
    csrf: 'test', session: { token: 'session', expires: Date.now() + 60000 },
  }).catch(error => { res.writeHead(error.status || 500).end(error.message); }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await surface.close();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const sendInput = (route, body) => fetch(origin + '/terminal/' + route, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ clientId: browserA, ...body }),
  });
  assert.equal((await sendInput('start', { cols: 100, rows: 30 })).status, 200);
  const response = await fetch(origin + '/terminal/events?clientId=' + browserA);
  const reader = response.body.getReader();
  let output = '';
  try {
    while (!output.includes('ECC_NATIVE_TERMINAL_READY')) output += (await nextEvent(reader)).data || '';
    assert.equal((await sendInput('input', { data: 'ECC_NATIVE_KEY' })).status, 200);
    while (!output.includes('KEY:ECC_NATIVE_KEY')) output += (await nextEvent(reader)).data || '';
    assert.match(output, /KEY:ECC_NATIVE_KEY/);
  } finally {
    await reader.cancel();
  }
});

}
