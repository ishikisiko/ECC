import { action, el, printable, renderTimeline } from './render.js';
import { renderApprovals } from './approvals.js';
import { setupT3History } from './t3-history.js';

const $ = id => document.getElementById(id);
const conversationPath = location.pathname === '/classic-sessions' ? '/classic-sessions' : '/sessions';
const state = {
  csrf: '',
  projects: [],
  models: [],
  threads: [],
  selected: null,
  snapshot: null,
  turns: [],
  nextCursor: null,
  source: null,
  attachments: [],
  skills: [],
  selectedSkills: new Set(),
  sendId: null,
  sending: false,
  loading: false,
  connection: 'offline',
  selectionGeneration: 0,
  completeHistory: new Set()
};
const effortLabels = { none: '无', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '很高', max: '最高', ultra: '极高' };
const draftKey = id => `ecc-draft-${id}`;
const draftMetaKey = id => `ecc-draft-request-${id}`;
let textDialogResolve;
let branchGeneration = 0;

function notice(message = '') {
  $('notice').textContent = message;
  $('notice').hidden = !message;
}

function connection(value, message) {
  state.connection = value;
  $('connection').textContent = message || (value === 'ready' ? '已连接' : value === 'connecting' ? '正在重连' : '连接已断开');
  $('connection').className = `connection ${value}`;
}

async function api(path, body) {
  const response = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    credentials: 'same-origin',
    headers: body === undefined ? { Accept: 'application/json' } : { 'Content-Type': 'application/json', 'X-ECC-CSRF': state.csrf, Accept: 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  if (response.status === 401) {
    state.source?.close();
    window.location.assign(conversationPath + location.hash);
    throw new Error('登录已过期，正在返回登录页面。');
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error?.message || data.error || data.message || `请求失败（${response.status}）`);
  return data;
}

function threadPath(suffix = '', id = state.selected) {
  if (!id) throw new Error('请先选择会话。');
  return `/api/remote/threads/${encodeURIComponent(id)}${suffix}`;
}

function run(handler) {
  return async event => {
    try {
      await handler(event);
    } catch (error) {
      notice(error.message || '操作失败，请重试。');
    }
  };
}

function option(value, text) {
  const node = el('option', '', text);
  node.value = value;
  return node;
}

function modelOptions(select, selected) {
  select.replaceChildren(option('', '使用默认模型'));
  for (const model of state.models) select.append(option(model.model || model.id, model.displayName || model.model || model.id));
  if (selected && ![...select.options].some(item => item.value === selected)) select.append(option(selected, selected));
  select.value = selected || '';
}

function effortOptions(modelSelect, select, selected) {
  const model = state.models.find(item => item.model === modelSelect.value || item.id === modelSelect.value) || state.models.find(item => item.isDefault);
  select.replaceChildren(option('', '使用默认强度'));
  for (const item of model?.supportedReasoningEfforts || []) {
    const effort = typeof item === 'string' ? item : item.reasoningEffort;
    if (effort) select.append(option(effort, effortLabels[effort] || effort));
  }
  if (selected && ![...select.options].some(item => item.value === selected)) select.append(option(selected, effortLabels[selected] || selected));
  select.value = selected || '';
}

function projectName(id) {
  return state.projects.find(project => project.id === id)?.name || '项目';
}

function dateLabel(value) {
  const date = new Date(typeof value === 'number' && value < 100000000000 ? value * 1000 : value);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
}

function workspaceLabel(thread) {
  return thread.baseBranch ? `工作树（起点 ${thread.baseBranch}）` : '独立工作树';
}

function renderThreads() {
  const projectId = $('project-filter').value;
  const query = $('thread-search').value.trim().toLocaleLowerCase();
  const archived = $('show-archived').checked;
  const threads = state.threads.filter(thread =>
    Boolean(thread.archived) === archived && (!projectId || thread.projectId === projectId) &&
    `${thread.name || ''} ${thread.preview || ''} ${projectName(thread.projectId)}`.toLocaleLowerCase().includes(query)
  ).sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || Number(b.updatedAt || b.createdAt) - Number(a.updatedAt || a.createdAt));
  const fragment = document.createDocumentFragment();
  const groups = new Map();
  for (const thread of threads) {
    const key = thread.pinned ? 'pinned:' : thread.projectId;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(thread);
  }
  for (const [key, group] of groups) {
    const section = el('section', 'thread-group');
    const title = el('h2', 'thread-group-heading', key === 'pinned:' ? '置顶' : projectName(key));
    title.append(el('span', '', String(group.length)));
    section.append(title);
    for (const thread of group) {
      const button = action('', run(() => selectThread(thread.id)), `thread-button${thread.id === state.selected ? ' selected' : ''}`);
      button.dataset.threadId = thread.id;
      button.setAttribute('aria-current', thread.id === state.selected ? 'page' : 'false');
      const name = el('span', 'name', thread.name || thread.preview || '未命名会话');
      if (thread.active) {
        const dot = el('span', 'thread-running');
        dot.setAttribute('aria-label', '正在运行');
        name.prepend(dot);
      }
      button.append(name);
      const meta = el('span', 'meta');
      meta.append(el('span', 'project-name', thread.workspace === 'worktree' ? workspaceLabel(thread) : projectName(thread.projectId)), el('time', '', dateLabel(thread.updatedAt || thread.createdAt)));
      button.append(meta);
      section.append(button);
    }
    fragment.append(section);
  }
  if (!threads.length) fragment.append(el('p', 'no-results', query ? '没有找到匹配的会话。' : archived ? '这里没有已归档的会话。' : '还没有会话，可以从上方新建。'));
  $('thread-list').replaceChildren(fragment);
  $('thread-count').textContent = threads.length;
}

