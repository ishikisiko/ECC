'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { randomBytes } = require('node:crypto');
const { createSessionStore } = require('../plan-canvas/sessions');
const { createPlanCanvasServer } = require('../plan-canvas/server');
const { escapeHtml } = require('../plan-canvas/markdown');
const { TOKENS_CSS } = require('../plan-canvas/ui');
const { jsonBody, send } = require('./http');
const { fail } = require('./state');
const { within } = require('./files');

const prefix = '/review';
const version = require('../../../package.json').version;
const maxResponse = 72 * 1024 * 1024;
const reviewAccessDuration = 12 * 60 * 60 * 1000;
const allowedTypes = /\.(?:md|markdown|html?)$/i;
const privateParts = /^(?:\.git|\.ssh|\.aws|\.gnupg|\.ecc|\.env(?:\..*)?|auth\.json|\.npmrc|\.netrc)$/i;
const rootAssets = /(["'`=])(\/(?:api\/|events\/|artifact\/|canvas\/|canvas\.css\b|client\.js\b|sdk\.js\b|ui-canvas\.css\b|ui-client\.js\b|ui-editor\.js\b))/g;
const contentSecurity = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; frame-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";

function artifactPolicy(projects) {
  const values = projects instanceof Map ? [...projects.values()] : projects;
  const roots = values.map(project => ({ ...project, path: fs.realpathSync(project.path) }));
  function check(file) {
    if (typeof file !== 'string' || !path.isAbsolute(file) || file.length > 4096 || !allowedTypes.test(file)) {
      throw fail(400, '请选择项目中的 Markdown 或 HTML 文件。');
    }
    const requested = path.resolve(file);
    const project = roots.find(root => within(root.path, requested));
    if (!project || path.relative(project.path, requested).split(path.sep).some(part => privateParts.test(part))) {
      throw fail(403, '文件不在已配置的项目范围内。');
    }
    let real;
    try {
      real = fs.realpathSync(requested);
      if (real !== requested || fs.realpathSync(project.path) !== project.path || !within(project.path, real) || !fs.statSync(real).isFile()) {
        throw fail(403, '文件路径包含链接或已发生变化。');
      }
    } catch (error) {
      if (error.status) throw error;
      throw fail(404, '找不到该项目文件。');
    }
    return { file: real, project };
  }
  return { check, roots };
}

function confinedStore(store, policy) {
  const lookup = key => {
    const session = store.get(key);
    if (!session) return null;
    try { policy.check(session.file); return session; } catch { return null; }
  };
  return new Proxy(store, {
    get(target, name) {
      if (name === 'get') return lookup;
      if (name === 'list') return () => target.list().filter(session => lookup(session.key));
      if (name === 'open') return (file, options) => target.open(policy.check(file).file, options);
      if (name === 'findByFile') return file => target.findByFile(policy.check(file).file);
      const value = target[name];
      if (typeof value !== 'function') return value;
      return (key, ...args) => lookup(key) ? value.call(target, key, ...args) : null;
    },
  });
}

function createCanvasSurface({ stateDir, projects, renderNav = () => '', config = {} }) {
  const policy = artifactPolicy(projects);
  const canvasState = path.join(stateDir, 'review');
  fs.mkdirSync(canvasState, { recursive: true, mode: 0o700 });
  const store = confinedStore(createSessionStore({ stateDir: canvasState }), policy);
  const upstream = createPlanCanvasServer({ store, version, idleTimeoutMs: 0 });
  let started;
  let port;
  const active = new Set();
  const grants = new Map();
  const grantIndex = new Map();
  const artifactRoute = /^\/review\/artifact\/([a-f0-9]{12})\/([a-f0-9]{48})\/(.*)$/;
  const infoPath = path.join(canvasState, 'server.json');
  const publicBase = config.publicOrigin ? config.publicOrigin + prefix : null;
  const agentEnvironment = { ECC_PLAN_CANVAS_STATE_DIR: canvasState, ...(publicBase ? { ECC_PLAN_CANVAS_REMOTE_ORIGIN: publicBase } : {}) };

  async function start() {
    if (!started) started = upstream.listen(0).then(bound => {
      port = bound.port;
      fs.writeFileSync(infoPath, JSON.stringify({ pid: process.pid, port, version, managedBy: 'ecc-remote', publicBase, startedAt: new Date().toISOString() }), { mode: 0o600 });
      for (const session of store.list()) if (session.status !== 'ended') upstream.watchSession(store.get(session.key));
    });
    await started;
  }

  function grantFor(key, context) {
    const now = Date.now();
    for (const [token, grant] of grants) if (grant.expires <= now || !grant.authorized()) {
      grants.delete(token);
      grantIndex.delete(grant.index);
    }
    const index = key + ':' + (context.session?.token || 'local-test');
    if (grantIndex.has(index)) return grantIndex.get(index);
    if (grants.size >= 1024) throw fail(429, '审阅资源连接过多，请关闭不用的审阅页面。');
    const token = randomBytes(24).toString('hex');
    grants.set(token, {
      key, index, expires: Math.min(context.session?.expires ?? Infinity, now + reviewAccessDuration),
      authorized: typeof context.isAuthorized === 'function' ? context.isAuthorized : () => true,
    });
    grantIndex.set(index, token);
    return token;
  }

  async function handleArtifact(req, res, url) {
    const match = url.pathname.match(artifactRoute);
    if (req.method !== 'GET' || !match) throw fail(404, '找不到该审阅资源。');
    const [, key, capability, asset] = match;
    const grant = grants.get(capability);
    if (!grant || grant.key !== key || grant.expires <= Date.now() || !grant.authorized() || !store.get(key)) {
      throw fail(404, '审阅资源已失效，请重新打开审阅页面。');
    }
    let decoded;
    try { decoded = decodeURIComponent(asset); } catch { throw fail(400, '审阅资源路径无效。'); }
    if (decoded.split('/').some(part => privateParts.test(part))) throw fail(403, '该文件无法用于审阅。');
    const target = asset === '__ecc-sdk.js' ? '/sdk.js'
      : asset === '__ecc-ui-editor.js' ? '/ui-editor.js'
        : '/artifact/' + key + '/' + asset;
    return proxy(req, res, new URL(target + url.search, 'http://localhost'), { artifactAccess: { key, capability } });
  }

  async function handle(req, res, url, context) {
    if (artifactRoute.test(url.pathname)) return handleArtifact(req, res, url);
    const local = url.pathname.slice(prefix.length) || '/';
    if (local === '/' && req.method === 'GET') {
      await start();
      return send(res, 200, listPage(store.list(), policy.roots, renderNav('review'), context.csrf), 'text/html; charset=utf-8', { 'Content-Security-Policy': contentSecurity });
    }
    if (local === '/remote-client.js' && req.method === 'GET') {
      return send(res, 200, remoteClient(), 'text/javascript; charset=utf-8');
    }
    if (local === '/open' && req.method === 'POST') {
      const body = await jsonBody(req);
      const project = policy.roots.find(item => item.id === body.projectId);
      if (!project || typeof body.path !== 'string' || path.isAbsolute(body.path)) throw fail(400, '请选择项目及项目内的文件路径。');
      const file = policy.check(path.resolve(project.path, body.path)).file;
      return proxy(req, res, new URL('/api/sessions', 'http://localhost'), context, {
        file, mode: body.mode === 'ui' ? 'ui' : 'plan', reopen: body.reopen === true,
      });
    }
    if (local.startsWith('/artifact/') && local.split('/').some(part => privateParts.test(part))) throw fail(403, '该文件无法用于审阅。');
    if (!allowedRoute(local, req.method)) throw fail(404, '找不到该审阅操作。');
    let body;
    if (req.method === 'POST') {
      const emptyEnd = /^\/api\/session\/[a-f0-9]{12}\/end$/.test(local) && !req.headers['transfer-encoding'] && !(Number(req.headers['content-length']) > 0);
      body = emptyEnd ? {} : await jsonBody(req, 8 * 1024 * 1024);
      if (local === '/api/sessions' || local === '/api/end') body.file = policy.check(body.file).file;
    }
    const sessionKey = local.match(/^\/(?:canvas|events|artifact)\/([a-f0-9]{12})(?:\/|$)/)?.[1]
      || local.match(/^\/api\/session\/([a-f0-9]{12})\//)?.[1];
    if (sessionKey && !store.get(sessionKey)) throw fail(404, '找不到该审阅文件。');
    if (local === '/api/await' && url.searchParams.has('file')) policy.check(url.searchParams.get('file'));
    return proxy(req, res, new URL(local + url.search, 'http://localhost'), context, body);
  }

  async function proxy(req, res, url, context, body) {
    await start();
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? null : JSON.stringify(body);
      const child = http.request({ host: '127.0.0.1', port, path: url.pathname + url.search, method: req.method,
        headers: payload === null ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
      });
      active.add(child);
      child.once('error', reject);
      child.once('close', () => { active.delete(child); resolve(); });
      res.once('close', () => child.destroy());
      child.on('response', response => {
        const type = response.headers['content-type'] || 'application/octet-stream';
        if (type.startsWith('text/event-stream') || url.pathname === '/api/await') {
          const now = Date.now();
          const expires = Math.min(context.session?.expires ?? Infinity, now + reviewAccessDuration);
          const remaining = Math.max(0, expires - now);
          const expiry = setTimeout(() => { child.destroy(); res.end(); }, remaining);
          expiry.unref();
          res.once('close', () => clearTimeout(expiry));
          res.writeHead(response.statusCode, { ...response.headers, 'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no' });
          response.pipe(res);
          return;
        }
        const chunks = [];
        let size = 0;
        response.on('data', chunk => {
          size += chunk.length;
          if (size > maxResponse) { child.destroy(fail(413, '审阅文件超出大小限制。')); return; }
          chunks.push(chunk);
        });
        response.on('end', () => {
          let output = Buffer.concat(chunks);
          const artifact = url.pathname.startsWith('/artifact/');
          const html = type.startsWith('text/html');
          const script = /(?:javascript|ecmascript)/.test(type);
          if ((html || script) && !artifact) {
            let source = output.toString('utf8').replace(rootAssets, '$1' + prefix + '$2');
            source = translate(source);
            if (html) {
              source = source.replace(/(\/review\/artifact\/)([a-f0-9]{12})\//g, (_, base, key) => base + key + '/' + grantFor(key, context) + '/');
              source = injectShell(source, renderNav('review'), context.csrf);
            }
            output = Buffer.from(source);
          } else if (artifact && html) {
            output = Buffer.from(output.toString('utf8').replace(/(<script[^>]+src=["'])\/(sdk|ui-editor)\.js/g, (_, tag, script) => tag + (context.artifactAccess ? '__ecc-' + script + '.js' : prefix + '/' + script + '.js')));
          } else if (type.startsWith('application/json')) {
            try {
              const value = JSON.parse(output.toString());
              if (typeof value.url === 'string' && value.url.startsWith('/canvas/')) value.url = prefix + value.url;
              output = Buffer.from(JSON.stringify(value));
            } catch { /* Original errors remain inspectable without altering their status. */ }
          }
          const headers = { ...response.headers, 'Content-Length': output.length, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
          delete headers['transfer-encoding'];
          delete headers['content-length'];
          delete headers.connection;
          if (context.artifactAccess) {
            headers['Cross-Origin-Resource-Policy'] = 'cross-origin';
            headers['Access-Control-Allow-Origin'] = '*';
          }
          if (!artifact) headers['Content-Security-Policy'] = contentSecurity;
          else headers['Content-Security-Policy'] = 'sandbox allow-scripts allow-forms allow-popups';
          res.writeHead(response.statusCode, headers);
          res.end(output);
        });
        response.on('error', reject);
      });
      child.end(payload);
    });
  }

  async function close() {
    grants.clear();
    grantIndex.clear();
    for (const request of active) request.destroy();
    if (!started) return;
    await started.catch(() => {});
    try { await upstream.close(); } finally {
      try {
        const info = JSON.parse(fs.readFileSync(infoPath, 'utf8'));
        if (info.pid === process.pid && info.port === port) fs.rmSync(infoPath, { force: true });
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }

  return { matches: pathname => pathname === prefix || pathname.startsWith(prefix + '/'), isArtifactRoute: pathname => artifactRoute.test(pathname), handleArtifact, handle, close, start, agentEnvironment };
}

function allowedRoute(local, method) {
  if (method === 'GET') return ['/health', '/canvas.css', '/client.js', '/sdk.js', '/ui-canvas.css', '/ui-client.js', '/ui-editor.js', '/api/sessions', '/api/await'].includes(local)
    || /^\/(?:canvas|events)\/[a-f0-9]{12}$/.test(local)
    || /^\/artifact\/[a-f0-9]{12}\//.test(local);
  return method === 'POST' && (['/api/sessions', '/api/end'].includes(local)
    || /^\/api\/session\/[a-f0-9]{12}\/(?:feedback|end|reply|typing)$/.test(local));
}

function injectShell(html, nav, csrf) {
  const meta = '<meta name="ecc-review-csrf" content="' + escapeHtml(csrf) + '">';
  const runtime = '<script src="/review/remote-client.js"></script>';
  const style = '<style>body{box-sizing:border-box;padding-top:var(--ecc-workbench-nav-height,52px)}.ecc-review-navigation{position:fixed;top:0;left:0;right:0;z-index:1000;height:var(--ecc-workbench-nav-height,52px)}@media(max-width:720px){.layout{flex-direction:column}.layout .frame,.layout .stage{flex:1;min-height:45%;width:100%}.layout>.panel{width:100%;height:42%;min-height:230px;border-left:0;border-top:1px solid var(--border)}.bar{overflow-x:auto;flex-shrink:0}.bar .brand .file{max-width:120px}.bar .presence{display:none}}</style>';
  return html.replace('<head>', '<head>' + meta + runtime + style).replace('<body>', '<body><div class="ecc-review-navigation">' + nav + '</div>');
}

function listPage(sessions, projects, nav, csrf) {
  const rows = sessions.map(session => {
    const project = projects.find(item => within(item.path, session.file));
    return '<article class="review-card"><div><span class="kind">' + (session.mode === 'ui' ? '界面编辑' : '计划审阅') + '</span><h2><a href="/review/canvas/' + session.key + '">' + escapeHtml(path.basename(session.file)) + '</a></h2><p>' + escapeHtml(project?.name || '') + ' · ' + escapeHtml(path.relative(project?.path || '/', session.file)) + '</p></div><div class="review-actions"><span>' + (session.status === 'ended' ? '已结束' : '审阅中') + '</span>' + (session.pending ? '<span>' + session.pending + ' 条待处理反馈</span>' : '') + (session.status === 'ended' ? '<button data-reopen="' + session.key + '" data-project="' + escapeHtml(project?.id || '') + '" data-path="' + escapeHtml(path.relative(project?.path || '/', session.file)) + '" data-mode="' + (session.mode || 'plan') + '">重新打开</button>' : '<a class="button" href="/review/canvas/' + session.key + '">继续审阅</a>') + '</div></article>';
  }).join('');
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="ecc-review-csrf" content="${escapeHtml(csrf)}"><title>计划与界面审阅 · ECC</title><style>${TOKENS_CSS}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:14px var(--font)}main{max-width:1160px;margin:auto;padding:32px 24px}h1{font-size:26px;margin:0 0 10px}p{color:var(--text2);line-height:1.7}a{color:var(--accent);text-decoration:none}.open-review{display:grid;grid-template-columns:1fr 2fr 1fr auto;gap:14px;margin:28px 0 36px;padding:22px;border:1px solid var(--border);border-radius:var(--radius);background:var(--bg2);align-items:end}label{display:grid;gap:9px;color:var(--text2);font-size:12px}input,select,button,.button{font:inherit;border:1px solid var(--border);border-radius:6px;padding:10px 12px;background:var(--bg3);color:var(--text)}button,.button{cursor:pointer;color:var(--text);background:var(--accent-dim)}.review-card{display:flex;justify-content:space-between;gap:20px;padding:20px 22px;margin:12px 0;border:1px solid var(--border);border-radius:var(--radius);background:var(--bg2)}.review-card h2{margin:8px 0 0;font-size:17px}.review-card p{font:12px var(--mono);overflow-wrap:anywhere}.kind{font-size:11px;color:var(--pink)}.review-actions{display:flex;align-items:center;gap:14px;flex-wrap:wrap}.review-actions span{font-size:12px;color:var(--text2)}#review-error{color:var(--red);min-height:20px}@media(max-width:720px){main{padding:24px 16px}.open-review{grid-template-columns:1fr}.review-card{flex-direction:column}.review-actions{justify-content:flex-start}}</style><script src="/review/remote-client.js"></script></head><body>${nav}<main><h1>计划与界面审阅</h1><p>打开项目中的 Markdown 计划或 HTML 界面，批注内容、提交修改意见，并与执行任务的代理继续沟通。</p><form id="review-open" class="open-review"><label>项目<select name="projectId">${projects.map(project => '<option value="' + escapeHtml(project.id) + '">' + escapeHtml(project.name) + '</option>').join('')}</select></label><label>项目内文件路径<input name="path" placeholder="docs/feature.plan.md" required></label><label>打开方式<select name="mode"><option value="plan">计划审阅</option><option value="ui">界面编辑</option></select></label><button>打开文件</button></form><div class="review-actions"><button type="button" id="review-browse">浏览项目文件</button><span id="review-folder"></span></div><div id="review-files" class="review-actions"></div><p id="review-error" role="alert"></p><section>${rows || '<p>还没有审阅记录。选择项目文件后即可开始。</p>'}</section></main></body></html>`;
}

function remoteClient() {
  return `(() => {
  const csrf = document.querySelector('meta[name="ecc-review-csrf"]')?.content;
  const original = window.fetch.bind(window);
  window.fetch = function(input, init = {}) {
    const target = new URL(typeof input === 'string' || input instanceof URL ? input : input.url, location.href);
    if (target.origin === location.origin && target.pathname.startsWith('/review/')) {
      const headers = new Headers(init.headers || (input instanceof Request ? input.headers : undefined));
      if ((init.method || (input instanceof Request ? input.method : 'GET')).toUpperCase() !== 'GET') headers.set('X-ECC-CSRF', csrf || '');
      return original(input, { ...init, headers });
    }
    return original(input, init);
  };
  async function open(body) {
    const response = await fetch('/review/open', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    const value = await response.json();
    if (!response.ok) throw new Error(value.error || '无法打开该文件。');
    location.assign(value.url);
  }
  document.addEventListener('DOMContentLoaded', () => {
    const form = document.getElementById('review-open');
    async function browse(directory = '') {
      const project = form.elements.projectId.value;
      const response = await fetch('/api/remote/projects/' + encodeURIComponent(project) + '/files?path=' + encodeURIComponent(directory));
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || '无法读取项目文件。');
      document.getElementById('review-folder').textContent = result.path || '/';
      const list = document.getElementById('review-files');
      list.replaceChildren();
      const entries = (result.entries || []).filter(entry => entry.kind === 'directory' || /\\.(md|markdown|html?)$/i.test(entry.name));
      if (directory) entries.unshift({name:'上级目录',path:directory.split('/').slice(0,-1).join('/'),kind:'directory'});
      for (const entry of entries) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = (entry.kind === 'directory' ? '▸ ' : '') + entry.name;
        button.addEventListener('click', async () => {
          try {
            if (entry.kind === 'directory') await browse(entry.path);
            else { form.elements.path.value = entry.path; if (/\\.html?$/i.test(entry.name)) form.elements.mode.value = 'ui'; }
          } catch(error) { document.getElementById('review-error').textContent = error.message; }
        });
        list.append(button);
      }
    }
    document.getElementById('review-browse')?.addEventListener('click', () => browse().catch(error => { document.getElementById('review-error').textContent = error.message; }));
    form?.elements.projectId.addEventListener('change', () => { document.getElementById('review-files').replaceChildren(); document.getElementById('review-folder').textContent = ''; });
    form?.addEventListener('submit', async event => {
      event.preventDefault();
      const button = form.querySelector('button');
      button.disabled = true;
      try { await open(Object.fromEntries(new FormData(form))); }
      catch(error) { document.getElementById('review-error').textContent = error.message; }
      finally { button.disabled = false; }
    });
    for (const button of document.querySelectorAll('[data-reopen]')) button.addEventListener('click', async () => {
      button.disabled = true;
      try { await open({projectId:button.dataset.project,path:button.dataset.path,mode:button.dataset.mode,reopen:true}); }
      catch(error) { document.getElementById('review-error').textContent = error.message; button.disabled = false; }
    });
  });
})();`;
}

function translate(source) {
  const labels = [
    ['Click anything in the plan to annotate it, or type below. Feedback goes straight to your agent.', '点击计划中的内容添加批注，或者在下面输入意见。代理会收到你提交的反馈。'],
    ['Annotations queue up here until you send them together.', '批注会先保存在这里，点击发送后统一提交。'],
    ['End this review session?', '结束本次审阅？'], ['Request changes', '要求修改'], ['Approve plan', '批准计划'],
    ['Artifact under review', '正在审阅的文件'], ['Toggle annotate mode (Cmd/Ctrl+I)', '切换批注模式（Cmd/Ctrl+I）'],
    ['Reload artifact', '重新载入文件'], ['Send to agent', '发送给代理'], ['End session', '结束审阅'],
    ['Message your agent', '给代理留言'], ['Enter to send', 'Enter 发送'], ['Shift+Enter for a new line', 'Shift+Enter 换行'],
    ['Click anything in the preview to select it. Double-click edits its text, the corner handles resize it, dragging reorders it, and Delete removes it. Tap the background to select the whole component.', '点击预览中的元素进行选择。双击可编辑文字，拖动角点可调整大小，拖动元素可改变顺序，Delete 可删除元素。点击背景可选择整个组件。'],
    ['Your changes to the preview collect here. Apply sends them to the agent to bake into the file; Save and Finish hands over the final design.', '预览中的修改会记录在这里。应用后，代理会将修改写入文件。保存并完成会交付最终界面。'],
    ['Select something and describe the change, or just type. Your agent answers here and the preview updates when it edits the file.', '选择元素后描述修改要求，或者直接输入消息。代理会在这里回复，修改文件后预览会同步更新。'],
    ['Some applied changes no longer match the file. Ask the agent to resolve them before applying more.', '部分已应用的修改与当前文件不一致，请先让代理处理后再继续应用。'],
    ['Ask your agent for a change… Enter to send, Shift+Enter for a new line', '向代理说明修改要求… Enter 发送，Shift+Enter 换行'],
    ['Wait for the preview to finish reloading, then try again.', '请等待预览加载完成后重试。'],
    ['Retry the previous delivery first.', '请先重试上一次提交。'],
    ['Switch to light theme', '切换浅色主题'], ['Switch to dark theme', '切换深色主题'],
    ['Saving the final design…', '正在保存最终界面…'], ['Capturing the preview…', '正在保存预览快照…'],
    ['Type a message first.', '请先输入消息。'], ['canvas server offline', '审阅服务已断开'], ['agent not connected', '代理尚未连接'],
    ['session ended', '审阅已结束'], ['Session ended', '审阅已结束'], ['Save and Finish', '保存并完成'],
    ['Export the edited design to your agent and close the session', '将编辑后的界面交给代理并结束审阅'],
    ['End the session without saving', '结束本次审阅'], ['Apply to file', '应用到文件'],
    ['Send the edits so the agent writes them into the preview file now', '将修改发送给代理并写入预览文件'],
    ['Revert every edit in the preview', '撤销预览中的全部修改'], ['Style properties', '样式属性'],
    ['Clear the selection (Esc)', '取消选择（Esc）'], ['Edit text', '编辑文字'], ['Edit this element', '编辑此元素'],
    ['Remove this element (Delete)', '删除此元素（Delete）'], ['Rotate viewport', '旋转视口'],
    ['Rotate (swap width and height)', '交换视口宽度和高度'], ['Viewport width', '视口宽度'], ['Viewport height', '视口高度'],
    ['Desktop: fills the stage', '桌面视口铺满预览区'], ['Custom: exact width and height', '自定义视口宽度和高度'],
    ['Pause animations and transitions in the preview', '暂停预览中的动画和过渡'], ['Pause animations', '暂停动画'],
    ['Reload the preview (your edits are re-applied)', '重新加载预览并恢复当前修改'], ['Reload preview', '重新加载预览'],
    ['Undo (Cmd/Ctrl+Z)', '撤销（Cmd/Ctrl+Z）'], ['Redo (Cmd/Ctrl+Shift+Z)', '重做（Cmd/Ctrl+Shift+Z）'],
    ['Component preview', '界面预览'], ['Toggle theme', '切换主题'], ['No sessions yet.', '还没有审阅记录。'],
  ];
  let result = source;
  for (const [from, to] of labels) result = result.split(from).join(to);
  const words = { Annotate: '批注', Reload: '重新载入', Chat: '交流记录', Selection: '当前选择', Deselect: '取消选择', Edits: '修改记录', Conversation: '交流记录', Reset: '重置', Interact: '交互', Edit: '编辑', Remove: '删除', End: '结束' };
  return result.replace(/>(Annotate|Reload|Chat|Selection|Deselect|Edits|Conversation|Reset|Interact|Edit|Remove|End)(?=[ <])/g, (_, word) => '>' + words[word]);
}

module.exports = { createCanvasSurface, artifactPolicy };
