'use strict';

const path = require('node:path');
const { createControlPaneServer } = require('../control-pane/server');

const translated = {
  'Sync Knowledge': '同步知识', 'Recall Knowledge': '检索知识', 'Backfill Graph': '补齐知识图谱',
  'Open TUI': '打开终端面板', 'Import all configured ECC2 memory connectors into the context graph.': '将已配置连接器的记忆导入知识图谱。',
  'Run ECC2 context recall for the current operator query.': '按当前查询检索知识图谱。',
  'Backfill the ECC2 graph from sessions, decisions, file activity, and messages.': '将会话、决策、文件活动和消息补入知识图谱。',
  'Launch the ECC2 terminal dashboard.': '在浏览器的终端面板中使用 ECC2。',
  'No ECC2 sessions found.': '当前没有 ECC2 会话。', 'No agent work items found.': '当前没有任务。',
  'No recall results for this query.': '没有找到匹配的知识。',
  'Running': '执行中', 'Unread': '未读', 'Session': '会话', 'Harness': '执行工具', 'Updated': '更新时间',
  'running': '执行中', 'pending': '待处理', 'idle': '空闲', 'completed': '已完成',
  'failed': '失败', 'stopped': '已停止', 'ready': '可执行', 'blocked': '等待处理', 'done': '已完成',
  'synced': '已同步', 'not synced': '尚未同步', 'Events': '事件', 'Lanes': '分组', 'No events.': '当前没有事件。',
  'No tasks.': '当前没有任务。', 'offline': '连接已断开',
  'ECC Control Pane': 'ECC 控制面板', 'ECC Control Plane': 'ECC 会话分布',
  'ECC - Agent Airspace': 'ECC 代理空间', 'ECC Agent Airspace': 'ECC 代理空间',
  'Sessions': '会话', 'Work Items': '任务看板', 'Knowledge': '知识',
  'Connectors': '连接器', 'Actions': '操作', 'Recall': '检索', 'Refresh': '刷新',
  'local allowlist': '已配置的操作', 'No action output yet.': '操作结果会显示在这里。',
  'Recall operator memory, session context, runbooks': '搜索记忆、会话和操作说明',
  'Run': '执行', 'copy': '复制命令', 'Task': '任务', 'Agent': '代理',
  'State': '状态', 'Worktree': '工作树', 'Tokens': 'Token', 'Cost': '费用',
  'No sessions found.': '当前没有会话。', 'No work items.': '当前没有任务。',
  'No matching knowledge.': '没有找到匹配的知识。', 'No connectors configured.': '当前没有配置连接器。',
  'Claim': '认领', 'Move': '移动', 'Backlog': '待处理', 'Ready': '可执行',
  'In Progress': '执行中', 'Blocked': '等待处理', 'Done': '已完成',
  'Advisories': '协作提醒', 'Agents': '代理', 'No agents.': '当前没有代理。',
  'No advisories - airspace clear.': '当前没有协作提醒。',
  '2D control plane': '二维会话分布', 'board': '任务看板', '3D airspace': '三维代理空间',
  'connecting...': '正在连接', 'clear': '正常', 'traffic advisory (transmit)': '协作提醒',
  'resolution (steer)': '需要调整', 'No matching work items.': '没有找到匹配的任务。',
};

function iso(value) {
  const date = new Date(typeof value === 'number' ? value * 1000 : value);
  return Number.isNaN(date.valueOf()) ? '' : date.toISOString();
}

function remoteSession(row, projects) {
  const project = projects instanceof Map ? projects.get(row.projectId) : null;
  return {
    id: row.id, task: row.name || row.preview || '远程会话', project: project?.name || row.projectId,
    taskGroup: '远程 Codex', agentType: row.model || 'codex', harness: 'codex',
    detectedHarnesses: ['codex'], workingDir: project?.path || '.', source: 'ecc-remote',
    state: row.archived ? 'completed' : row.active ? 'running' : 'idle',
    pid: null, worktree: null, unreadMessages: 0,
    metrics: { inputTokens: 0, outputTokens: 0, tokensUsed: 0, toolCalls: 0, filesChanged: 0, durationSecs: 0, costUsd: 0 },
    createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt), lastHeartbeatAt: iso(row.updatedAt),
    url: '/sessions#' + encodeURIComponent(row.id),
  };
}

