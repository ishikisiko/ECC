'use strict';

const http = require('node:http');
const { send } = require('./http');

const hopHeaders = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade',
]);
const credentialRoutes = new Set([
  '/api/auth/pairing-token', '/api/auth/browser-session', '/oauth/token',
  '/api/peer-link/client-pairing', '/api/t3-connect/mint-credential',
]);
const guestCookie = /^t3_guest_[a-zA-Z0-9_-]+$/;
const safeMethods = new Set(['GET', 'HEAD', 'OPTIONS']);
const allowedMethods = new Set([...safeMethods, 'POST', 'PUT', 'PATCH', 'DELETE']);
const unavailable = '会话服务正在连接，请稍后重试。已有 ECC 会话可从 /classic-sessions 继续访问。';

function isT3ClientAsset(pathname) {
  return /^\/assets\/(?:[\w.-]+\/)*[\w.-]+-[\w-]{8}\.[\w]+$/u.test(pathname);
}

function cleanHeaders(input) {
  const blocked = new Set(hopHeaders);
  for (const value of String(input.connection || '').split(',')) blocked.add(value.trim().toLowerCase());
  const output = {};
  for (const [name, value] of Object.entries(input)) {
    if (value !== undefined && !blocked.has(name.toLowerCase())) output[name.toLowerCase()] = value;
  }
  return output;
}

function guestCookies(cookie) {
  return String(cookie || '').split(';').map(value => value.trim()).filter(value =>
    guestCookie.test(value.slice(0, value.indexOf('=')))
  ).join('; ');
}

function upstreamHeaders(req, origin, target, websocket, pathname) {
  const result = cleanHeaders(req.headers);
  for (const name of Object.keys(result)) {
    if (name === 'cookie' || name === 'authorization' || name === 'forwarded' || name === 'dpop' ||
        name.startsWith('x-forwarded-') || name.startsWith('cf-') || name === 'x-real-ip' ||
        name.startsWith('x-ecc-')) delete result[name];
  }
  const base = new URL(origin);
  result.host = '127.0.0.1:' + target.port;
  result.authorization = 'Bearer ' + target.token;
  result['x-forwarded-host'] = base.host;
  result['x-forwarded-proto'] = base.protocol.slice(0, -1);
  if (req.headers.origin !== undefined) result.origin = origin;
  // Guest shares use a separate scoped cookie. The owner session is always ECC's cookie.
  if (pathname === '/api/guest' || pathname.startsWith('/api/guest/')) {
    const cookie = guestCookies(req.headers.cookie);
    if (cookie) result.cookie = cookie;
  }
  if (websocket) {
    result.connection = 'Upgrade';
    result.upgrade = 'websocket';
  }
  return result;
}

function responseHeaders(response, pathname, websocket = false) {
  const result = cleanHeaders(response.headers);
  delete result['set-cookie'];
  if (pathname === '/api/guest' || pathname.startsWith('/api/guest/')) {
    const cookies = response.headers['set-cookie'] || [];
    const allowed = cookies.filter(value => guestCookie.test(value.slice(0, value.indexOf('='))));
    if (allowed.length) result['set-cookie'] = allowed;
  }
  result['cache-control'] = response.statusCode === 200 && isT3ClientAsset(pathname)
    ? 'private, max-age=31536000, immutable, no-transform'
    : 'no-store, no-transform';
  result['x-content-type-options'] = 'nosniff';
  if (websocket) {
    result.connection = 'Upgrade';
    result.upgrade = 'websocket';
  }
  return result;
}

function pathBlocked(url) {
  let pathname;
  try { pathname = decodeURIComponent(url.pathname).replace(/\/+$/, '') || '/'; }
  catch { return true; }
  return credentialRoutes.has(pathname) || pathname === '/oauth/mcp' || pathname.startsWith('/oauth/mcp/');
}