function upsertThread(thread) {
  if (!thread) return;
  state.threads = [thread, ...state.threads.filter(item => item.id !== thread.id)];
  renderThreads();
}

function mergeTurns(turns, incoming) {
  const byId = new Map(turns.map(turn => [turn.id, turn]));
  for (const turn of incoming || []) byId.set(turn.id, turn);
  return [...byId.values()];
}

function renderQueue(queue) {
  $('queue-section').hidden = !queue.length;
  const fragment = document.createDocumentFragment();
  for (const item of queue) {
    const row = el('div', `queue-item ${item.state === 'failed' || item.state === 'uncertain' ? 'failed' : ''}`);
    row.append(el('p', '', item.text || '附件消息'));
    const names = { queued: '等待发送', sending: '正在发送', failed: '发送失败', uncertain: '发送结果待确认', sent: '已发送' };
    row.append(el('span', 'queue-state', names[item.state] || item.state));
    if (item.error) row.title = printable(item.error);
    if (item.state === 'failed' || item.state === 'uncertain')
      row.append(
        action(
          '重新发送',
          run(async () => {
            if (item.state === 'uncertain' && !window.confirm('上次请求可能已经执行。请核对记录后确认重新发送。')) return;
            await api(threadPath('/queue/retry'), { id: item.id });
            await refreshCurrent();
          })
        )
      );
    if (item.state === 'queued' || item.state === 'failed' || item.state === 'uncertain')
      row.append(
        action(
          '移除',
          run(async () => {
            await api(threadPath('/queue/cancel'), { id: item.id });
            await refreshCurrent();
          })
        )
      );
    fragment.append(row);
  }
  $('queue-list').replaceChildren(fragment);
}

function activeTurn(snapshot) {
  return Boolean(snapshot?.activeTurn);
}