function renderBridge(html, csrf, renderNav, childPath) {
  const colors = {
    '#1f2630': '--ecc-border', '#c9d1d9': '--ecc-text',
    '#ff7b72': '--ecc-danger', '#e3b341': '--ecc-warning',
    '#2ea043': '--ecc-success', '#3fb950': '--ecc-success',
  };
  const dictionary = JSON.stringify(translated).replaceAll('<', '\u003c');
  const token = JSON.stringify(csrf).replaceAll('<', '\u003c');
  const script = `<script>
(() => {
  const original = window.fetch.bind(window);
  window.fetch = (input, options = {}) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url, location.href);
    if (url.origin !== location.origin) return Promise.reject(new Error('请求来源无效。'));
    if (!url.pathname.startsWith('/control/')) url.pathname = '/control' + url.pathname;
    const headers = new Headers(options.headers || (input instanceof Request ? input.headers : undefined));
    headers.set('X-ECC-CSRF', ${token});
    return original(url, { ...options, headers, credentials: 'same-origin' }).then(response => {
      if (response.status === 401) location.assign('/login?next=%2Fcontrol');
      return response;
    });
  };
  const words = ${dictionary};
  const translate = root => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      if (['SCRIPT','STYLE','CODE','PRE'].includes(node.parentElement?.tagName)) continue;
      const text = node.textContent.trim();
      if (Object.hasOwn(words, text)) node.textContent = node.textContent.replace(text, words[text]);
    }
    root.querySelectorAll?.('[placeholder]').forEach(input => {
      if (Object.hasOwn(words, input.placeholder)) input.placeholder = words[input.placeholder];
    });
    root.querySelectorAll?.('a[href]').forEach(link => {
      const value = link.getAttribute('href');
      if (value === '/') link.href = '/control';
      else if (value?.startsWith('/') && ['api', 'assets', 'proximity', 'control-plane'].includes(value.split('/')[1])) link.href = '/control' + value;
    });
  };
  document.addEventListener('DOMContentLoaded', () => {
    translate(document.body);
    new MutationObserver(records => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (node.nodeType === Node.ELEMENT_NODE) translate(node);
          else if (node.nodeType === Node.TEXT_NODE && Object.hasOwn(words, node.textContent.trim()) &&
                   !['SCRIPT','STYLE','CODE','PRE'].includes(node.parentElement?.tagName)) {
            const text = node.textContent.trim();
            node.textContent = node.textContent.replace(text, words[text]);
          }
        }
      }
    }).observe(document.body, { subtree: true, childList: true });
  });
  const chartPalette = new Map();
  window.eccControlColor = (name, fallback) => chartPalette.get(name) || fallback;
  window.addEventListener('ecc-theme-change', () => {
    const theme = getComputedStyle(document.documentElement);
    for (const name of ${JSON.stringify([...new Set(Object.values(colors))])}) {
      chartPalette.set(name, theme.getPropertyValue(name).trim());
    }
    window.dispatchEvent(new Event('resize'));
  });
})();
</script>`;
  const navigation = renderNav ? renderNav('control') : '';
  const views = [['/', '任务看板'], ['/control-plane', '二维会话分布'], ['/proximity', '三维代理空间']];
  const tabs = '<nav class="ecc-control-views" aria-label="控制面板视图">' + views.map(([route, label]) =>
    '<a href="/control' + (route === '/' ? '' : route) + '"' +
    (childPath === route ? ' aria-current="page"' : '') + '>' + label + '</a>'
  ).join('') + '</nav>';
  const themed = html.replace(/((?:ctx\.(?:strokeStyle|fillStyle) = |return ))'(#[a-f0-9]{6})';/g, (match, statement, color) =>
    colors[color] ? statement + 'window.eccControlColor(' + JSON.stringify(colors[color]) + ', ' + JSON.stringify(color) + ');' : match
  );
  return themed.replace('<html lang="en">', '<html lang="zh-CN">')
    .replace('<head>', '<head>' + script)
    .replace('</head>', '<link rel="stylesheet" href="/workbench/control-style.css"></head>')
    .replace('<body>', '<body class="ecc-control' + (childPath === '/' ? '' : ' ecc-control-viz') + '">' + navigation + tabs)
    .replaceAll('src="/assets/', 'src="/control/assets/')
    .replace(/<title>([^<]*)<\/title>/, (_match, title) => '<title>' + (translated[title] || title) + '</title>');
}

function createControlSurface({ stateDir, repoRoot, config = {}, listSessions = () => [], renderNav } = {}) {
  const settings = config.control || {};
  const app = createControlPaneServer({
    repoRoot, cwd: settings.cwd || repoRoot, host: '127.0.0.1', port: 0,
    dbPath: settings.dbPath,
    stateDbPath: settings.stateDbPath,
    configPath: settings.configPath,
    actionCommand: settings.command,
    actionCwd: settings.cwd || (settings.configPath ? path.dirname(settings.configPath) : repoRoot),
    actionEnv: settings.env,
    additionalSessions: () => listSessions().slice(0, 100).map(row => remoteSession(row, config.projects)),
  });

  function matches(pathname) {
    return pathname === '/control' || pathname.startsWith('/control/');
  }

  async function handle(req, res, url, { csrf }) {
    const childPath = url.pathname.slice('/control'.length) || '/';
    const originalUrl = req.url;
    const originalHeaders = req.headers;
    req.url = childPath + url.search;
    req.headers = { ...req.headers, host: '127.0.0.1' };
    delete req.headers.origin;
    const end = res.end.bind(res);
    const writeHead = res.writeHead.bind(res);
    let html = false;
    res.writeHead = (status, headers) => {
      html = String(headers?.['content-type'] || '').includes('text/html');
      return writeHead(status, {
        ...headers,
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'same-origin',
        'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      });
    };
    res.end = (body, ...args) => end(html && typeof body === 'string' ? renderBridge(body, csrf, renderNav, childPath) : body, ...args);
    await new Promise((resolve, reject) => {
      const cleanup = () => {
        req.url = originalUrl;
        req.headers = originalHeaders;
        res.off('finish', cleanup);
        res.off('close', cleanup);
        res.off('error', reject);
        resolve();
      };
      res.once('finish', cleanup);
      res.once('close', cleanup);
      res.once('error', reject);
      app.server.emit('request', req, res);
    });
  }

  return { matches, handle, close: async () => {} };
}

module.exports = { createControlSurface, remoteSession };
