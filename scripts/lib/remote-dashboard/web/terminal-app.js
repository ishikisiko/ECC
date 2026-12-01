'use strict';

(() => {
  const csrf = decodeURIComponent(document.querySelector('meta[name="ecc-terminal-csrf"]').content);
  let clientId = sessionStorage.getItem('ecc-terminal-client');
  if (!clientId) {
    clientId = crypto.randomUUID();
    sessionStorage.setItem('ecc-terminal-client', clientId);
  }
  const terminal = new Terminal({
    cursorBlink: true, fontSize: innerWidth < 760 ? 11 : 13,
    fontFamily: 'ui-monospace, "Cascadia Code", "DejaVu Sans Mono", monospace',
    allowProposedApi: false, screenReaderMode: true, scrollback: 300, convertEol: false,
  });
  const fit = new FitAddon.FitAddon();
  terminal.loadAddon(fit);
  terminal.open(document.getElementById('terminal'));
  function updateAppearance() {
    const style = getComputedStyle(document.documentElement);
    const color = name => style.getPropertyValue('--ecc-' + name).trim();
    terminal.options.theme = {
      background: color('surface'), foreground: color('text'), cursor: color('accent'),
      cursorAccent: color('surface'), selectionBackground: color('accent-soft'),
      selectionForeground: color('text'),
    };
    terminal.options.fontFamily = color('mono');
  }
  updateAppearance();
  new MutationObserver(updateAppearance).observe(document.documentElement, {
    attributes: true, attributeFilter: ['data-theme'],
  });
  const $ = id => document.getElementById(id);
  let current = { running: false, owned: false, occupied: false };
  let source;
  let generation;
  let sequence = 0;
  let input = '';
  let inputTimer;
  let resizeTimer;
  let connecting = false;
  let inputTask = Promise.resolve();

  function notice(text = '') {
    $('terminal-notice').textContent = text;
    $('terminal-notice').hidden = !text;
  }

  async function request(route, body) {
    const response = await fetch('/terminal/' + route, {
      method: 'POST', credentials: 'same-origin',
      headers: { 'content-type': 'application/json', 'X-ECC-CSRF': csrf },
      body: JSON.stringify({ ...body, clientId }),
    });
    if (response.status === 401) {
      source?.close();
      location.assign('/login');
      throw new Error('登录已过期，请重新登录。');
    }
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '终端操作失败，请重试。');
    return data;
  }

  function update(state) {
    current = state;
    $('terminal-status').textContent = state.running ? (state.owned ? '已连接，可操作' : state.occupied ? '其他设备正在操作' : '终端运行中') : state.exitCode === null ? '尚未启动' : '终端已结束';
    $('terminal-start').textContent = state.running ? (state.occupied ? '接管操作' : '连接终端') : '启动并连接';
    $('terminal-start').disabled = connecting || Boolean(state.running && state.owned);
    $('terminal-detach').disabled = !state.owned;
    $('terminal-stop').disabled = !state.owned;
    for (const button of document.querySelectorAll('[data-key]')) button.disabled = !state.owned;
    terminal.options.disableStdin = !state.owned;
  }

  function openEvents() {
    source?.close();
    source = new EventSource('/terminal/events?clientId=' + encodeURIComponent(clientId));
    source.addEventListener('snapshot', event => {
      const frame = JSON.parse(event.data);
      generation = frame.generation;
      sequence = frame.sequence;
      terminal.reset();
      terminal.resize(frame.cols, frame.rows);
      terminal.write(frame.data);
      update(frame);
      if (frame.owned) resize();
    });
    source.addEventListener('output', event => {
      const frame = JSON.parse(event.data);
      if (frame.generation !== generation || frame.sequence <= sequence) return;
      sequence = frame.sequence;
      terminal.write(frame.data);
    });
    source.addEventListener('status', event => {
      const frame = JSON.parse(event.data);
      if (generation !== frame.generation) {
        openEvents();
        return;
      }
      update(frame);
    });
    source.onerror = () => { $('terminal-status').textContent = '连接中断，正在重连'; };
  }

  async function flushInput() {
    clearTimeout(inputTimer);
    inputTimer = null;
    if (!input || !current.owned) { input = ''; return; }
    const data = input;
    input = '';
    inputTask = inputTask.then(() => request('input', { data })).catch(error => {
      notice(error.message);
      update({ ...current, owned: false });
    });
    await inputTask;
  }

  function sendInput(data) {
    if (!current.owned) return;
    input += data;
    if (input.length >= 4096) void flushInput();
    else if (!inputTimer) inputTimer = setTimeout(() => void flushInput(), 90);
  }

  async function connect() {
    if (connecting) return;
    if (current.occupied && !confirm('接管后，原来设备的终端操作会暂停。确认接管？')) return;
    connecting = true;
    update(current);
    try {
      fit.fit();
      const data = await request('start', {
        cols: Math.max(30, Math.min(240, terminal.cols)), rows: Math.max(10, Math.min(100, terminal.rows)),
        takeover: current.occupied,
      });
      notice();
      update(data);
      openEvents();
      terminal.focus();
    } catch (error) { notice(error.message); }
    finally { connecting = false; update(current); }
  }

  function resize() {
    if (!current.owned) return;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(async () => {
      fit.fit();
      const cols = Math.max(30, Math.min(240, terminal.cols));
      const rows = Math.max(10, Math.min(100, terminal.rows));
      try {
        if (cols !== current.cols || rows !== current.rows) update(await request('resize', { cols, rows }));
      } catch (error) { notice(error.message); }
    }, 200);
  }

  terminal.onData(sendInput);
  terminal.onBinary(sendInput);
  $('terminal-start').addEventListener('click', connect);
  $('terminal-detach').addEventListener('click', async () => {
    try { await flushInput(); update(await request('detach', {})); notice(); }
    catch (error) { notice(error.message); }
  });
  $('terminal-stop').addEventListener('click', async () => {
    if (!confirm('确认结束原版终端？正在运行的终端面板会关闭。')) return;
    try { await flushInput(); await request('stop', {}); notice(); }
    catch (error) { notice(error.message); }
  });
  const keys = { Escape: '\x1b', Tab: '\t', Up: '\x1b[A', Down: '\x1b[B', Right: '\x1b[C', Left: '\x1b[D', Enter: '\r', CtrlC: '\x03' };
  for (const button of document.querySelectorAll('[data-key]')) button.addEventListener('click', () => {
    sendInput(keys[button.dataset.key]);
    terminal.focus();
  });
  new ResizeObserver(resize).observe($('terminal'));
  setInterval(() => {
    if (current.owned) request('lease', {}).then(update).catch(error => { notice(error.message); update({ ...current, owned: false }); });
  }, 30_000);
  window.addEventListener('beforeunload', () => { source?.close(); });
  fit.fit();
  openEvents();
})();
