'use strict';

const navigation = [
  ['sessions', '/sessions', '会话'],
  ['catalog', '/catalog', '技能目录'],
  ['control', '/control', '控制面板'],
  ['review', '/review', '评审'],
  ['memory', '/memory', '记忆库'],
  ['terminal', '/terminal', '终端'],
];

const pages = new Set(navigation.map(([, href]) => href));
const deepLink = /^\/(?:control\/(?:control-plane|proximity)|review\/canvas\/[a-f0-9]{12})$/;

function workbenchDestination(requested, fallback = '/sessions') {
  if (requested === '/') return '/catalog';
  if (typeof requested !== 'string') return fallback;
  const normalized = requested.length > 1 && requested.endsWith('/') ? requested.slice(0, -1) : requested;
  return pages.has(normalized) || deepLink.test(normalized) ? normalized : fallback;
}

function workbenchLoginPath(destination) {
  return destination === '/sessions' ? '/login' : '/login?next=' + encodeURIComponent(destination);
}

function renderWorkbenchNav(active) {
  const links = navigation.map(([id, href, name]) =>
    '<a href="' + href + '"' + (id === active ? ' aria-current="page"' : '') + '>' + name + '</a>'
  ).join('');
  return '<link rel="stylesheet" href="/workbench/navigation.css">' +
    '<header class="ecc-workbench-nav"><a class="ecc-workbench-brand" href="/sessions" aria-label="ECC 工作台">' +
    '<img src="/workbench/ecc-icon.svg" alt="" width="23" height="23"><span>ECC</span></a>' +
    '<nav aria-label="ECC 工作台">' + links + '</nav></header>';
}

module.exports = { renderWorkbenchNav, workbenchDestination, workbenchLoginPath };
