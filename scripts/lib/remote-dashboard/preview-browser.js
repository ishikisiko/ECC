'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { send, jsonBody } = require('./http');
const { fail } = require('./state');
const { launchPreviewBrowser } = require('./preview-launch');

const MAX_TABS = 4;
const IDLE_MS = 10 * 60_000;
const threadPattern = /^[a-zA-Z0-9_-]{1,128}$/;

function browserUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) throw fail(400, '请输入有效的网页地址。');
  let url;
  try { url = new URL(value); } catch { throw fail(400, '请输入完整的 HTTP 或 HTTPS 地址。'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw fail(400, '浏览器仅支持不带账号密码的 HTTP 或 HTTPS 地址。');
  return url.href;
}

function viewport(value) {
  if (!value || value._tag === 'fill') return { width: 1280, height: 800 };
  const { width, height } = value;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 240 || height < 240 ||
      width > 1920 || height > 1200 || width * height > 1920 * 1080) {
    throw fail(400, '浏览器视口需在 240 到 1920 像素之间，面积最多 1920 × 1080。');
  }
  return { width, height };
}

function createPreviewBrowser({ reportError = () => {}, chromium: suppliedChromium, executablePath } = {}) {
  const owners = new Map();
  const epoch = randomUUID();
  let revision = 0;
  let launching;
  let browser;
  let closed = false;

  async function engine() {
    if (closed) throw fail(503, '浏览器服务正在关闭。');
    if (browser?.isConnected()) return browser;
    if (!launching) launching = (async () => {
      const library = process.env.ECC_REMOTE_PLAYWRIGHT || 'playwright-core';
      const chromium = suppliedChromium || require(library).chromium;
      const candidates = [executablePath, process.env.ECC_PREVIEW_CHROMIUM,
        path.join(os.homedir(), '.cache/ms-playwright/chromium-1228/chrome-linux64/chrome'),
        path.join(os.homedir(), '.cache/ms-playwright/chromium_headless_shell-1228/chrome-headless-shell-linux64/chrome-headless-shell'),
        chromium.executablePath()];
      const binary = candidates.find(candidate => candidate && fs.existsSync(candidate));
      if (!binary && !suppliedChromium) throw fail(503, '浏览器运行文件不可用，请检查 Chromium 安装。');
      const opened = suppliedChromium ? await chromium.launch({ executablePath: binary, headless: true })
        : await launchPreviewBrowser(chromium, binary, library);
      browser = opened;
      opened.on('disconnected', () => {
        if (browser !== opened) return;
        browser = null;
        owners.clear();
      });
      return opened;
    })().finally(() => { launching = null; });
    return launching;
  }

  function ownerFor(session) {
    if (typeof session?.token !== 'string') throw fail(401, '请先登录。');
    return owners.get(session.token);
  }

  async function newContext(owner) {
    const current = await engine();
    const context = await current.newContext({ viewport: { width: 1280, height: 800 }, acceptDownloads: false });
    await context.route('**/*', route => {
      const protocol = new URL(route.request().url()).protocol;
      return ['http:', 'https:', 'data:', 'blob:', 'about:'].includes(protocol) ? route.continue() : route.abort();
    });
    context.on('page', page => {
      if (![...owner.tabs.values()].some(tab => tab.page === page)) {
        // newPage resolves after this event. Popups carry an opener and cannot expand the tab cap.
        void page.opener().then(opener => { if (opener) return page.close(); }).catch(reportError);
      }
    });
    return context;
  }

  async function closeContexts(owner) {
    await Promise.all([...owner.profiles.values()].map(context => context.then(value => value.close()).catch(reportError)));
  }

  async function contextFor(session) {
    ownerFor(session);
    if (!owners.has(session.token)) {
      if (owners.size >= 4) throw fail(429, '同时使用浏览器的登录数已达上限，请先关闭其他浏览器标签。');
      const owner = { profiles: new Map(), tabs: new Map(), touched: Date.now() };
      owners.set(session.token, owner);
    }
    return owners.get(session.token);
  }

  function selected(session, input) {
    const owner = ownerFor(session);
    const tab = owner?.tabs.get(input.tabId);
    if (!tab || tab.threadId !== input.threadId) throw fail(404, '找不到这个浏览器标签，请重新打开。');
    owner.touched = Date.now();
    return tab;
  }

  async function snapshot(tab) {
    if (!tab.page) return { threadId: tab.threadId, tabId: tab.id, navStatus: { _tag: 'Idle' },
      canGoBack: false, canGoForward: false, runtime: 'server', headless: true, updatedAt: new Date().toISOString() };
    const url = tab.page.url();
    const title = (await tab.page.title().catch(() => '')).slice(0, 512);
    const navStatus = tab.failure ? { _tag: 'LoadFailed', url: tab.url, title, code: -1, description: tab.failure }
      : url === 'about:blank' ? { _tag: 'Idle' } : { _tag: 'Success', url, title };
    let history = { canGoBack: false, canGoForward: false };
    try {
      const cdp = await tab.page.context().newCDPSession(tab.page);
      const entries = await cdp.send('Page.getNavigationHistory');
      history = { canGoBack: entries.currentIndex > 0, canGoForward: entries.currentIndex < entries.entries.length - 1 };
      await cdp.detach();
    } catch {}
    return { threadId: tab.threadId, tabId: tab.id, navStatus, ...history,
      viewport: tab.viewport, colorScheme: tab.colorScheme, zoomFactor: tab.zoomFactor,
      profileId: tab.profileId, runtime: 'server', headless: true, updatedAt: new Date().toISOString() };
  }

  async function navigate(tab, value) {
    const url = browserUrl(value);
    tab.url = url;
    tab.failure = null;
    try { await tab.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20_000 }); }
    catch (error) { if (error.name !== 'TimeoutError') tab.failure = '页面加载失败。' + error.message.slice(0, 240); }
    revision += 1;
  }

  async function closeTabs(owner, input) {
    for (const [id, tab] of owner.tabs) {
      if (tab.threadId !== input.threadId || input.tabId && input.tabId !== id) continue;
      owner.tabs.delete(id);
      await tab.page?.close().catch(reportError);
      revision += 1;
    }
  }

  async function action(tab, input) {
    const operation = input.action;
    if (operation === 'navigate') await navigate(tab, input.url);
    else if (operation === 'history') {
      if (![-1, 1].includes(input.delta)) throw fail(400, '历史方向无效。');
      await (input.delta === -1 ? tab.page.goBack() : tab.page.goForward()).catch(error => { if (error.name !== 'TimeoutError') throw error; });
    } else if (operation === 'reload') await tab.page.reload({ waitUntil: 'domcontentloaded', timeout: 20_000 }).catch(error => { if (error.name !== 'TimeoutError') throw error; });
    else if (operation === 'stop') await tab.page.evaluate(() => window.stop());
    else if (operation === 'click') {
      const bounds = tab.page.viewportSize();
      if (!Number.isFinite(input.x) || !Number.isFinite(input.y) || input.x < 0 || input.y < 0 || input.x > bounds.width || input.y > bounds.height) throw fail(400, '鼠标位置无效。');
      await tab.page.mouse.click(input.x, input.y, { button: input.button === 'right' ? 'right' : 'left', clickCount: input.clickCount === 2 ? 2 : 1 });
    } else if (operation === 'scroll') {
      if (![input.deltaX, input.deltaY].every(value => Number.isFinite(value) && Math.abs(value) <= 5000)) throw fail(400, '滚动距离无效。');
      await tab.page.mouse.wheel(input.deltaX, input.deltaY);
    } else if (operation === 'text') {
      if (typeof input.text !== 'string' || input.text.length > 8192) throw fail(400, '输入文字过长。');
      await tab.page.keyboard.insertText(input.text);
    } else if (operation === 'key') {
      const allowed = new Set(['Enter', 'Tab', 'Backspace', 'Delete', 'Escape', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown', 'Control+A', 'Meta+A']);
      if (!allowed.has(input.key)) throw fail(400, '键盘输入无效。');
      await tab.page.keyboard.press(input.key);
    } else throw fail(400, '浏览器操作无效。');
    revision += 1;
    return snapshot(tab);
  }

  const sweep = setInterval(() => {
    for (const [key, owner] of owners) if (Date.now() - owner.touched > IDLE_MS) {
      owners.delete(key);
      void closeContexts(owner).catch(reportError);
    }
    if (!owners.size && browser) { const unused = browser; browser = null; void unused.close().catch(reportError); }
  }, 60_000);
  sweep.unref();

  async function handle(req, res, url, session) {
    const operation = url.pathname.slice('/api/remote/browser/'.length);
    const input = req.method === 'POST' ? await jsonBody(req) : Object.fromEntries(url.searchParams);
    if (typeof input.threadId !== 'string' || !threadPattern.test(input.threadId)) throw fail(400, '会话编号无效。');
    const owner = ownerFor(session);
    if (operation === 'list' && req.method === 'GET') {
      if (owner) owner.touched = Date.now();
      return send(res, 200, { sessions: owner ? await Promise.all([...owner.tabs.values()].filter(tab => tab.threadId === input.threadId).map(snapshot)) : [], serverEpoch: epoch, revision });
    }
    if (operation === 'open' && req.method === 'POST') {
      if (input.url) browserUrl(input.url);
      const size = viewport(input.viewport);
      const current = await contextFor(session);
      const total = [...owners.values()].reduce((count, item) => count + item.tabs.size, 0);
      if (total >= MAX_TABS) throw fail(429, '最多同时打开 4 个浏览器标签，请先关闭不用的标签。');
      const profileId = input.profileId || 'default';
      if (typeof profileId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(profileId)) throw fail(400, '浏览器资料编号无效。');
      if (!current.profiles.has(profileId)) {
        if (current.profiles.size >= 4) throw fail(429, '最多同时使用 4 份浏览器资料。');
        current.profiles.set(profileId, newContext(current).catch(error => { current.profiles.delete(profileId); throw error; }));
      }
      const tab = { id: randomUUID(), threadId: input.threadId, page: null, viewport: input.viewport || { _tag: 'fill' },
        profileId, colorScheme: input.colorScheme || 'system', zoomFactor: 1, url: '', failure: null, pending: Promise.resolve() };
      current.tabs.set(tab.id, tab);
      try {
        tab.page = await (await current.profiles.get(profileId)).newPage();
        if (owners.get(session.token) !== current || !current.tabs.has(tab.id)) throw fail(410, '浏览器标签已经关闭。');
        await tab.page.setViewportSize(size);
        if (input.url) await navigate(tab, input.url);
        current.touched = Date.now();
        revision += 1;
        return send(res, 200, await snapshot(tab));
      } catch (error) {
        current.tabs.delete(tab.id);
        await tab.page?.close().catch(reportError);
        if (!current.tabs.size && owners.get(session.token) === current) {
          owners.delete(session.token);
          await closeContexts(current);
          if (!owners.size && browser) { const unused = browser; browser = null; await unused.close().catch(reportError); }
        }
        throw error;
      }
    }
    if (operation === 'close' && req.method === 'POST') {
      if (owner) {
        await closeTabs(owner, input);
        if (!owner.tabs.size) {
          owners.delete(session.token);
          await closeContexts(owner);
          if (!owners.size && browser) { const unused = browser; browser = null; await unused.close(); }
        }
      }
      return send(res, 200, { ok: true });
    }
    const tab = selected(session, input);
    if (!tab.page) throw fail(503, '浏览器标签正在启动，请稍后重试。');
    if (operation === 'frame' && req.method === 'GET') {
      await tab.pending.catch(() => {});
      if (!tab.frame || Date.now() - tab.frameTime > 350) {
        tab.painting ??= tab.page.screenshot({ type: 'jpeg', quality: 68, timeout: 8000 }).then(async bytes => {
          tab.frame = { bytes, state: await snapshot(tab) };
          tab.frameTime = Date.now();
          return tab.frame;
        }).finally(() => { tab.painting = null; });
      }
      const { bytes, state } = await (tab.painting ?? tab.frame);
      return send(res, 200, bytes, 'image/jpeg', { 'X-ECC-Preview': encodeURIComponent(JSON.stringify(state)) });
    }
    if (req.method !== 'POST') throw fail(405, '浏览器操作需要 POST 请求。');
    const execute = async () => {
      if (operation === 'action') return action(tab, input);
      if (operation === 'resize') {
        if (input.followPanel) {
          if (tab.viewport._tag !== 'fill') return snapshot(tab);
          await tab.page.setViewportSize(viewport(input.size));
        } else {
          await tab.page.setViewportSize(viewport(input.viewport));
          tab.viewport = input.viewport || { _tag: 'fill' };
        }
        tab.frameTime = 0;
      }
      else if (operation === 'adjust') {
        if (input.colorScheme) {
          if (!['system', 'light', 'dark'].includes(input.colorScheme)) throw fail(400, '浏览器配色无效。');
          tab.colorScheme = input.colorScheme;
          await tab.page.emulateMedia({ colorScheme: input.colorScheme === 'system' ? null : input.colorScheme });
        }
        if (input.zoomFactor !== undefined) {
          if (!Number.isFinite(input.zoomFactor) || input.zoomFactor < 0.25 || input.zoomFactor > 5) throw fail(400, '缩放比例无效。');
          tab.zoomFactor = input.zoomFactor;
          await tab.page.evaluate(zoom => { document.documentElement.style.zoom = String(zoom); }, input.zoomFactor);
        }
        if (input.clear === 'cookies') await tab.page.context().clearCookies();
        if (input.hardReload || input.clear === 'cache') await tab.page.reload({ waitUntil: 'domcontentloaded', timeout: 20_000 });
      } else throw fail(404, '找不到浏览器操作。');
      revision += 1;
      return snapshot(tab);
    };
    const result = tab.pending.catch(() => {}).then(execute);
    tab.pending = result;
    return send(res, 200, await result);
  }

  return {
    handle,
    async closeSession(session) {
      const owner = ownerFor(session);
      owners.delete(session.token);
      if (owner) await closeContexts(owner);
      if (!owners.size && browser) { const unused = browser; browser = null; await unused.close(); }
    },
    async close() {
      closed = true;
      clearInterval(sweep);
      await launching?.catch(() => {});
      owners.clear();
      await browser?.close();
      browser = null;
    },
  };
}

module.exports = { createPreviewBrowser, browserUrl, viewport };
