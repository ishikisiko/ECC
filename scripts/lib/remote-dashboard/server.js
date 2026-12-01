'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { createDashboardServer, renderHTML } = require('../../dashboard-web');
const { CodexConnection } = require('./codex');
const { RemoteSessions } = require('./sessions');
const { RemoteState, readConfig, fail, identifier } = require('./state');
const { createFiles, listFiles, fileText } = require('./files');
const { renderWorkbenchNav, workbenchDestination, workbenchLoginPath } = require('./workbench');
const { createControlSurface } = require('./control-surface');
const { createCanvasSurface } = require('./canvas-surface');
const { createMemorySurface } = require('./memory-surface');
const { createTerminalSurface } = require('./terminal-surface');
const { createPreviewBrowser } = require('./preview-browser');
const { createWorkflowSurface } = require('./workflow-surface');
const { nativePage, serveNativeClient } = require('./t3-client/static');
const { headers, send, requestBase, enforceOrigin, jsonBody, createAuth, renderLogin } = require('./http');

const webRoot = path.join(__dirname, 'web');
const repoRoot = path.resolve(__dirname, '../../..');
const pageFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/sessions', ['index.html', 'text/html; charset=utf-8']],
  ['/classic-sessions', ['index.html', 'text/html; charset=utf-8']],
  ['/remote/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/remote/render.js', ['render.js', 'text/javascript; charset=utf-8']],
  ['/remote/approvals.js', ['approvals.js', 'text/javascript; charset=utf-8']],
  ['/remote/session-drafts.js', ['session-drafts.js', 'text/javascript; charset=utf-8']],
  ['/remote/model-picker.js', ['model-picker.js', 'text/javascript; charset=utf-8']],
  ['/remote/draft-controls.js', ['draft-controls.js', 'text/javascript; charset=utf-8']],
  ['/remote/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/remote/responsive.css', ['responsive.css', 'text/css; charset=utf-8']],
  ['/remote/session-composer.css', ['session-composer.css', 'text/css; charset=utf-8']],
  ['/remote/model-picker.css', ['model-picker.css', 'text/css; charset=utf-8']],
  ['/remote/draft-controls.css', ['draft-controls.css', 'text/css; charset=utf-8']],
  ['/workbench/navigation.css', ['navigation.css', 'text/css; charset=utf-8']],
  ['/workbench/appearance.js', ['appearance.js', 'text/javascript; charset=utf-8']],
  ['/workbench/catalog-style.css', ['catalog-style.css', 'text/css; charset=utf-8']],
  ['/workbench/control-style.css', ['control-style.css', 'text/css; charset=utf-8']],
  ['/workbench/review-style.css', ['review-style.css', 'text/css; charset=utf-8']],
]);
const webCsp = "default-src 'self'; img-src 'self' blob: data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";
const dashboardCsp = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";
const monotonic = () => Date.now();
const catalogRoutes = new Set(['/catalog', '/api/data', '/api/activity']);