function applySnapshot(snapshot, full = true) {
  if (!snapshot || snapshot.thread?.id !== state.selected) return;
  const scroll = $('timeline-scroll');
  const wasAtBottom = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 110;
  state.snapshot = { ...state.snapshot, ...snapshot };
  state.turns = full ? mergeTurns(state.turns, snapshot.turns || []) : mergeTurns(state.turns, snapshot.liveTurns || []);
  if (full) {
    const persisted = new Set((snapshot.turns || []).filter(turn => turn.status !== 'inProgress').map(turn => turn.id));
    for (const id of persisted) state.completeHistory.add(id);
    state.turns = mergeTurns(state.turns, (snapshot.liveTurns || []).filter(turn => !persisted.has(turn.id)));
  }
  if (full && Object.hasOwn(snapshot, 'nextCursor')) state.nextCursor = snapshot.nextCursor;
  upsertThread({ ...snapshot.thread, active: activeTurn(state.snapshot) });
  $('thread-title').textContent = snapshot.thread.name || snapshot.thread.preview || '未命名会话';
  $('thread-project').textContent = [projectName(snapshot.thread.projectId), snapshot.thread.workspace === 'worktree' ? workspaceLabel(snapshot.thread) : '项目原目录'].join(' · ');
  $('working-directory').textContent = [snapshot.thread.branch, snapshot.thread.workingDir].filter(Boolean).join(' · ');
  $('pin').textContent = snapshot.thread.pinned ? '取消置顶' : '置顶会话';
  $('pin').setAttribute('aria-pressed', String(Boolean(snapshot.thread.pinned)));
  $('archive').textContent = snapshot.thread.archived ? '恢复归档会话' : '归档会话';
  $('message').disabled = Boolean(snapshot.thread.archived);
  $('send').disabled = state.sending || Boolean(snapshot.thread.archived);
  $('sandbox-label').textContent = snapshot.thread.sandbox === 'read-only' ? '当前权限为只读分析。' : '当前允许修改项目文件。';
  if (document.activeElement !== $('model') && document.activeElement !== $('effort') && document.activeElement !== $('mode')) {
    modelOptions($('model'), snapshot.thread.model);
    effortOptions($('model'), $('effort'), snapshot.thread.effort);
    $('mode').value = snapshot.thread.mode || 'default';
    if (document.activeElement !== $('sandbox')) $('sandbox').value = snapshot.thread.sandbox || 'workspace-write';
  }
  renderTimeline($('timeline'), state.turns);
  const busy = activeTurn(state.snapshot);
  $('working').hidden = !busy;
  $('interrupt').hidden = !busy;
  $('older-history').hidden = !state.nextCursor;
  renderApprovals($('approval-list'), state.snapshot.requests || [], submitApproval);
  renderQueue(state.snapshot.queue || []);
  $('diff').textContent = printable(state.snapshot.diff) || '当前没有改动记录。';
  if (document.activeElement !== $('goal-objective')) $('goal-objective').value = state.snapshot.goal?.objective || '';
  const goal = state.snapshot.goal;
  $('goal-pause').hidden = !goal || goal.status === 'complete';
  $('goal-pause').textContent = goal?.status === 'paused' ? '继续目标' : '暂停目标';
  $('goal-status').textContent = goal
    ? `${{ active: '正在推进', paused: '已暂停', complete: '已完成', blocked: '等待处理' }[goal.status] || goal.status || ''}${goal.tokensUsed ? ` · 已使用 ${goal.tokensUsed.toLocaleString()} token` : ''}`
    : '';
  if (wasAtBottom) scroll.scrollTop = scroll.scrollHeight;
  const completed = (snapshot.liveTurns || []).find(turn => turn.status !== 'inProgress' && !state.completeHistory.has(turn.id));
  if (!full && completed) {
    state.completeHistory.add(completed.id);
    refreshCurrent().catch(error => { state.completeHistory.delete(completed.id); notice(error.message); });
  }
}

function subscribe(id, generation) {
  state.source?.close();
  const source = new EventSource(threadPath('/events', id));
  state.source = source;
  const receive = full => event => {
    if (generation !== state.selectionGeneration) return;
    try {
      applySnapshot(JSON.parse(event.data), full);
      connection('ready');
    } catch (error) {
      notice(`会话更新读取失败。${error.message}`);
    }
  };
  source.addEventListener('snapshot', receive(true));
  source.addEventListener('update', receive(false));
  source.addEventListener('offline', event => {
    if (generation !== state.selectionGeneration) return;
    connection('offline');
    try {
      notice(JSON.parse(event.data).message || 'Codex 连接已断开，正在等待恢复。');
    } catch {
      notice('Codex 连接已断开，正在等待恢复。');
    }
  });
  source.onopen = () => {
    if (generation === state.selectionGeneration) connection('ready');
  };
  source.onerror = () => {
    if (generation !== state.selectionGeneration) return;
    connection('connecting');
    api('/api/remote/bootstrap')
      .then(data => {
        state.csrf = data.csrf;
      })
      .catch(error => notice(error.message));
  };
}

