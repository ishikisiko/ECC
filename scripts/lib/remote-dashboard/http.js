'use strict';

const { createHash, createHmac, randomBytes, timingSafeEqual } = require('node:crypto');
const { fail } = require('./state');
const { workbenchLoginPath } = require('./workbench');

const token = () => randomBytes(32).toString('base64url');
const hash = input => createHash('sha256').update(input).digest();
const cookieName = 'ecc_remote';
const maxAge = 30 * 24 * 60 * 60;
const tokenFormat = /^[A-Za-z0-9_-]{43}$/;

function headers(type) {
  return {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Cross-Origin-Resource-Policy': 'same-origin',
  };
}

function send(res, status, body, type = 'application/json; charset=utf-8', extra) {
  const payload = type.startsWith('application/json') ? JSON.stringify(body) : body;
  res.writeHead(status, { ...headers(type), ...extra });
  res.end(payload);
}

function requestBase(req, config, port) {
  const host = req.headers.host;
  if (typeof host !== 'string') throw fail(421, '请求站点无效。');
  const publicBase = config.publicOrigin && new URL(config.publicOrigin);
  if (publicBase && host.toLowerCase() === publicBase.host) return publicBase.origin;
  if (['127.0.0.1', 'localhost', '[::1]'].some(name => host.toLowerCase() === name + ':' + port)) {
    return 'http://' + host.toLowerCase();
  }
  throw fail(421, '请求站点无效。');
}

function enforceOrigin(req, origin, requireOrigin = req.method === 'POST') {
  const supplied = req.headers.origin;
  if ((supplied !== undefined && supplied !== origin) ||
      (requireOrigin && (supplied !== origin || req.headers['sec-fetch-site'] === 'cross-site'))) throw fail(403, '请求来源不匹配。');
}

async function bodyText(req, max, contentType) {
  if ((req.headers['content-type'] || '').split(';')[0].trim() !== contentType) {
    throw fail(415, '请求格式不受支持。');
  }
  if (Number(req.headers['content-length']) > max) throw fail(413, '请求超出大小限制。');
  const chunks = [];
  let size = 0;
  // Preserve the socket long enough to return HTTP 413 when an upload crosses the limit.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > max) {
      req.resume();
      throw fail(413, '请求超出大小限制。');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function jsonBody(req, max = 64 * 1024) {
  const text = await bodyText(req, max, 'application/json');
  try {
    const value = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('object expected');
    return value;
  } catch {
    throw fail(400, '请求内容必须是 JSON 对象。');
  }
}

function createAuth(key, state) {
  const secretHash = hash(key);
  const sessionId = value => createHmac('sha256', secretHash).update(value).digest('hex');
  const issuer = sessionId('ECC remote browser session issuer');
  state.pruneBrowserSessions(issuer, Date.now());
  let failed = [];

  function read(req, origin) {
    const value = (req.headers.cookie || '').split(';').map(x => x.trim())
      .find(x => x.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
    if (typeof value !== 'string' || !tokenFormat.test(value)) return null;
    const session = state.browserSession(sessionId(value), origin, Date.now());
    return session ? { ...session, origin, token: value } : null;
  }

  function cookie(value, secure, expiry = maxAge) {
    return cookieName + '=' + value + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + expiry +
      (secure ? '; Secure' : '');
  }

  async function login(req, res, origin, next) {
    const now = Date.now();
    failed = failed.filter(time => time > now - 60_000);
    const input = new URLSearchParams(await bodyText(req, 4096, 'application/x-www-form-urlencoded'));
    const value = input.get('key') || '';
    if (!timingSafeEqual(hash(value), secretHash)) {
      if (failed.length >= 10) throw fail(429, '登录尝试过多，请稍后再试。');
      failed.push(now);
      return renderLogin(res, 401, next);
    }
    const valueForBrowser = token();
    const previous = read(req, origin);
    state.saveBrowserSession({
      id: sessionId(valueForBrowser), issuer, csrf: token(), origin, expires: now + maxAge * 1000,
    }, previous ? sessionId(previous.token) : null, now);
    failed = [];
    send(res, 303, '', 'text/plain; charset=utf-8', {
      Location: next,
      'Set-Cookie': cookie(valueForBrowser, origin.startsWith('https:')),
    });
  }

  function logout(res, session, origin) {
    state.deleteBrowserSession(sessionId(session.token));
    return send(res, 200, { ok: true }, undefined, {
      'Set-Cookie': cookie('', origin.startsWith('https:'), 0),
    });
  }

  const check = (req, origin, session) => Boolean(session && read(req, origin)?.token === session.token);

  return { read, login, logout, check };
}

function renderLogin(res, status, next) {
  const action = workbenchLoginPath(next);
  const alert = status === 401 ? '<p role="alert">登录密钥不正确。</p>' : '';
  send(res, status, `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>登录 ECC</title>
<style>body{background:#121722;color:#edf0f7;font:16px system-ui,sans-serif;display:grid;place-items:center;min-height:95vh;margin:0}main{width:min(86%,380px)}form{display:grid;gap:14px}input,button{padding:12px;border-radius:8px;font:inherit;border:1px solid #45516c}input{background:#1b2434;color:inherit}button{background:#add6ff;color:#122135;cursor:pointer}p{color:#ffb7a5}</style>
<main><h1>登录 ECC</h1>${alert}<form action="${action}" method="post">
<label for="key">访问密钥</label><input id="key" name="key" type="password" autocomplete="current-password" required>
<button>登录</button></form></main></html>`, 'text/html; charset=utf-8', {
    // A same-origin HTML form needs its Origin preserved for POST validation.
    'Referrer-Policy': 'same-origin',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  });
}

module.exports = { headers, send, requestBase, enforceOrigin, bodyText, jsonBody, createAuth, renderLogin };
