#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');

async function main() {
  if (!process.getBuiltinModule?.('node:sqlite')) throw new Error('远程 Dashboard 需要 Node.js 22.13 或更新版本。');
  const { createRemoteDashboard } = require('./lib/remote-dashboard/server');
  const filename = process.argv[2];
  if (!filename || !path.isAbsolute(filename)) throw new Error('用法：node scripts/remote-dashboard.js /绝对路径/config.json');
  const config = JSON.parse(fs.readFileSync(filename, 'utf8'));
  const dashboard = createRemoteDashboard({ config });
  dashboard.server.once('error', error => {
    console.error('[ECC remote]', error.message);
    void dashboard.close().then(() => { process.exitCode = 1; });
  });
  dashboard.server.listen(dashboard.config.port, '127.0.0.1', () => {
    console.log('ECC 会话服务监听 http://127.0.0.1:' + dashboard.server.address().port + '/sessions');
    dashboard.start().catch(error => console.error('[ECC remote] Codex 连接暂时不可用。', error.message));
  });
  const stop = () => { dashboard.close().catch(error => { console.error(error); process.exitCode = 1; }); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

main().catch(error => { console.error('[ECC remote]', error.message); process.exitCode = 1; });
