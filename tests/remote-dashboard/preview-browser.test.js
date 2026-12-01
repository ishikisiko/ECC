'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { createPreviewBrowser, browserUrl, viewport } = require('../../scripts/lib/remote-dashboard/preview-browser');

function fakeChromium({ paint = () => Buffer.from('fixture-jpeg') } = {}) {
  const calls = [];
  const contexts = [];
  const browser = new EventEmitter();
  browser.isConnected = () => true;
  browser.close = async () => { calls.push('browser.close'); };
  browser.newContext = async () => {
    const context = new EventEmitter();
    contexts.push(context);
    context.route = async () => {};
    context.close = async () => { calls.push('context.close'); };
    context.clearCookies = async () => { calls.push('clearCookies'); };
    context.newCDPSession = async () => ({ send: async () => ({ currentIndex: 1, entries: [{}, {}] }), detach: async () => {} });
    context.newPage = async () => {
      let current = 'about:blank';
      let dimensions = { width: 1280, height: 800 };
      return {
        url: () => current, title: async () => current === 'about:blank' ? '' : 'Fixture web page',
        goto: async url => { current = url; calls.push(['goto', url]); },
        reload: async () => { calls.push('reload'); },
        goBack: async () => {}, goForward: async () => {},
        setViewportSize: async value => { dimensions = value; }, viewportSize: () => dimensions,
        screenshot: async () => { calls.push('screenshot'); return paint(); }, context: () => context,
        close: async () => { calls.push('page.close'); },
        emulateMedia: async () => {}, evaluate: async () => {},
        mouse: { click: async (...args) => { calls.push(['click', ...args]); }, wheel: async (...args) => { calls.push(['wheel', ...args]); } },
        keyboard: { insertText: async text => { calls.push(['text', text]); }, press: async key => { calls.push(['key', key]); } },
      };
    };
    return context;
  };
  return { calls, contexts, executablePath: () => '', launch: async () => { calls.push('launch'); return browser; } };
}

async function fixture(t, options) {
  const chromium = fakeChromium(options);
  const preview = createPreviewBrowser({ chromium });
  const server = http.createServer((req, res) => {
    preview.handle(req, res, new URL(req.url, 'http://fixture'), { token: req.headers['x-test-owner'] || 'one' })
      .catch(error => { res.writeHead(error.status || 500); res.end(error.message); });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await preview.close(); await new Promise(resolve => server.close(resolve)); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  return {
    chromium, preview,
    request: (operation, body, owner = 'one') => fetch(origin + '/api/remote/browser/' + operation, {
      method: body ? 'POST' : 'GET', headers: { 'x-test-owner': owner, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    }),
  };
}

test('preview validates URL schemes, credentials and bounded viewport sizes', () => {
  assert.equal(browserUrl('http://localhost:5173/path?q=x'), 'http://localhost:5173/path?q=x');
  for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'https://user:secret@example.com', 'invalid']) {
    assert.throws(() => browserUrl(url), error => error.status === 400);
  }
  assert.deepEqual(viewport({ _tag: 'fill' }), { width: 1280, height: 800 });
  assert.deepEqual(viewport({ _tag: 'freeform', width: 1440, height: 900 }), { width: 1440, height: 900 });
  assert.throws(() => viewport({ width: 3000, height: 2000 }), error => error.status === 400);
});

test('slow screenshots coalesce and panel resize preserves fill mode', async t => {
  let release;
  let painting;
  const started = new Promise(resolve => { painting = resolve; });
  const frame = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, { paint: () => { painting(); return frame; } });
  const tab = await (await f.request('open', { threadId: 'thread-one', url: 'https://example.invalid' })).json();
  const ids = { threadId: 'thread-one', tabId: tab.tabId };
  const resized = await (await f.request('resize', { ...ids, followPanel: true, size: { width: 480, height: 680 } })).json();
  assert.deepEqual(resized.viewport, { _tag: 'fill' });
  const route = 'frame?' + new URLSearchParams(ids);
  const first = f.request(route);
  await started;
  await new Promise(resolve => setTimeout(resolve, 380));
  const second = f.request(route);
  await new Promise(resolve => setTimeout(resolve, 35));
  release(Buffer.from('fixture-jpeg'));
  assert.deepEqual((await Promise.all([first, second])).map(response => response.status), [200, 200]);
  assert.equal(f.chromium.calls.filter(call => call === 'screenshot').length, 1);
});