function createRemoteDashboard({ config: rawConfig, engine: suppliedEngine, reportError = report } = {}) {
  const config = readConfig(rawConfig);
  const state = new RemoteState(config.stateDir);
  const auth = createAuth(config.key, state);
  const files = createFiles(config.stateDir);
  const renderNav = renderWorkbenchNav;
  const environment = { stateDir: config.stateDir, projects: config.projects, config, repoRoot, renderNav };
  const canvas = createCanvasSurface(environment);
  const engine = suppliedEngine || new CodexConnection({
    command: config.codexCommand,
    env: { ...process.env, ...canvas.agentEnvironment, CODEX_HOME: config.codexHome },
    cwd: config.stateDir,
  });
  const sessions = new RemoteSessions({ config, auth, state, engine, files, reportError });
  const nativeClient = config.sessionClientDir && serveNativeClient(config.sessionClientDir);
  const preview = nativeClient && createPreviewBrowser({ reportError });
  const workflows = nativeClient && createWorkflowSurface({ sessions, config, reportError });
  const surfaces = [
    createControlSurface({ ...environment, listSessions: () => state.threads().map(thread => ({
      ...thread, active: Boolean(sessions.runtime.get(thread.id)?.active),
      projectName: config.projects.get(thread.projectId)?.name,
      workingDir: thread.workingDir || config.projects.get(thread.projectId)?.path,
    })) }),
    canvas,
    createMemorySurface(environment),
    createTerminalSurface(environment),
  ];
  const catalog = createDashboardServer({
    render: data => renderHTML(data, { remoteCatalog: true })
      .replace('<body>', '<body>' + renderNav('catalog')),
  });
  const streams = new Set();
  const workbenchStreams = new Map();
  const inFlight = new Set();
  const rate = new Map();
  let closeTask;

  const server = http.createServer((req, res) => {
    const task = route(req, res).catch(error => {
      if (res.headersSent || res.destroyed) {
        if (!res.writableEnded) res.end();
        return;
      }
      if (!error.status) reportError(error);
      if (error.status === 413 || error.status === 415) req.resume();
      send(res, error.status || (engine.ready ? 500 : 503), {
        error: error.status ? error.message : (typeof error.code === 'number' ? error.message : '会话服务无法完成操作，请重试。'),
        ...(error.publicCode ? { code: error.publicCode } : {}),
      });
    }).finally(() => inFlight.delete(task));
    inFlight.add(task);
  });
  server.requestTimeout = 60_000;
  server.headersTimeout = 15_000;
  server.maxConnections = 128;

  async function route(req, res) {
    const origin = requestBase(req, config, server.address()?.port ?? config.port);
    const url = requestUrl(req, origin);
    const { pathname } = url;
    const surface = surfaces.find(candidate => candidate.matches(pathname));
    const page = pageFiles.get(pathname.replace(/^\/(?:classic-)?sessions\//, '/remote/'));
    if (!['GET', 'POST'].includes(req.method)) {
      throw fail(405, '请求方法不受支持。');
    }
    // The sandboxed review iframe has an opaque origin. Only its scoped
    // artifact capability may bypass the account cookie and Origin check.
    if (canvas.isArtifactRoute?.(pathname)) return canvas.handleArtifact(req, res, url);
    enforceOrigin(req, origin);
    if (pathname === '/login') {
      const next = workbenchDestination(url.searchParams.get('next'));
      if (req.method === 'POST') return auth.login(req, res, origin, next);
      if (auth.read(req, origin)) return redirect(res, next);
      return renderLogin(res, 200, next);
    }
    const session = auth.read(req, origin);
    if (!session) {
      if (pathname.startsWith('/api/') || req.method !== 'GET') {
        throw fail(401, '请先登录。');
      }
      return redirect(res, workbenchLoginPath(workbenchDestination(pathname)));
    }
    if (nativeClient && req.method === 'GET' && nativeClient.isAsset(pathname)) return nativeClient.asset(res, pathname);
    limit(session, pathname);
    if (req.method === 'POST' && req.headers['x-ecc-csrf'] !== session.csrf) {
      throw fail(403, '请求校验已过期，请刷新重试。');
    }
    if (pathname === '/logout' && req.method === 'POST') {
      rate.delete(session.token);
      rate.delete(session.token + ':terminal');
      rate.delete(session.token + ':browser');
      for (const [stream, owner] of workbenchStreams) if (owner === session.token) stream.end();
      auth.logout(res, session, origin);
      await preview?.closeSession?.(session).catch(reportError);
      return;
    }
    if (nativeClient) {
      if (req.method === 'GET') {
        if (pathname === '/') return redirect(res, '/sessions');
        if (nativePage.test(pathname)) return nativeClient.page(res);
        if (pathname === '/.well-known/t3/environment' || pathname === '/api/auth/session') {
          return nativeClient.discovery(res, pathname, session);
        }
      }
      if (pathname.startsWith('/api/remote/browser/')) return preview.handle(req, res, url, session);
      if (pathname.startsWith('/api/remote/workflows/')) return workflows.handle(req, res, url, session);
    }
    if (req.method === 'GET' && pathname === '/workbench/ecc-icon.svg') {
      return send(res, 200, fs.readFileSync(path.join(repoRoot, 'assets/ecc-icon.svg')), 'image/svg+xml; charset=utf-8');
    }
    if (surface) {
      if (req.method === 'GET' && /^\/(?:review\/(?:events\/|api\/await$)|terminal\/events(?:\/|$))/.test(pathname)) {
        trackWorkbenchStream(req, res, origin, session);
      }
      return surface.handle(req, res, url, {
        csrf: session.csrf, origin, session,
        isAuthorized: () => auth.check(req, origin, session),
      });
    }
    if (req.method === 'GET' && ['/remote', '/remote/'].includes(pathname)) return redirect(res, '/sessions' + url.search);
    if (req.method === 'GET' && page) {
      const [filename, type] = page;
      const file = path.join(webRoot, filename);
      const payload = filename === 'index.html'
        ? fs.readFileSync(file, 'utf8').replace('<!-- ECC_WORKBENCH_NAV -->', renderNav('sessions'))
        : fs.readFileSync(file);
      return send(res, 200, payload, type, { 'Content-Security-Policy': webCsp });
    }
    if (req.method === 'GET' && catalogRoutes.has(pathname)) {
      // The outer service authenticates and validates the originating site.
      req.headers.host = '127.0.0.1';
      delete req.headers.origin;
      res.setHeader('Content-Security-Policy', dashboardCsp);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
      catalog.emit('request', req, res);
      return;
    }
    if (pathname === '/api/remote/bootstrap' && req.method === 'GET') {
      return send(res, 200, await sessions.bootstrap(session.csrf));
    }
    if (nativeClient && pathname === '/api/remote/session-list/events' && req.method === 'GET') {
      if (streams.size + workbenchStreams.size >= 32) throw fail(429, '实时连接过多，请关掉已有的标签页。');
      return attachStream(req, res, origin, session, null);
    }
    const parts = pathname.split('/').slice(3);
    if (!pathname.startsWith('/api/remote/')) throw fail(404, '找不到该页面。');
    const [resource, id, ...suffix] = parts;
    const action = suffix.join('/');
    if (resource === 'threads' && !id && !suffix.length && req.method === 'POST') {
      return send(res, 201, { thread: await sessions.create(await jsonBody(req)) });
    }
    if (!id || !identifier.test(id)) throw fail(404, '找不到该对象。');
    if (resource === 'projects' && req.method === 'GET') return projectRoute(res, id, action, url);
    if (resource === 'attachment' && !action && req.method === 'GET') return attachment(res, id);
    if (resource !== 'threads') throw fail(404, '找不到该操作。');
    if (req.method === 'POST') {
      const body = await jsonBody(req, action === 'message' ? 15 * 1024 * 1024 : undefined);
      return send(res, 200, await sessions.mutate(id, action, body));
    }
    if (!action) return send(res, 200, await sessions.snapshot(id));
    if (action === 'history') {
      const cursor = url.searchParams.get('cursor');
      if (cursor && cursor.length > 4096) throw fail(400, '历史分页位置无效。');
      return send(res, 200, await sessions.history(id, cursor));
    }
    if (action === 'events') {
      state.thread(id);
      if (streams.size + workbenchStreams.size >= 32) throw fail(429, '实时连接过多，请关掉已有的标签页。');
      return attachStream(req, res, origin, session, id);
    }
    throw fail(404, '找不到该操作。');
  }

  function trackWorkbenchStream(req, res, origin, session) {
    if (workbenchStreams.size + streams.size >= 32) throw fail(429, '实时连接过多，请关掉不用的标签页。');
    workbenchStreams.set(res, session.token);
    const timer = setInterval(() => {
      if (!auth.check(req, origin, session)) res.end();
    }, 10_000);
    timer.unref();
    res.once('close', () => {
      clearInterval(timer);
      workbenchStreams.delete(res);
    });
  }

  function limit(session, pathname) {
    const now = monotonic();
    for (const [id, bucket] of rate) if (bucket.end < now) rate.delete(id);
    const typing = pathname === '/terminal/input';
    const browserTraffic = pathname === '/api/remote/browser/frame' || pathname === '/api/remote/browser/action';
    const key = typing ? session.token + ':terminal' : browserTraffic ? session.token + ':browser' : session.token;
    const bucket = rate.get(key) || { count: 0, end: now + 60_000 };
    if (++bucket.count > (typing || browserTraffic ? 1800 : 360)) throw fail(429, '请求过于频繁，请稍后重试。');
    rate.set(key, bucket);
  }

  async function projectRoute(res, id, action, url) {
    if (action === 'branches') return send(res, 200, await sessions.branches(id));
    let thread;
    const threadId = url.searchParams.get('thread');
    if (threadId !== null && ['files', 'file', 'skills'].includes(action)) {
      if (!identifier.test(threadId)) throw fail(404, '找不到该会话。');
      thread = state.thread(threadId);
      if (thread.projectId !== id) throw fail(404, '找不到该项目中的会话。');
    }
    const project = thread ? sessions.workingProject(thread) : sessions.project(id);
    sessions.verifyProject(project);
    const pathQuery = url.searchParams.get('path') || '';
    if (action === 'files') return send(res, 200, listFiles(project, pathQuery));
    if (action === 'file') return send(res, 200, fileText(project, pathQuery));
    if (action === 'skills') {
      const skills = await sessions.skillList(id, thread);
      return send(res, 200, { skills: skills.map(({ name, description, path: skillPath }) => ({
        name, description, ...(nativeClient && skillPath ? { path: skillPath } : {}),
      })) });
    }
    throw fail(404, '找不到该项目操作。');
  }

  function attachment(res, id) {
    const meta = state.attachment(id);
    if (!meta) throw fail(404, '找不到该附件。');
    const filename = encodeURIComponent(meta.name).replace(/['()*]/g, ch => '%' + ch.charCodeAt(0).toString(16));
    try {
      const bytes = fs.readFileSync(meta.path, { flag: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW });
      return send(res, 200, bytes, meta.mime, {
        'Content-Disposition': (meta.mime.startsWith('image/') ? 'inline' : 'attachment') + "; filename*=UTF-8''" + filename,
        'Content-Security-Policy': "default-src 'none'; sandbox",
      });
    } catch (error) {
      if (error.code !== 'ENOENT') reportError(error);
      throw fail(404, '找不到该附件文件。');
    }
  }

  async function attachStream(req, res, origin, session, id) {
    res.writeHead(200, {
      ...headers('text/event-stream; charset=utf-8'), 'X-Accel-Buffering': 'no',
      'Cache-Control': 'no-store, no-transform',
    });
    res.flushHeaders();
    res.write('retry: 2000\n\n');
    streams.add(res);
    let timer;
    let lastShell;
    const eventName = id ? 'thread:' + id : 'session-list';
    const heartbeat = setInterval(() => auth.check(req, origin, session) ? res.write(': keepalive\n\n') : res.end(), 15_000);
    heartbeat.unref();
    const cleanup = () => {
      clearInterval(heartbeat);
      clearTimeout(timer);
      sessions.off(eventName, changed);
      sessions.off('offline', disconnected);
      streams.delete(res);
    };
    res.once('close', cleanup);
    const write = (event, data) => {
      if (res.destroyed || res.writableEnded) return false;
      if (!auth.check(req, origin, session)) {
        res.end();
        return false;
      }
      const payload = JSON.stringify(data);
      if (!id && (event === 'snapshot' || event === 'update')) {
        if (payload === lastShell) return true;
        lastShell = payload;
      }
      if (!res.write('event: ' + event + '\ndata: ' + payload + '\n\n') && res.writableLength > 4 * 1024 * 1024) {
        res.end();
        return false;
      }
      return true;
    };
    function changed() {
      if (timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        try {
          write('update', id ? sessions.update(id) : sessions.sessionList());
        } catch (error) {
          reportError(error);
          res.end();
        }
      }, 60);
    }
    function disconnected(data) {
      write('offline', data);
      res.end();
    }
    try {
      if (write('snapshot', id ? await sessions.snapshot(id) : sessions.sessionList())) {
        sessions.on(eventName, changed);
        sessions.on('offline', disconnected);
      }
    } catch (error) {
      reportError(error);
      disconnected({ message: '暂时无法读取会话，正在重连。' });
    }
  }

  function close() {
    if (!closeTask) closeTask = (async () => {
      for (const stream of streams) stream.end();
      for (const stream of workbenchStreams.keys()) stream.end();
      const stopped = new Promise(resolve => server.close(resolve));
      server.closeIdleConnections();
      await workflows?.close?.();
      await Promise.all([preview?.close?.(), sessions.close(), ...surfaces.map(surface => surface.close())]);
      await stopped;
      await Promise.allSettled([...inFlight]);
      state.close();
    })();
    return closeTask;
  }

  return {
    server,
    async start() {
      await canvas.start();
      await sessions.start();
    },
    close, config,
  };
}

function requestUrl(req, origin) {
  if (!req.url?.startsWith('/') || req.url.startsWith('//') || req.url.includes('\\')) {
    throw fail(400, '请求地址无效。');
  }
  const url = new URL(req.url, origin);
  if (url.origin !== origin) throw fail(400, '请求地址无效。');
  return url;
}

function redirect(res, location) {
  send(res, 303, '', 'text/plain; charset=utf-8', { Location: location });
}

function report(error) {
  console.error('[ECC remote]', error?.code || error?.name || 'Error', String(error?.message || '').slice(0, 1000));
}

module.exports = { createRemoteDashboard };
