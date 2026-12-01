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
const deepLink = /^\/(?:control\/(?:control-plane|proximity)|review\/canvas\/[a-f0-9]{12})$/;
const nativePages = /^\/(?:new|settings(?:\/[a-z-]+)?|usage|workflows|pull-requests|welcome|connect|connect-agent|approve-agent|guest|(?:draft|projects)\/[\w.-]+|(?:[\w.-]+|threads\/[\w.-]+)\/[\w.-]+|linked\/[\w.-]+\/[\w.-]+\/[\w.-]+)$/;

function workbenchDestination(requested, fallback = '/sessions', native = false) {
  if (typeof requested !== 'string' || requested.length > 2048 ||
      !requested.startsWith('/') || requested.startsWith('//') || /[\\\t\r\n]/u.test(requested)) return fallback;
  const url = new URL(requested, 'https://ecc.invalid');
  const pathname = url.pathname.replace(/\/$/, '') || '/';
  if (pathname === '/') return native ? '/' : '/catalog';
  if (pages.has(pathname) || deepLink.test(pathname)) return pathname;
  return native && nativePages.test(pathname) ? pathname + url.search : fallback;
}

function workbenchLoginPath(destination) {
  return destination === '/sessions' ? '/login' : '/login?next=' + encodeURIComponent(destination);
}

function renderWorkbenchNav(active, native = false) {
  const entries = native ? [...navigation, ['classic', '/classic-sessions', '历史会话']] : navigation;
  const links = entries.map(([id, href, name]) =>
    '<a href="' + href + '"' + (id === active ? ' aria-current="page"' : '') + '>' + name + '</a>'
  ).join('');
  return '<link rel="stylesheet" href="/workbench/navigation.css">' +
    '<header class="ecc-workbench-nav"><a class="ecc-workbench-brand" href="/sessions" aria-label="ECC 工作台">' +
    '<img src="/workbench/ecc-icon.svg" alt="" width="23" height="23"><span>ECC</span></a>' +
    '<nav aria-label="ECC 工作台">' + links + '</nav></header>';
}

module.exports = { renderWorkbenchNav, workbenchDestination, workbenchLoginPath };