async function selectThread(id) {
  if (state.selected === id && state.snapshot) return;
  saveDraft();
  state.source?.close();
  state.selected = id;
  state.snapshot = null;
  state.turns = [];
  state.completeHistory.clear();
  state.nextCursor = null;
  state.attachments = [];
  state.sendId = null;
  state.selectedSkills = new Set();
  state.selectionGeneration += 1;
  const generation = state.selectionGeneration;
  history.replaceState(null, '', conversationPath + '#' + encodeURIComponent(id));
  showSidebar(false);
  try {
    $('message').value = localStorage.getItem(draftKey(id)) || '';
    const meta = JSON.parse(localStorage.getItem(draftMetaKey(id)) || 'null');
    if (meta?.text === $('message').value) state.sendId = meta.id || null;
  } catch {
    $('message').value = '';
  }
  $('empty-state').hidden = true;
  $('conversation').hidden = false;
  $('timeline').replaceChildren();
  $('approval-list').replaceChildren();
  delete $('approval-list').dataset.signature;
  $('queue-section').hidden = true;
  $('skill-selection').hidden = true;
  renderAttachments();
  renderThreads();
  connection('connecting', '正在读取');
  const snapshot = await api(threadPath('', id));
  if (generation !== state.selectionGeneration) return;
  applySnapshot(snapshot);
  $('timeline-scroll').scrollTop = $('timeline-scroll').scrollHeight;
  subscribe(id, generation);
}

async function refreshCurrent() {
  const id = state.selected;
  const snapshot = await api(threadPath('', id));
  if (id === state.selected) applySnapshot(snapshot);
}

function saveDraft() {
  if (!state.selected) return;
  const value = $('message').value;
  try {
    if (value) localStorage.setItem(draftKey(state.selected), value);
    else localStorage.removeItem(draftKey(state.selected));
    if (value && state.sendId) localStorage.setItem(draftMetaKey(state.selected), JSON.stringify({ text: value, id: state.sendId }));
    else localStorage.removeItem(draftMetaKey(state.selected));
  } catch {
    /* Sending remains available when browser storage is full. */
  }
}

function renderAttachments() {
  $('attachment-list').replaceChildren(
    ...state.attachments.map((attachment, index) => {
      const chip = el('div', 'attachment-chip');
      chip.append(
        el('span', '', attachment.name),
        action('×', () => {
          state.attachments = state.attachments.filter((_, itemIndex) => itemIndex !== index);
          state.sendId = null;
          renderAttachments();
        })
      );
      chip.lastChild.setAttribute('aria-label', `移除附件 ${attachment.name}`);
      return chip;
    })
  );
}

async function addFiles(files) {
  const all = [...files];
  if (state.attachments.length + all.length > 4) throw new Error('每条消息最多添加 4 个附件。');
  let total = state.attachments.reduce((sum, attachment) => sum + attachment.size, 0);
  for (const file of all) {
    if (file.size > 5 * 1024 * 1024) throw new Error(`附件「${file.name}」超过 5 MiB。`);
    total += file.size;
  }
  if (total > 10 * 1024 * 1024) throw new Error('附件总大小超过 10 MiB。');
  const additions = await Promise.all(
    all.map(
      file =>
        new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onerror = () => reject(new Error(`无法读取附件「${file.name}」。`));
          reader.onload = () => resolve({ name: file.name, mime: file.type || 'application/octet-stream', data: String(reader.result).split(',')[1], size: file.size });
          reader.readAsDataURL(file);
        })
    )
  );
  state.attachments = [...state.attachments, ...additions];
  state.sendId = null;
  renderAttachments();
}

