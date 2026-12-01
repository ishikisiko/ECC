'use strict';

const navigation = [
  ['sessions', '/sessions', '会话'],
  ['catalog', '/catalog', '技能目录'],
  ['control', '/control', '控制面板'],
  ['review', '/review', '评审'],
  ['memory', '/memory', '记忆库'],
  ['terminal', '/terminal', '终端'],
];

const pages = new Set(['/classic-sessions', ...navigation.map(([, href]) => href)]);
const deepLink = /^\/(?:control\/(?:control-plane|proximity)|review\/canvas\/[a-f0-9]{12}|sessions\/(?:draft\/[\w-]+|ecc-local\/[\w-]+|settings(?:\/[a-z-]+)?|workflows))$/;

function workbenchDestination(requested, fallback = '/sessions') {
  if (typeof requested !== 'string' || requested.length > 2048 ||
      !requested.startsWith('/') || requested.startsWith('//') || /[\\\t\r\n]/u.test(requested)) return fallback;
  const url = new URL(requested, 'https://ecc.invalid');
  const pathname = url.pathname.replace(/\/$/, '') || '/';
  return pathname === '/' || pages.has(pathname) || deepLink.test(pathname) ? pathname : fallback;
}

function workbenchLoginPath(destination) {
  return destination === '/sessions' ? '/login' : '/login?next=' + encodeURIComponent(destination);
}

function renderWorkbenchNav(active) {
  const links = navigation.map(([id, href, name]) =>
    '<a href="' + href + '"' + (id === active ? ' aria-current="page"' : '') + '>' + name + '</a>'
  ).join('');
  return '<link rel="stylesheet" href="/workbench/navigation.css">' +
    '<script src="/workbench/appearance.js"></script>' +
    '<header class="ecc-workbench-nav" data-ecc-page="' + active + '"><a class="ecc-workbench-brand" href="/sessions" aria-label="ECC 工作台">' +
    '<img src="/workbench/ecc-icon.svg" alt="" width="23" height="23"><span>ECC</span></a>' +
    '<nav aria-label="ECC 工作台">' + links + '</nav>' +
    '<button type="button" class="ecc-theme-toggle" data-ecc-theme-toggle aria-label="切换为浅色主题" aria-pressed="false">浅色</button></header>';
}

module.exports = { renderWorkbenchNav, workbenchDestination, workbenchLoginPath };