function sendUnavailable(req, res) {
  if (!String(req.headers.accept || '').includes('text/html')) return send(res, 503, { error: unavailable });
  return send(res, 503, `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>连接 ECC 会话工作区</title>
<style>body{margin:0;background:#151515;color:#eee;font:16px system-ui,sans-serif;display:grid;place-items:center;min-height:100vh}main{max-width:32rem;padding:2rem}p{color:#bbb;line-height:1.7}nav{display:flex;gap:1.2rem;flex-wrap:wrap}a{color:#b6d3ff}h1{font-size:1.4rem}</style>
<main><h1>会话工作区正在连接</h1><p>请稍后重新连接。你也可以继续访问已有的 ECC 会话。</p>
<nav><a href="/">重新连接</a><a href="/classic-sessions">打开已有 ECC 会话</a><a href="/catalog">打开技能目录</a></nav></main></html>`, 'text/html; charset=utf-8', {
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    'Retry-After': '3',
  });
}

function createT3Gateway({ endpoint, reportError = () => {} }) {
  const active = new Set();
  let closed = false;

  function target() {
    const current = closed ? null : endpoint();
    return current && Number.isInteger(current.port) && current.port > 0 && current.port <= 65535 &&
      typeof current.token === 'string' && current.token.length > 0 && !/[\r\n]/.test(current.token)
      ? current : null;
  }

  function capacity(session, clientAsset = false) {
    const connections = [...active].filter(item => item.clientAsset === clientAsset);
    return connections.length < (clientAsset ? 256 : 128) &&
      connections.filter(item => item.owner === session.token).length < (clientAsset ? 192 : 64);
  }

  function track(session, isAuthorized, stop, clientAsset = false) {
    const item = { owner: session.token, stop, clientAsset };
    active.add(item);
    const timer = setInterval(() => {
      if (!isAuthorized()) stop();
    }, 10_000);
    timer.unref();
    return () => {
      clearInterval(timer);
      active.delete(item);
    };
  }

  function report(error) {
    // Never pass an upstream request or its Authorization header to an error reporter.
    const code = /^[A-Z_0-9]+$/.test(error?.code || '') ? error.code : 'UPSTREAM_ERROR';
    reportError(Object.assign(new Error('原生会话服务连接失败。'), { code }));
  }

  function handle(req, res, url, origin, session, isAuthorized) {
    if (!isAuthorized()) return send(res, 401, { error: '请先登录。' });
    if (!allowedMethods.has(req.method)) return send(res, 405, { error: '请求方法不受支持。' });
    if (!safeMethods.has(req.method) && (req.headers.origin !== origin || req.headers['sec-fetch-site'] === 'cross-site')) {
      return send(res, 403, { error: '请求来源不匹配。' });
    }
    if (pathBlocked(url)) return send(res, 403, { error: '请通过 ECC 登录入口管理远程访问。' });
    const current = target();
    if (!current) return sendUnavailable(req, res);
    const clientAsset = (req.method === 'GET' || req.method === 'HEAD') && isT3ClientAsset(url.pathname);
    if (!capacity(session, clientAsset)) return send(res, 429, { error: '连接过多，请关闭不用的标签页。' });

    return new Promise(resolve => {
      let upstream;
      let incoming;
      let finished = false;
      let timer;
      const untrack = track(session, isAuthorized, stop, clientAsset);

      function finish() {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        untrack();
        req.off('aborted', stop);
        upstream?.destroy();
        incoming?.destroy();
        resolve();
      }
      function stop() {
        res.destroy();
        finish();
      }
      function failed(error) {
        if (finished) return;
        report(error);
        if (res.headersSent) stop();
        else sendUnavailable(req, res);
      }

      res.once('close', finish);
      res.once('finish', finish);
      req.once('aborted', stop);
      try {
        upstream = http.request({
          hostname: '127.0.0.1', port: current.port, method: req.method,
          path: url.pathname + url.search,
          headers: upstreamHeaders(req, origin, current, false, url.pathname),
        });
        timer = setTimeout(() => upstream.destroy(Object.assign(new Error('Header timeout'), { code: 'ETIMEDOUT' })), 30_000);
        timer.unref();
        upstream.once('error', failed);
        upstream.once('response', response => {
          clearTimeout(timer);
          incoming = response;
          response.once('error', stop);
          if (!isAuthorized()) return stop();
          res.writeHead(response.statusCode, responseHeaders(response, url.pathname));
          response.pipe(res);
        });
        req.pipe(upstream);
      } catch (error) { failed(error); }
    });
  }

  function upgrade(req, socket, head, url, origin, session, isAuthorized) {
    const reject = (status, message) => {
      const body = Buffer.from(message);
      socket.end('HTTP/1.1 ' + status + ' ' + http.STATUS_CODES[status] + '\r\n' +
        'Connection: close\r\nCache-Control: no-store\r\nContent-Type: text/plain; charset=utf-8\r\n' +
        'Content-Length: ' + body.length + '\r\n\r\n' + message);
    };
    if (!isAuthorized()) return reject(401, '请先登录。');
    if (req.method !== 'GET' || req.headers.origin !== origin || req.headers['sec-fetch-site'] === 'cross-site') {
      return reject(403, '请求来源不匹配。');
    }
    if (req.headers.upgrade?.toLowerCase() !== 'websocket') return reject(400, '升级请求无效。');
    if (pathBlocked(url)) return reject(403, '请通过 ECC 登录入口管理远程访问。');
    const current = target();
    if (!current) return reject(503, unavailable);
    if (!capacity(session)) return reject(429, '连接过多，请关闭不用的标签页。');

    let upstream;
    let peer;
    let timer;
    let finished = false;
    let upgraded = false;
    const untrack = track(session, isAuthorized, stop);
    function stop() {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      untrack();
      upstream?.destroy();
      peer?.destroy();
      socket.destroy();
    }
    function writeHeaders(response, websocket) {
      const headers = responseHeaders(response, url.pathname, websocket);
      if (!websocket) headers.connection = 'close';
      const lines = ['HTTP/1.1 ' + response.statusCode + ' ' + (http.STATUS_CODES[response.statusCode] || '')];
      for (const [name, value] of Object.entries(headers)) {
        for (const entry of Array.isArray(value) ? value : [value]) lines.push(name + ': ' + entry);
      }
      socket.write(lines.join('\r\n') + '\r\n\r\n');
    }
    socket.once('error', stop);
    socket.once('close', stop);
    try {
      upstream = http.request({
        hostname: '127.0.0.1', port: current.port, method: 'GET', agent: false,
        path: url.pathname + url.search,
        headers: upstreamHeaders(req, origin, current, true, url.pathname),
      });
      timer = setTimeout(() => upstream.destroy(Object.assign(new Error('Header timeout'), { code: 'ETIMEDOUT' })), 30_000);
      timer.unref();
      upstream.once('error', error => {
        if (finished) return;
        report(error);
        if (upgraded) return stop();
        reject(503, unavailable);
      });
      upstream.once('response', response => {
        clearTimeout(timer);
        peer = response;
        response.once('error', stop);
        if (!isAuthorized()) return stop();
        writeHeaders(response, false);
        response.pipe(socket);
      });
      upstream.once('upgrade', (response, upstreamSocket, upstreamHead) => {
        clearTimeout(timer);
        peer = upstreamSocket;
        upstreamSocket.once('error', stop);
        upstreamSocket.once('close', stop);
        if (!isAuthorized()) return stop();
        upgraded = true;
        writeHeaders(response, true);
        socket.setNoDelay(true);
        upstreamSocket.setNoDelay(true);
        if (upstreamHead.length) socket.write(upstreamHead);
        if (head.length) upstreamSocket.write(head);
        upstreamSocket.pipe(socket);
        socket.pipe(upstreamSocket);
      });
      upstream.end();
    } catch (error) {
      report(error);
      reject(503, unavailable);
    }
  }

  function dropSession(token) {
    for (const item of [...active]) if (item.owner === token) item.stop();
  }

  function close() {
    closed = true;
    for (const item of [...active]) item.stop();
  }

  return { handle, upgrade, dropSession, close };
}

module.exports = { createT3Gateway, isT3ClientAsset };