async function sendMessage(event) {
  event.preventDefault();
  if (state.sending) return;
  const text = $('message').value.trim();
  if (!text && !state.attachments.length && !state.selectedSkills.size) return;
  const id = state.selected;
  state.sendId ||= crypto.randomUUID();
  saveDraft();
  state.sending = true;
  $('message').readOnly = true;
  $('send').disabled = true;
  $('send').textContent = '发送中';
  const body = {
    id: state.sendId,
    text,
    delivery: $('delivery').value,
    model: $('model').value || undefined,
    effort: $('effort').value || undefined,
    mode: $('mode').value,
    attachments: state.attachments.map(({ name, mime, data }) => ({ name, mime, data })),
    skills: [...state.selectedSkills]
  };
  try {
    await api(threadPath('/message', id), body);
    if (id === state.selected) {
      $('message').value = '';
      state.attachments = [];
      state.selectedSkills.clear();
      state.sendId = null;
      saveDraft();
      renderAttachments();
      renderSkills();
      notice();
      await refreshCurrent();
      $('timeline-scroll').scrollTop = $('timeline-scroll').scrollHeight;
    }
  } finally {
    state.sending = false;
    $('message').readOnly = false;
    $('send').disabled = Boolean(state.snapshot?.thread?.archived);
    $('send').textContent = '发送';
  }
}

async function submitApproval(body, card) {
  const buttons = [...card.querySelectorAll('button')];
  buttons.forEach(button => {
    button.disabled = true;
  });
  try {
    await api(threadPath('/approval'), body);
    await refreshCurrent();
    notice();
  } catch (error) {
    notice(error.message);
    buttons.forEach(button => {
      button.disabled = false;
    });
  }
}

function askText(title, prompt, value = '') {
  $('text-title').textContent = title;
  $('text-prompt').textContent = prompt;
  $('text-value').value = value;
  $('text-dialog').showModal();
  $('text-value').focus();
  return new Promise(resolve => {
    textDialogResolve = resolve;
  });
}


function renderSkills() {
  const panel = $('skill-selection');
  panel.replaceChildren();
  for (const skill of state.skills) {
    const label = el('label', 'check');
    const checkbox = el('input');
    checkbox.type = 'checkbox';
    checkbox.checked = state.selectedSkills.has(skill.name);
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) state.selectedSkills.add(skill.name);
      else state.selectedSkills.delete(skill.name);
      state.sendId = null;
    });
    const description = el('span', '', skill.name);
    if (skill.description) description.append(el('small', '', ` · ${skill.description}`));
    label.append(checkbox, description);
    panel.append(label);
  }
  if (!state.skills.length) panel.append(el('p', 'muted', '当前项目没有可用的技能。'));
}

async function listFiles(path = '') {
  const projectId = state.snapshot?.thread?.projectId;
  if (!projectId) return;
  const result = await api(`/api/remote/projects/${encodeURIComponent(projectId)}/files?path=${encodeURIComponent(path)}&thread=${encodeURIComponent(state.selected)}`);
  const browser = $('file-browser');
  browser.replaceChildren(el('p', 'file-path', result.path || '/'));
  if (path)
    browser.append(
      action(
        '↑ 上级目录',
        run(() => listFiles(path.split('/').slice(0, -1).join('/'))),
        'file-entry'
      )
    );
  for (const entry of result.entries || [])
    browser.append(
      action(
        `${entry.kind === 'directory' ? '▸' : '·'} ${entry.name}`,
        run(async () => {
          if (entry.kind === 'directory') await listFiles(entry.path);
          else {
            const file = await api(`/api/remote/projects/${encodeURIComponent(projectId)}/file?path=${encodeURIComponent(entry.path)}&thread=${encodeURIComponent(state.selected)}`);
            $('file-title').textContent = file.path;
            $('file-content').textContent = `${file.text || ''}${file.truncated ? '\n\n文件较大，当前展示部分内容。' : ''}`;
            $('file-dialog').showModal();
          }
        }),
        'file-entry'
      )
    );
}