test('preview starts lazily and isolates browser tabs between ECC logins', async t => {
  const f = await fixture(t);
  assert.equal((await f.request('list?threadId=thread-one')).status, 200);
  assert.deepEqual(f.chromium.calls, []);
  assert.equal((await f.request('open', { threadId: 'thread-one', url: 'file:///etc/passwd' })).status, 400);
  assert.deepEqual(f.chromium.calls, []);
  const response = await f.request('open', { threadId: 'thread-one', url: 'http://localhost:5173/' });
  assert.equal(response.status, 200);
  const tab = await response.json();
  assert.equal(tab.navStatus._tag, 'Success');
  assert.equal(tab.runtime, 'server');
  const other = await f.request('list?threadId=thread-one', undefined, 'two');
  assert.deepEqual((await other.json()).sessions, []);
  assert.equal((await f.request('frame?threadId=thread-one&tabId=' + tab.tabId, undefined, 'two')).status, 404);
  const otherTab = await f.request('open', { threadId: 'thread-two' }, 'two');
  assert.equal(otherTab.status, 200);
  assert.equal(f.chromium.contexts.length, 2);
  assert.equal(f.chromium.calls.filter(call => call === 'launch').length, 1);
});

test('preview paints bounded frames and sends page input without leaking another tab', async t => {
  const f = await fixture(t);
  const tab = await (await f.request('open', { threadId: 'thread-one', url: 'https://example.com' })).json();
  const ids = { threadId: 'thread-one', tabId: tab.tabId };
  const frame = await f.request('frame?threadId=thread-one&tabId=' + tab.tabId);
  assert.equal(frame.headers.get('content-type'), 'image/jpeg');
  assert.equal(await frame.text(), 'fixture-jpeg');
  assert.equal(JSON.parse(decodeURIComponent(frame.headers.get('x-ecc-preview'))).navStatus.title, 'Fixture web page');
  for (const input of [{ action: 'click', x: 20, y: 40 }, { action: 'text', text: 'ECC browser' }, { action: 'key', key: 'Enter' }, { action: 'scroll', deltaX: 0, deltaY: 200 }]) {
    assert.equal((await f.request('action', { ...ids, ...input })).status, 200);
  }
  assert.equal((await f.request('action', { ...ids, action: 'click', x: -1, y: 0 })).status, 400);
  assert.equal((await f.request('action', { ...ids, action: 'key', key: 'Control+O' })).status, 400);
  assert.equal((await f.request('resize', { ...ids, viewport: { _tag: 'freeform', width: 1440, height: 900 } })).status, 200);
  assert.equal((await f.request('adjust', { ...ids, colorScheme: 'dark', zoomFactor: 1.2, clear: 'cookies' })).status, 200);
  assert.ok(f.chromium.calls.includes('clearCookies'));
  assert.equal((await f.request('close', ids)).status, 200);
  assert.equal((await f.request('frame?threadId=thread-one&tabId=' + tab.tabId)).status, 404);
});

test('preview caps all live tabs and releases a logged out browser context', async t => {
  const f = await fixture(t);
  for (let index = 0; index < 4; index++) {
    assert.equal((await f.request('open', { threadId: 'thread-one' })).status, 200);
  }
  assert.equal((await f.request('open', { threadId: 'thread-one' })).status, 429);
  await f.preview.closeSession({ token: 'one' });
  assert.ok(f.chromium.calls.includes('context.close'));
  assert.deepEqual((await (await f.request('list?threadId=thread-one')).json()).sessions, []);
});
