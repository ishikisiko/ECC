'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { send, headers, jsonBody } = require('./http');
const { fail } = require('./state');

const MAX_OUTPUT_QUEUE = 4 * 1024 * 1024;
const OWNER_LEASE_MS = 90_000;
const MAX_CLIENTS = 12;
const clientIdPattern = /^[a-zA-Z0-9_-]{16,80}$/;
const webRoot = path.join(__dirname, 'web');
const clientFiles = new Map([
  ['/terminal/app.js', ['terminal-app.js', 'text/javascript; charset=utf-8']],
  ['/terminal/style.css', ['terminal-style.css', 'text/css; charset=utf-8']],
]);

function integer(value, min, max, label) {
  if (!Number.isInteger(value) || value < min || value > max) throw fail(400, label + '超出允许范围。');
  return value;
}

function identity(session, clientId) {
  if (typeof clientId !== 'string' || !clientIdPattern.test(clientId)) throw fail(400, '浏览器终端编号无效。');
  if (typeof session?.token !== 'string') throw fail(401, '请先登录。');
  return createHash('sha256').update(session.token + ':' + clientId).digest('hex');
}

// Ignore OSC/DCS/APC/PM sequences, including fragmented control strings. The
// native TUI retains cursor, color, alternate-screen and keyboard operations.
function terminalOutputFilter() {
  let state = 'text';
  return function filter(text) {
    let out = '';
    for (const character of text) {
      if (state === 'text') {
        if (character === '\x1b') state = 'escape';
        else if (['\x90', '\x98', '\x9d', '\x9e', '\x9f'].includes(character)) state = 'string';
        else out += character;
      } else if (state === 'escape') {
        if (']PX^_'.includes(character)) state = 'string';
        else { out += '\x1b' + character; state = 'text'; }
      } else if (state === 'string') {
        if (character === '\x07' || character === '\x9c') state = 'text';
        else if (character === '\x1b') state = 'stringEscape';
      } else if (state === 'stringEscape') {
        if (character === '\\') state = 'text';
        else if (character !== '\x1b') state = 'string';
      }
    }
    return out;
  };
}