function showInspector(show) {
  $('inspector').hidden = !show;
  $('workspace').classList.toggle('show-inspector', show);
  $('details-toggle').setAttribute('aria-expanded', String(show));
  if (show) showSidebar(false);
  syncBackdrop();
}
function showSidebar(show) {
  $('workspace').classList.toggle('show-sidebar', show);
  $('open-sidebar').setAttribute('aria-expanded', String(show));
  syncBackdrop();
}
function syncBackdrop() {
  $('pane-backdrop').hidden = !($('workspace').classList.contains('show-sidebar') || !$('inspector').hidden);
}
function setTheme(theme) {
  document.documentElement.dataset.theme = theme;
  $('theme-toggle').textContent = theme === 'light' ? '切换为深色' : '切换为浅色';
  try { localStorage.setItem('ecc-theme', theme); } catch {}
}

async function saveSettings() {
  if (!state.selected) return;
  const result = await api(threadPath('/settings'), { model: $('model').value || undefined, effort: $('effort').value || undefined, mode: $('mode').value, sandbox: $('sandbox').value });
  if (result.thread) upsertThread(result.thread);
}

async function bootstrap() {
  const data = await api('/api/remote/bootstrap');
  state.csrf = data.csrf;
  state.projects = data.projects || [];
  state.models = data.models || [];
  state.threads = data.threads || [];
  const filter = $('project-filter').value;
  $('project-filter').replaceChildren(option('', '全部项目'), ...state.projects.map(project => option(project.id, project.name)));
  $('project-filter').value = filter;
  $('new-project').replaceChildren(...state.projects.map(project => option(project.id, project.name)));
  modelOptions($('new-model'));
  effortOptions($('new-model'), $('new-effort'));
  renderThreads();
  connection(data.engine === 'ready' ? 'ready' : 'offline');
  const id = decodeURIComponent(location.hash.slice(1));
  if (id && state.threads.some(thread => thread.id === id) && id !== state.selected) await selectThread(id);
}

function showWorkspaceOptions() {
  const worktree = $('new-workspace').value === 'worktree';
  $('base-branch-field').hidden = !worktree;
  $('new-base-branch').required = worktree;
}

async function loadBranches() {
  const generation = ++branchGeneration;
  const projectId = $('new-project').value;
  const worktreeOption = $('new-workspace').querySelector('[value="worktree"]');
  worktreeOption.disabled = true;
  $('create-thread').disabled = $('new-workspace').value === 'worktree';
  $('new-base-branch').replaceChildren();
  $('workspace-status').textContent = '正在检查项目分支…';
  try {
    const result = await api(`/api/remote/projects/${encodeURIComponent(projectId)}/branches`);
    if (generation !== branchGeneration) return;
    worktreeOption.disabled = !result.available;
    $('new-base-branch').replaceChildren(...(result.branches || []).map(branch => option(branch, branch)));
    if (result.current) $('new-base-branch').value = result.current;
    if (!result.available) $('new-workspace').value = 'project';
    $('workspace-status').textContent = result.available ? '' : '此项目当前可使用项目原目录。';
    showWorkspaceOptions();
  } catch (error) {
    if (generation !== branchGeneration) return;
    $('new-workspace').value = 'project';
    $('workspace-status').textContent = error.message;
    showWorkspaceOptions();
  } finally {
    if (generation === branchGeneration) $('create-thread').disabled = false;
  }
}

