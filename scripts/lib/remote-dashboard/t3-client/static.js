'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { headers, send } = require('../http');
const { fail } = require('../state');

const nativePage = /^\/sessions(?:\/(?:draft\/[\w-]+|ecc-local\/[\w-]+|settings(?:\/[a-z-]+)?|workflows))?\/?$/;
const clientAssets = /^\/assets\/(?:[\w.-]+\/)*[\w.-]+$/;
const publicFiles = new Set(['/ecc-icon.svg', '/manifest.webmanifest', '/t3-code-license.txt', '/third-party-licenses.json']);
const assetTypes = new Map(Object.entries({
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.woff2': 'font/woff2', '.otf': 'font/otf', '.ttf': 'font/ttf', '.wasm': 'application/wasm',
  '.mp3': 'audio/mpeg', '.glb': 'model/gltf-binary', '.webmanifest': 'application/manifest+json',
  '.json': 'application/json; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
}));

const descriptor = {
  environmentId: 'ecc-local', label: 'ECC', platform: { os: 'linux', arch: 'x64' },
  serverVersion: '0.1.12', orchestrationProtocolVersion: 2,
  capabilities: { serverBrowser: true, fileAttachments: { maxUploadBytes: 5 * 1024 * 1024 }, threadPinning: true },
};
const authDescriptor = {
  policy: 'remote-reachable', bootstrapMethods: ['one-time-token'],
  sessionMethods: ['browser-session-cookie'], sessionCookieName: 'ecc_remote',
};

function serveNativeClient(directory) {
  const root = fs.realpathSync(directory);
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const inlineScripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)].map(match => match[1]).filter(Boolean);
  const hashes = inlineScripts.map(script => "'sha256-" + createHash('sha256').update(script).digest('base64') + "'");
  const csp = [
    "default-src 'self'", `script-src 'self' 'wasm-unsafe-eval' ${hashes.join(' ')}`,
    "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob: https://assets.ishiki333hhh.win",
    "connect-src 'self'", "worker-src 'self' blob:", "object-src 'none'", "base-uri 'none'",
    "frame-ancestors 'none'", "form-action 'self'",
  ].join('; ');

  function isAsset(pathname) {
    return clientAssets.test(pathname) || publicFiles.has(pathname);
  }

  async function asset(res, pathname) {
    const parts = pathname.split('/').slice(1);
    if (parts.some(part => part === '.' || part === '..')) throw fail(404, '找不到会话资源。');
    const filename = await fs.promises.realpath(path.resolve(root, ...parts)).catch(() => null);
    if (!filename?.startsWith(root + path.sep)) throw fail(404, '找不到会话资源。');
    const stat = await fs.promises.stat(filename);
    if (!stat.isFile()) throw fail(404, '找不到会话资源。');
    const type = assetTypes.get(path.extname(filename)) || 'application/octet-stream';
    const cache = clientAssets.test(pathname) ? 'private, max-age=31536000, immutable, no-transform' : 'no-store, no-transform';
    res.writeHead(200, { ...headers(type), 'Content-Length': stat.size, 'Cache-Control': cache });
    await pipeline(fs.createReadStream(filename), res);
  }

  function page(res) {
    return send(res, 200, html, 'text/html; charset=utf-8', { 'Content-Security-Policy': csp });
  }

  function discovery(res, pathname, session) {
    if (pathname === '/.well-known/t3/environment') return send(res, 200, descriptor);
    return send(res, 200, {
      authenticated: true, auth: authDescriptor,
      scopes: ['orchestration:read', 'orchestration:operate', 'filesystem:read', 'preview:operate', 'diagnostics:read', 'terminal:operate'],
      sessionMethod: 'browser-session-cookie', expiresAt: new Date(session.expires).toISOString(),
    });
  }

  return { isAsset, asset, page, discovery };
}

module.exports = { nativePage, serveNativeClient };