function createTerminalSurface({ config, repoRoot, renderNav = () => '' }, dependencies = {}) {
  const bus = new EventEmitter();
  bus.setMaxListeners(0);
  const streams = new Set();
  let child = null;
  let renderer = null;
  let serializer = null;
  let owner = null;
  let generation = randomUUID();
  let exitCode = null;
  let cols = 120;
  let rows = 36;
  let closed = false;
  let outputQueue = 0;
  let filter = terminalOutputFilter();
  let sequence = 0;
  let closing;

  const control = config.control || {};
  const command = Array.isArray(control.command) ? [...control.command] : [control.command || 'ecc-tui'];
  if (!command.length || command.some(part => typeof part !== 'string' || !part || part.includes('\0'))) {
    throw new Error('原版终端命令配置无效。');
  }
  const cwd = control.cwd || (control.configPath ? path.dirname(control.configPath) : repoRoot);

  function state(session, clientId) {
    if (owner && owner.expires <= Date.now()) owner = null;
    const mine = session && clientId ? identity(session, clientId) : null;
    return {
      running: Boolean(child), generation, cols, rows, exitCode,
      owned: Boolean(owner && owner.key === mine), occupied: Boolean(owner && owner.key !== mine),
    };
  }

  function own(session, clientId, takeover = false) {
    const key = identity(session, clientId);
    if (owner && owner.expires > Date.now() && owner.key !== key && !takeover) {
      throw fail(409, '另一台设备正在操作此终端，可以接管操作。');
    }
    owner = { key, expires: Date.now() + OWNER_LEASE_MS };
    return owner;
  }

  function requireOwner(session, clientId) {
    if (!child) throw fail(409, '原版终端尚未启动。');
    if (!state(session, clientId).owned) throw fail(409, '请先连接或接管终端操作。');
    owner.expires = Date.now() + OWNER_LEASE_MS;
  }

  function emitState() {
    bus.emit('status');
  }

  function initScreen() {
    renderer?.dispose();
    const headless = dependencies.headless || require('@xterm/headless');
    const serialize = dependencies.serialize || require('@xterm/addon-serialize');
    renderer = new headless.Terminal({ cols, rows, scrollback: 300, allowProposedApi: true });
    serializer = new serialize.SerializeAddon();
    renderer.loadAddon(serializer);
  }

  function processOutput(process, data) {
    if (process !== child || typeof data !== 'string') return;
    const safe = filter(data);
    if (!safe) return;
    outputQueue += safe.length;
    if (outputQueue > MAX_OUTPUT_QUEUE) {
      process.kill();
      return;
    }
    if (outputQueue > 512 * 1024) process.pause();
    renderer.write(safe, () => {
      outputQueue -= safe.length;
      if (process !== child) return;
      if (outputQueue < 128 * 1024) process.resume();
      bus.emit('output', { generation, sequence: ++sequence, data: safe });
    });
  }

  function start(body, session) {
    if (closed) throw fail(503, '终端服务正在关闭。');
    const dimensions = {
      cols: integer(body.cols ?? cols, 30, 240, '终端列数'),
      rows: integer(body.rows ?? rows, 10, 100, '终端行数'),
    };
    own(session, body.clientId, body.takeover === true);
    if (!child) {
      cols = dimensions.cols;
      rows = dimensions.rows;
      initScreen();
      filter = terminalOutputFilter();
      generation = randomUUID();
      sequence = 0;
      exitCode = null;
      outputQueue = 0;
      const pty = dependencies.pty || require('node-pty');
      let process;
      try {
        process = pty.spawn(command[0], [...command.slice(1), 'dashboard'], {
          name: 'xterm-256color', cols, rows, cwd,
          env: {
            ...global.process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor',
            ...(control.stateDbPath ? { ECC_STATE_DB_PATH: control.stateDbPath } : {}),
          },
        });
      } catch (error) {
        owner = null;
        renderer?.dispose();
        renderer = serializer = null;
        throw fail(503, '无法启动 ECC 原版终端，请检查原版运行程序。');
      }
      child = process;
      process.onData(data => processOutput(process, data));
      process.onExit(event => {
        if (process !== child) return;
        child = null;
        owner = null;
        exitCode = event.exitCode;
        emitState();
      });
    } else {
      child.resize(dimensions.cols, dimensions.rows);
      cols = dimensions.cols;
      rows = dimensions.rows;
      renderer.resize(cols, rows);
    }
    emitState();
    return state(session, body.clientId);
  }

  async function replay() {
    if (!renderer) return { data: '', sequence, generation };
    const screen = renderer;
    return new Promise(resolve => screen.write('', () => resolve(screen === renderer
      ? { data: serializer.serialize({ scrollback: 300 }), sequence, generation }
      : { data: '', sequence, generation })));
  }

  function writeEvent(res, name, data) {
    if (res.destroyed || res.writableEnded) return false;
    if (!res.write('event: ' + name + '\ndata: ' + JSON.stringify(data) + '\n\n') && res.writableLength > 1024 * 1024) {
      res.end();
      return false;
    }
    return true;
  }

  async function attach(req, res, context, clientId) {
    identity(context.session, clientId);
    if (streams.size >= MAX_CLIENTS) throw fail(429, '终端连接数过多，请关闭不用的页面。');
    res.writeHead(200, { ...headers('text/event-stream; charset=utf-8'), 'X-Accel-Buffering': 'no', 'Cache-Control': 'no-store, no-transform' });
    res.flushHeaders();
    res.write('retry: 1500\n\n');
    streams.add(res);
    let ready = false;
    const backlog = [];
    const onOutput = data => {
      if (ready) writeEvent(res, 'output', data);
      else if (backlog.length < 1000) backlog.push(data);
      else res.end();
    };
    const onState = () => writeEvent(res, 'status', state(context.session, clientId));
    bus.on('output', onOutput);
    bus.on('status', onState);
    const heartbeat = setInterval(() => {
      if ((context.session.expires && context.session.expires <= Date.now()) ||
          (context.isAuthorized && !context.isAuthorized())) return res.end();
      if (!res.destroyed && !res.writableEnded) res.write(': keepalive\n\n');
    }, 15_000);
    heartbeat.unref();
    res.once('close', () => {
      clearInterval(heartbeat);
      bus.off('output', onOutput);
      bus.off('status', onState);
      streams.delete(res);
    });
    const snapshot = await replay();
    writeEvent(res, 'snapshot', { ...state(context.session, clientId), ...snapshot });
    ready = true;
    if (snapshot.generation !== generation) onState();
    for (const pending of backlog) {
      if (pending.generation === snapshot.generation && pending.sequence > snapshot.sequence) writeEvent(res, 'output', pending);
    }
  }

  function page(csrf) {
    const template = fs.readFileSync(path.join(webRoot, 'terminal-index.html'), 'utf8');
    return template.replace('<!-- ECC_WORKBENCH_NAV -->', renderNav('terminal'))
      .replace('ECC_TERMINAL_CSRF', encodeURIComponent(csrf));
  }

  function asset(res, pathname) {
    if (clientFiles.has(pathname)) {
      const [filename, type] = clientFiles.get(pathname);
      send(res, 200, fs.readFileSync(path.join(webRoot, filename)), type);
      return true;
    }
    const assets = {
      '/terminal/xterm.js': () => require.resolve('@xterm/xterm'),
      '/terminal/xterm.css': () => path.resolve(path.dirname(require.resolve('@xterm/xterm')), '..', 'css', 'xterm.css'),
      '/terminal/fit.js': () => require.resolve('@xterm/addon-fit'),
    };
    if (!assets[pathname]) return false;
    const type = pathname.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8';
    send(res, 200, fs.readFileSync(assets[pathname]()), type);
    return true;
  }

  async function handle(req, res, url, context) {
    const pathname = url.pathname;
    if (req.method === 'GET') {
      if (pathname === '/terminal') return send(res, 200, page(context.csrf), 'text/html; charset=utf-8', {
        'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
      });
      if (asset(res, pathname)) return;
      if (pathname === '/terminal/events') return attach(req, res, context, url.searchParams.get('clientId'));
      if (pathname === '/terminal/state') return send(res, 200, state(context.session, url.searchParams.get('clientId')));
      throw fail(404, '找不到该终端页面。');
    }
    if (req.method !== 'POST') throw fail(405, '请求方法不受支持。');
    const body = await jsonBody(req, 20 * 1024);
    let response;
    if (pathname === '/terminal/start') response = start(body, context.session);
    else if (pathname === '/terminal/input') {
      requireOwner(context.session, body.clientId);
      if (typeof body.data !== 'string' || !body.data || body.data.length > 8192) throw fail(400, '终端输入无效或过长。');
      child.write(body.data);
      response = { ok: true };
    } else if (pathname === '/terminal/resize') {
      requireOwner(context.session, body.clientId);
      cols = integer(body.cols, 30, 240, '终端列数');
      rows = integer(body.rows, 10, 100, '终端行数');
      child.resize(cols, rows);
      renderer.resize(cols, rows);
      response = state(context.session, body.clientId);
    } else if (pathname === '/terminal/lease') {
      requireOwner(context.session, body.clientId);
      response = state(context.session, body.clientId);
    } else if (pathname === '/terminal/detach') {
      if (state(context.session, body.clientId).owned) owner = null;
      emitState();
      response = state(context.session, body.clientId);
    } else if (pathname === '/terminal/stop') {
      requireOwner(context.session, body.clientId);
      child.kill();
      response = { ok: true };
    } else throw fail(404, '找不到该终端操作。');
    return send(res, 200, response);
  }

  function close() {
    if (!closing) closing = (async () => {
      closed = true;
      for (const stream of streams) stream.end();
      const process = child;
      if (process) {
        await new Promise(resolve => {
          const timer = setTimeout(() => {
            try { process.kill('SIGKILL'); } finally { resolve(); }
          }, 2000);
          timer.unref();
          process.onExit(() => { clearTimeout(timer); resolve(); });
          process.kill();
        });
      }
      renderer?.dispose();
      bus.removeAllListeners();
    })();
    return closing;
  }

  return { matches: pathname => pathname === '/terminal' || pathname.startsWith('/terminal/'), handle, close };
}

module.exports = { createTerminalSurface, terminalOutputFilter };