function setupEvents() {
  for (const id of ['new-thread', 'empty-new-thread'])
    $(id).addEventListener('click', () => {
      if ($('project-filter').value) $('new-project').value = $('project-filter').value;
      $('new-dialog').showModal();
      loadBranches();
    });
  $('new-project').addEventListener('change', loadBranches);
  $('new-workspace').addEventListener('change', showWorkspaceOptions);
  $('cancel-new').addEventListener('click', () => $('new-dialog').close());
  $('new-form').addEventListener(
    'submit',
    run(async event => {
      event.preventDefault();
      $('create-thread').disabled = true;
      try {
        const result = await api('/api/remote/threads', {
          projectId: $('new-project').value,
          name: $('new-name').value.trim() || undefined,
          model: $('new-model').value || undefined,
          effort: $('new-effort').value || undefined,
          sandbox: $('new-sandbox').value,
          mode: $('new-mode').value,
          workspace: $('new-workspace').value,
          baseBranch: $('new-workspace').value === 'worktree' ? $('new-base-branch').value : undefined
        });
        upsertThread(result.thread);
        $('new-dialog').close();
        $('new-name').value = '';
        await selectThread(result.thread.id);
      } finally {
        $('create-thread').disabled = false;
      }
    })
  );
  for (const id of ['project-filter', 'show-archived']) $(id).addEventListener('change', renderThreads);
  $('thread-search').addEventListener('input', renderThreads);
  $('refresh-threads').addEventListener('click', run(bootstrap));
  $('open-sidebar').addEventListener('click', () => showSidebar(true));
  $('close-sidebar').addEventListener('click', () => showSidebar(false));
  $('pane-backdrop').addEventListener('click', () => { showSidebar(false); showInspector(false); });
  $('theme-toggle').addEventListener('click', () => setTheme(document.documentElement.dataset.theme === 'light' ? 'dark' : 'light'));
  window.addEventListener('keydown', event => {
    if (document.querySelector('dialog[open]')) return;
    if (event.key === 'Escape') { showSidebar(false); showInspector(false); return; }
    const panel = matchMedia('(max-width: 760px)').matches && $('workspace').classList.contains('show-sidebar')
      ? $('sidebar') : matchMedia('(max-width: 1150px)').matches && !$('inspector').hidden ? $('inspector') : null;
    if (event.key !== 'Tab' || !panel) return;
    const targets = [...panel.querySelectorAll('button, a[href], input, select, textarea')].filter(node => !node.disabled && node.getClientRects().length);
    const next = event.shiftKey ? targets.at(-1) : targets[0];
    if (!panel.contains(document.activeElement) || document.activeElement === (event.shiftKey ? targets[0] : targets.at(-1))) {
      event.preventDefault();
      next?.focus();
    }
  });
  $('details-toggle').addEventListener('click', () => showInspector($('inspector').hidden));
  $('close-inspector').addEventListener('click', () => showInspector(false));
  $('new-model').addEventListener('change', () => effortOptions($('new-model'), $('new-effort')));
  $('model').addEventListener(
    'change',
    run(async () => {
      effortOptions($('model'), $('effort'));
      await saveSettings();
    })
  );
  for (const id of ['effort', 'mode', 'sandbox']) $(id).addEventListener('change', run(saveSettings));
  $('composer').addEventListener('submit', run(sendMessage));
  $('message').addEventListener('input', () => {
    state.sendId = null;
    saveDraft();
  });
  $('message').addEventListener('keydown', event => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      $('composer').requestSubmit();
    }
  });
  $('attachments').addEventListener(
    'change',
    run(async event => {
      await addFiles(event.target.files);
      event.target.value = '';
    })
  );
  $('message').addEventListener(
    'paste',
    run(async event => {
      const files = [...(event.clipboardData?.files || [])];
      if (files.length) {
        event.preventDefault();
        await addFiles(files);
      }
    })
  );
  $('composer').addEventListener('dragover', event => {
    event.preventDefault();
    $('composer').classList.add('drag-over');
  });
  $('composer').addEventListener('dragleave', () => $('composer').classList.remove('drag-over'));
  $('composer').addEventListener(
    'drop',
    run(async event => {
      event.preventDefault();
      $('composer').classList.remove('drag-over');
      await addFiles(event.dataTransfer.files);
    })
  );
  $('interrupt').addEventListener(
    'click',
    run(async () => {
      await api(threadPath('/interrupt'), {});
      await refreshCurrent();
    })
  );
  $('skills-toggle').addEventListener(
    'click',
    run(async () => {
      $('skill-selection').hidden = !$('skill-selection').hidden;
      if ($('skill-selection').hidden) return;
      const projectId = state.snapshot.thread.projectId;
      const threadId = state.selected;
      const result = await api(`/api/remote/projects/${encodeURIComponent(projectId)}/skills?thread=${encodeURIComponent(threadId)}`);
      if (state.selected !== threadId) return;
      state.skills = result.skills || [];
      renderSkills();
    })
  );
  $('older-history').addEventListener(
    'click',
    run(async () => {
      const result = await api(threadPath(`/history?cursor=${encodeURIComponent(state.nextCursor)}`));
      const scroll = $('timeline-scroll');
      const previousHeight = scroll.scrollHeight;
      state.turns = mergeTurns(result.turns || [], state.turns);
      state.nextCursor = result.nextCursor;
      renderTimeline($('timeline'), state.turns);
      $('older-history').hidden = !state.nextCursor;
      scroll.scrollTop += scroll.scrollHeight - previousHeight;
    })
  );
  $('rename').addEventListener(
    'click',
    run(async () => {
      const name = await askText('重命名会话', '会话名称', state.snapshot?.thread?.name || '');
      if (!name?.trim()) return;
      await api(threadPath('/rename'), { name: name.trim() });
      await refreshCurrent();
    })
  );
  $('pin').addEventListener('click', run(async () => {
    const result = await api(threadPath('/pin'), { pinned: !state.snapshot?.thread?.pinned });
    if (result.thread) applySnapshot({ ...state.snapshot, thread: result.thread });
  }));
  $('archive').addEventListener(
    'click',
    run(async () => {
      await api(threadPath('/archive'), { archived: !state.snapshot.thread.archived });
      await refreshCurrent();
    })
  );
  $('export').addEventListener(
    'click',
    run(async () => {
      const turns = [...state.turns];
      let cursor = state.nextCursor;
      while (cursor) {
        const page = await api(threadPath(`/history?cursor=${encodeURIComponent(cursor)}`));
        turns.unshift(...(page.turns || []));
        cursor = page.nextCursor;
      }
      const record = { thread: state.snapshot.thread, turns, goal: state.snapshot.goal };
      const url = URL.createObjectURL(new Blob([JSON.stringify(record, null, 2)], { type: 'application/json' }));
      const link = el('a');
      link.href = url;
      link.download = `ecc-${state.selected}.json`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    })
  );
  $('goal-form').addEventListener(
    'submit',
    run(async event => {
      event.preventDefault();
      await api(threadPath('/goal'), { objective: $('goal-objective').value.trim() });
      await refreshCurrent();
    })
  );
  $('goal-clear').addEventListener(
    'click',
    run(async () => {
      await api(threadPath('/goal'), { clear: true });
      await refreshCurrent();
    })
  );
  $('goal-pause').addEventListener(
    'click',
    run(async () => {
      await api(threadPath('/goal'), { status: state.snapshot.goal.status === 'paused' ? 'active' : 'paused' });
      await refreshCurrent();
    })
  );
  $('browse-files').addEventListener(
    'click',
    run(() => listFiles())
  );
  $('git-diff').addEventListener('click', () => {
    $('file-title').textContent = '会话改动';
    $('file-content').textContent = printable(state.snapshot?.diff) || '当前没有改动记录。';
    $('file-dialog').showModal();
  });
  $('close-file').addEventListener('click', () => $('file-dialog').close());
  $('text-form').addEventListener('submit', event => {
    event.preventDefault();
    const resolve = textDialogResolve;
    textDialogResolve = null;
    $('text-dialog').close();
    resolve?.($('text-value').value);
  });
  $('cancel-text').addEventListener('click', () => $('text-dialog').close());
  $('text-dialog').addEventListener('close', () => {
    textDialogResolve?.(null);
    textDialogResolve = null;
  });
  $('logout').addEventListener(
    'click',
    run(async () => {
      saveDraft();
      await api('/logout', {});
      window.location.assign('/sessions');
    })
  );
  window.addEventListener('beforeunload', saveDraft);
  window.addEventListener(
    'hashchange',
    run(() => {
      const id = decodeURIComponent(location.hash.slice(1));
      if (id && !id.startsWith('t3-history')) return selectThread(id);
    })
  );
}

setupEvents();
setupT3History();
try { setTheme(localStorage.getItem('ecc-theme') === 'light' ? 'light' : 'dark'); } catch { setTheme('dark'); }
bootstrap().catch(error => {
  connection('offline');
  notice(error.message);
});
