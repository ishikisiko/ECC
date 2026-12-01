'use strict';

const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  test('T3 workspace requires Node.js 22.13 or newer', { skip: true }, () => {});
} else {
  const { createRemoteDashboard } = require('../../scripts/lib/remote-dashboard/server');

  class TestCodex extends EventEmitter {
    constructor() {
      super();
      this.ready = false;
    }

    async start() { this.ready = true; }
    async close() { this.ready = false; }
    async call(method) {
      if (method === 'model/list') return { data: [] };
      throw new Error('Unexpected Codex method in T3 fixture ' + method);
    }
  }

  async function fixture(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-t3-workspace-'));
    const project = path.join(dir, 'project');
    fs.mkdirSync(project);
    const accessKeyFile = path.join(dir, 'access.key');
    const key = randomUUID() + randomUUID();
    fs.writeFileSync(accessKeyFile, key, { mode: 0o600 });
    const requests = [];
    const upgrades = [];
    const sockets = new Set();
    const native = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      requests.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
      if (req.url === '/api/fixture-stream') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: {"running":true}\n\n');
        return;
      }
      if (req.url.startsWith('/api/')) {
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'public, max-age=3600' });
        res.end(JSON.stringify({ native: true, method: req.method, url: req.url }));
      } else {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><title>ECC 原生工作区</title><main>原生会话界面</main>');
      }
    });
    native.on('connection', socket => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });
    native.on('upgrade', (req, socket) => {
      upgrades.push({ url: req.url, headers: req.headers });
      const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
      socket.on('data', () => {});
    });
    await new Promise(resolve => native.listen(0, '127.0.0.1', resolve));
    const nativePort = native.address().port;
    const token = 'fixture-service-' + randomUUID();
    const runtime = {
      ready: true,
      starts: 0,
      closes: 0,
      async start() { this.starts++; this.ready = true; },
      endpoint: () => runtime.ready ? { port: nativePort, token } : null,
      async close() { this.closes++; this.ready = false; },
    };
    const app = createRemoteDashboard({
      config: {
        port: 0, stateDir: path.join(dir, 'state'), codexHome: path.join(dir, 'codex'), accessKeyFile,
        projects: [{ id: 'project', name: '测试项目', path: project }],
        t3: { binary: process.execPath, port: nativePort },
      },
      engine: new TestCodex(),
      t3Runtime: runtime,
      reportError: () => {},
    });
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    const f = { app, dir, key, native, nativePort, token, runtime, requests, upgrades, cookie: '', csrf: '', origin: 'http://127.0.0.1:' + app.server.address().port };
    t.after(async () => {
      await app.close();
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => native.close(resolve));
      fs.rmSync(dir, { recursive: true, force: true });
    });
    return f;
  }

  function request(f, route, { method = 'GET', headers = {}, body } = {}) {
    return fetch(f.origin + route, {
      method, redirect: 'manual',
      headers: { ...(f.cookie ? { cookie: f.cookie } : {}), ...headers },
      ...(body === undefined ? {} : { body }),
    });
  }

  async function login(f, next = '/') {
    const response = await request(f, '/login?next=' + encodeURIComponent(next), {
      method: 'POST', headers: { origin: f.origin, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ key: f.key }).toString(),
    });
    assert.equal(response.status, 303);
    f.cookie = response.headers.get('set-cookie').split(';')[0];
    const bootstrap = await request(f, '/api/remote/bootstrap');
    assert.equal(bootstrap.status, 200);
    f.csrf = (await bootstrap.json()).csrf;
    return response;
  }

  function upgrade(f, route = '/ws', headers = {}) {
    return new Promise((resolve, reject) => {
      const req = http.request(f.origin + route, {
        headers: {
          connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13',
          'sec-websocket-key': 'MDEyMzQ1Njc4OWFiY2RlZg==',
          ...(f.cookie ? { cookie: f.cookie } : {}), origin: f.origin, ...headers,
        },
      });
      req.setTimeout(1500, () => req.destroy(new Error('WebSocket handshake timed out')));
      req.on('error', reject);
      req.on('response', response => {
        response.resume();
        response.once('end', () => resolve({ status: response.statusCode }));
      });
      req.on('upgrade', (response, socket) => {
        socket.setTimeout(0);
        resolve({ status: response.statusCode, socket });
      });
      req.end();
    });
  }

  test('native root and thread deep links survive the ECC login flow', async t => {
    const f = await fixture(t);
    const threadPath = '/test-env/test-thread?panel=diff';
    const unauthenticated = await request(f, threadPath);
    assert.equal(unauthenticated.status, 303);
    assert.equal(unauthenticated.headers.get('location'), '/login?next=' + encodeURIComponent(threadPath));
    const authenticated = await login(f, threadPath);
    assert.equal(authenticated.headers.get('location'), threadPath);
    for (const route of ['/', threadPath, '/draft/test-draft', '/settings/projects']) {
      const response = await request(f, route);
      assert.equal(response.status, 200, route);
      assert.match(await response.text(), /原生会话界面/, route);
      assert.equal(f.requests.at(-1).url, route);
    }
  });

  test('ECC tools and existing conversations stay accessible beside the native workspace', async t => {
    const f = await fixture(t);
    await login(f);
    const classic = await request(f, '/classic-sessions');
    assert.equal(classic.status, 200);
    assert.match(await classic.text(), /id="(?:project|project-select)"|ECC 会话/);
    const catalog = await request(f, '/catalog');
    assert.equal(catalog.status, 200);
    assert.match(await catalog.text(), /ECC 技能目录/);
    assert.equal(f.requests.length, 0, 'ECC tool requests must not reach the native service');
  });

  test('native APIs require ECC authentication and receive only the gateway bearer', async t => {
    const f = await fixture(t);
    assert.equal((await request(f, '/api/orchestration/shell')).status, 401);
    await login(f);
    const response = await request(f, '/api/orchestration/shell?limit=4', {
      headers: { authorization: 'Bearer browser-supplied', 'x-forwarded-host': 'outside.invalid', 'x-forwarded-proto': 'https' },
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).native, true);
    assert.match(response.headers.get('cache-control'), /no-store/);
    const upstream = f.requests.at(-1);
    assert.equal(upstream.url, '/api/orchestration/shell?limit=4');
    assert.equal(upstream.headers.authorization, 'Bearer ' + f.token);
    assert.equal(upstream.headers.cookie, undefined);
    assert.notEqual(upstream.headers['x-forwarded-host'], 'outside.invalid');
    assert.notEqual(upstream.headers['x-forwarded-proto'], 'https');
    assert.equal(upstream.headers.host, '127.0.0.1:' + f.nativePort);
  });

  test('reloading the native client keeps the API budget available', async t => {
    const f = await fixture(t);
    await login(f);
    const assetPath = '/assets/session-D9TgqqDe.js';
    for (let i = 0; i < 370; i++) {
      const response = await request(f, assetPath);
      assert.equal(response.status, 200, 'client bundle request ' + i);
      assert.match(response.headers.get('cache-control'), /^private,.*\bimmutable\b/);
      await response.text();
    }
    const attachment = await request(f, '/api/assets/private-D9TgqqDe.js');
    assert.equal(attachment.status, 200);
    assert.match(attachment.headers.get('cache-control'), /no-store/);
  });

  test('native asset loads have a separate concurrent connection allowance', async t => {
    const f = await fixture(t);
    await login(f);
    const streams = [];
    try {
      for (let i = 0; i < 64; i++) {
        const response = await request(f, '/api/fixture-stream');
        assert.equal(response.status, 200);
        streams.push(response.body);
      }
      const asset = await request(f, '/assets/session-D9TgqqDe.js');
      assert.equal(asset.status, 200);
      await asset.text();
      const overflow = await request(f, '/api/fixture-stream');
      assert.equal(overflow.status, 429);
    } finally {
      await Promise.all(streams.map(stream => stream.cancel()));
    }
  });

  test('native mutations use exact same-origin validation without ECC-specific CSRF headers', async t => {
    const f = await fixture(t);
    await login(f);
    const route = '/api/projects/mutate';
    for (const origin of [undefined, 'https://outside.invalid']) {
      const response = await request(f, route, {
        method: 'POST', headers: { ...(origin ? { origin } : {}), 'content-type': 'application/json' }, body: '{}',
      });
      assert.equal(response.status, 403);
    }
    const accepted = await request(f, route, {
      method: 'POST', headers: { origin: f.origin, 'content-type': 'application/json' }, body: '{"operation":"test"}',
    });
    assert.equal(accepted.status, 200);
    assert.equal(f.requests.at(-1).body, '{"operation":"test"}');
    assert.equal(f.requests.at(-1).headers.origin, f.origin);
    assert.equal(f.requests.at(-1).headers['x-ecc-csrf'], undefined);
  });

  test('reusable native credential issuance remains behind ECC login management', async t => {
    const f = await fixture(t);
    await login(f);
    for (const route of ['/api/auth/pairing-token', '/api/auth/browser-session', '/oauth/token']) {
      const response = await request(f, route, {
        method: 'POST', headers: { origin: f.origin, 'content-type': 'application/json' }, body: '{}',
      });
      assert.ok([403, 404].includes(response.status), route);
    }
    assert.equal(f.requests.length, 0);
    const ticket = await request(f, '/api/auth/websocket-ticket', {
      method: 'POST', headers: { origin: f.origin, 'content-type': 'application/json' }, body: '{}',
    });
    assert.equal(ticket.status, 200);
  });

  test('native WebSockets require the ECC session and exact browser origin', { timeout: 10000 }, async t => {
    const f = await fixture(t);
    const anonymous = await upgrade(f);
    assert.ok([401, 403].includes(anonymous.status));
    await login(f);
    for (const headers of [{ origin: 'https://outside.invalid' }, { origin: '' }]) {
      const denied = await upgrade(f, '/ws', headers);
      assert.equal(denied.status, 403);
    }
    const connected = await upgrade(f, '/ws?wsTicket=native-fixture');
    assert.equal(connected.status, 101);
    t.after(() => connected.socket.destroy());
    assert.equal(f.upgrades.at(-1).url, '/ws?wsTicket=native-fixture');
    assert.equal(f.upgrades.at(-1).headers.authorization, 'Bearer ' + f.token);
    assert.equal(f.upgrades.at(-1).headers.cookie, undefined);
    const disconnected = once(connected.socket, 'close');
    const logout = await request(f, '/logout', {
      method: 'POST', headers: { origin: f.origin, 'x-ecc-csrf': f.csrf, 'content-type': 'application/json' }, body: '{}',
    });
    assert.equal(logout.status, 200);
    await disconnected;
    assert.equal((await request(f, '/api/orchestration/shell')).status, 401);
    assert.ok([401, 403].includes((await upgrade(f)).status));
  });

  test('native HTTP streams deliver events immediately and disconnect on ECC logout', { timeout: 10000 }, async t => {
    const f = await fixture(t);
    await login(f);
    const response = await request(f, '/api/fixture-stream');
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    const first = await reader.read();
    assert.equal(first.done, false);
    assert.match(new TextDecoder().decode(first.value), /"running":true/);
    const ended = reader.read().then(result => result.done, () => true);
    const logout = await request(f, '/logout', {
      method: 'POST', headers: { origin: f.origin, 'x-ecc-csrf': f.csrf, 'content-type': 'application/json' }, body: '{}',
    });
    assert.equal(logout.status, 200);
    assert.equal(await ended, true);
  });

  test('native downtime shows a recoverable response and preserves ECC tools', async t => {
    const f = await fixture(t);
    await login(f);
    f.runtime.ready = false;
    const native = await request(f, '/');
    assert.equal(native.status, 503);
    assert.match(await native.text(), /classic-sessions/);
    assert.equal((await request(f, '/classic-sessions')).status, 200);
    assert.equal((await request(f, '/catalog')).status, 200);
  });
}
