'use strict';

const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const hostWorker = `
const { chromium } = require('/run/ecc-browser-playwright');
const { randomBytes } = require('node:crypto');
let server;
let closing = false;
async function close() {
  closing = true;
  if (server) await server.close();
}
process.stdin.resume();
process.stdin.once('end', () => { void close(); });
process.once('SIGTERM', () => { void close(); });
(async () => {
  server = await chromium.launchServer({
    executablePath: process.argv[1], headless: true, host: '127.0.0.1',
    wsPath: '/' + randomBytes(24).toString('hex'), args: ['--disable-dev-shm-usage', '--renderer-process-limit=4'],
  });
  server.once('close', () => process.exit(0));
  if (closing) return close();
  process.stdout.write(server.wsEndpoint() + '\\n');
})().catch(() => process.exit(1));
`;

async function launchPreviewBrowser(chromium, binary, library) {
  const args = ['--disable-dev-shm-usage', '--renderer-process-limit=4'];
  if (process.env.ECC_PREVIEW_SYSTEMD !== '1') {
    return chromium.launch({ executablePath: binary, headless: true, chromiumSandbox: true, args });
  }

  const browserDirectory = path.dirname(fs.realpathSync(binary));
  const libraryDirectory = path.dirname(require.resolve(library + '/package.json'));
  const token = randomBytes(24).toString('hex');
  const worker = spawn('/usr/bin/sudo', [
    '-n', '/usr/bin/systemd-run', '--quiet', '--pipe', '--wait', '--collect',
    '--unit=ecc-preview-browser-' + token.slice(0, 12), '--working-directory=/tmp',
    '-p', 'DynamicUser=yes', '-p', 'ProtectHome=yes', '-p', 'ProtectSystem=strict',
    '-p', 'PrivateTmp=yes', '-p', 'NoNewPrivileges=yes', '-p', 'ProtectControlGroups=yes',
    '-p', 'ProtectKernelTunables=yes', '-p', 'ProtectKernelModules=yes',
    '-p', 'MemoryMax=768M', '-p', 'MemorySwapMax=96M', '-p', 'TasksMax=192',
    '-p', 'RuntimeMaxSec=7200', '-p', 'TimeoutStopSec=7',
    '-p', 'BindReadOnlyPaths=' + fs.realpathSync(process.execPath) + ':/run/ecc-browser-node',
    '-p', 'BindReadOnlyPaths=' + browserDirectory + ':/run/ecc-browser-chromium',
    '-p', 'BindReadOnlyPaths=' + libraryDirectory + ':/run/ecc-browser-playwright',
    '/usr/bin/env', '/run/ecc-browser-node', '-e', hostWorker,
    '/run/ecc-browser-chromium/' + path.basename(binary),
  ], { stdio: ['pipe', 'pipe', 'ignore'] });
  worker.stdin.on('error', () => {});

  try {
    const endpoint = await new Promise((resolve, reject) => {
      let buffer = '';
      const timer = setTimeout(() => reject(new Error('隔离浏览器启动超时。')), 15_000);
      timer.unref();
      function finish(error, url) {
        clearTimeout(timer);
        if (error) reject(error); else resolve(url);
      }
      worker.once('error', finish);
      worker.once('exit', code => finish(new Error('隔离浏览器进程退出（' + code + '）。')));
      worker.stdout.setEncoding('utf8').on('data', chunk => {
        buffer = (buffer + chunk).slice(-512);
        const address = buffer.trim();
        if (/^ws:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{48}$/.test(address)) finish(null, address);
      });
    });
    const browser = await chromium.connect(endpoint, { timeout: 8000 });
    const close = browser.close.bind(browser);
    browser.close = async () => {
      try { await close(); } finally { worker.stdin.end(); }
    };
    browser.once('disconnected', () => worker.stdin.end());
    return browser;
  } catch (error) {
    worker.stdin.end();
    throw error;
  }
}

module.exports = { launchPreviewBrowser };
