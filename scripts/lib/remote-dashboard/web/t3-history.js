import { action, el } from './render.js';

export function setupT3History() {
  const $ = id => document.getElementById(id);
  const entry = $('t3-history-entry');
  const dialog = $('t3-history-dialog');
  let online = false;
  let checking = false;
  let generation = 0;
  let selection = 0;
  let selected = null;
  let listCursor = null;
  let messageCursor = null;
  let previousHash = '';
  let restoring = false;

  function status(message = '') {
    $('t3-history-status').textContent = message;
    $('t3-history-status').hidden = !message;
  }

  async function request(path) {
    const response = await fetch('/api/remote/t3-history' + path, {
      credentials: 'same-origin', headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(5000), cache: 'no-store'
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(data.error?.message || data.error || `无法读取 T3Code 会话（${response.status}）。`);
      error.status = response.status;
      throw error;
    }
    return data;
  }

  function clear() {
    generation += 1;
    selection += 1;
    selected = null;
    listCursor = null;
    messageCursor = null;
    $('t3-history-list').replaceChildren();
    $('t3-history-messages').replaceChildren();
    $('t3-history-thread-title').textContent = '选择会话查看记录';
    $('t3-history-project').textContent = '';
    $('t3-history-more').hidden = true;
    $('t3-history-older').hidden = true;
    status();
  }

  function returnToECC() {
    if (location.hash.startsWith('#t3-history')) {
      history.replaceState(null, '', location.pathname + location.search + previousHash);
    }
  }

  function unavailable() {
    online = false;
    entry.hidden = true;
    if (dialog.open) dialog.close();
    clear();
    returnToECC();
  }

  async function check() {
    if (checking || document.hidden) return;
    checking = true;
    try {
      const result = await request('/status');
      if (!result.available) unavailable();
      else {
        online = true;
        entry.hidden = false;
        if (location.hash.startsWith('#t3-history') && !dialog.open) await open(false);
      }
    } catch {
      unavailable();
    } finally {
      checking = false;
    }
  }

  function displayError(error, expectedGeneration) {
    if (generation !== expectedGeneration || !dialog.open) return;
    if (error.status === 503) unavailable();
    else status(error.name === 'TimeoutError' ? '读取超时，请稍后重试。' : error.message);
  }

  async function read(id, append = false) {
    selected = id;
    const currentGeneration = generation;
    const currentSelection = ++selection;
    $('t3-history-older').disabled = true;
    if (!append) {
      $('t3-history-messages').replaceChildren();
      $('t3-history-thread-title').textContent = '正在读取会话';
      $('t3-history-project').textContent = '';
      messageCursor = null;
    }
    status('正在读取…');
    try {
      const suffix = append && messageCursor ? '?cursor=' + encodeURIComponent(messageCursor) : '';
      const result = await request('/' + encodeURIComponent(id) + suffix);
      if (generation !== currentGeneration || selection !== currentSelection || !dialog.open) return;
      $('t3-history-thread-title').textContent = result.thread.title || '未命名会话';
      $('t3-history-project').textContent = result.thread.project || '';
      for (const button of $('t3-history-list').querySelectorAll('button')) {
        button.setAttribute('aria-current', button.dataset.t3Thread === id ? 'page' : 'false');
      }
      const fragment = document.createDocumentFragment();
      for (const item of result.messages || []) {
        const article = el('article', 'history-message ' + (item.role === 'user' ? 'user' : 'assistant'));
        const heading = el('div', 'message-label');
        heading.append(el('span', '', ({ user: '你', assistant: '助手', system: '系统', tool: '工具' })[item.role] || '消息'));
        if (item.createdAt) {
          const time = el('time', '', new Date(item.createdAt).toLocaleString('zh-CN'));
          time.dateTime = item.createdAt;
          heading.append(time);
        }
        article.append(heading, el('div', 'history-message-text', item.text || ''));
        fragment.append(article);
      }
      const scroll = $('t3-history-dialog');
      const previousHeight = scroll.scrollHeight;
      if (append) $('t3-history-messages').prepend(fragment);
      else $('t3-history-messages').append(fragment);
      if (append) scroll.scrollTop += scroll.scrollHeight - previousHeight;
      if (!$('t3-history-messages').childElementCount) $('t3-history-messages').append(el('p', 'no-results', '这个会话还没有消息。'));
      messageCursor = result.nextCursor || null;
      $('t3-history-older').hidden = !messageCursor;
      history.replaceState(null, '', location.pathname + location.search + '#t3-history/' + encodeURIComponent(id));
      status();
    } catch (error) {
      if (selection === currentSelection) displayError(error, currentGeneration);
    } finally {
      if (selection === currentSelection) $('t3-history-older').disabled = false;
    }
  }

  async function list(append = false) {
    const currentGeneration = generation;
    $('t3-history-more').disabled = true;
    status('正在读取…');
    try {
      const result = await request(append && listCursor ? '?cursor=' + encodeURIComponent(listCursor) : '');
      if (generation !== currentGeneration || !dialog.open) return;
      if (!append) $('t3-history-list').replaceChildren();
      for (const thread of result.threads || []) {
        const button = action('', () => read(thread.id), 'thread-button');
        button.dataset.t3Thread = thread.id;
        button.append(el('span', 'name', thread.title || '未命名会话'), el('span', 'history-project', thread.project || '项目'));
        if (thread.archived) button.append(el('span', 'history-project', '已归档'));
        $('t3-history-list').append(button);
      }
      if (!$('t3-history-list').childElementCount) $('t3-history-list').append(el('p', 'no-results', 'T3Code 当前没有会话。'));
      listCursor = result.nextCursor || null;
      $('t3-history-more').hidden = !listCursor;
      status();
      if (!append && location.hash.startsWith('#t3-history/')) {
        const id = decodeURIComponent(location.hash.slice('#t3-history/'.length));
        if (id) await read(id);
      }
    } catch (error) {
      displayError(error, currentGeneration);
    } finally {
      if (generation === currentGeneration) $('t3-history-more').disabled = false;
    }
  }

  async function open(updateRoute = true) {
    if (!online || dialog.open) return;
    clear();
    if (!location.hash.startsWith('#t3-history')) previousHash = location.hash;
    if (updateRoute) history.pushState(null, '', location.pathname + location.search + '#t3-history');
    dialog.showModal();
    await list();
  }

  entry.addEventListener('click', () => open());
  $('close-t3-history').addEventListener('click', () => dialog.close());
  $('t3-history-more').addEventListener('click', () => list(true));
  $('t3-history-older').addEventListener('click', () => read(selected, true));
  dialog.addEventListener('close', () => {
    clear();
    if (!restoring) returnToECC();
  });
  window.addEventListener('hashchange', () => {
    if (location.hash.startsWith('#t3-history')) {
      if (online) open(false);
      else check();
    } else if (dialog.open) {
      restoring = true;
      dialog.close();
      restoring = false;
    }
  });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) check(); });
  let timer = setInterval(check, 10_000);
  window.addEventListener('pagehide', () => { clearInterval(timer); timer = null; });
  window.addEventListener('pageshow', () => {
    if (!timer) timer = setInterval(check, 10_000);
    check();
  });
  check();
}
