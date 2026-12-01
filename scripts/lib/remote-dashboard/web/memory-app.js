const $ = id => document.getElementById(id);
const state = { csrf: '', roots: {}, active: null, kinds: {}, scopes: {} };
const el = (tag, text, className) => {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
};
const option = (id, name) => {
  const item = el('option', name);
  item.value = id;
  return item;
};
const csv = value =>
  value
    .split(',')
    .map(part => part.trim())
    .filter(Boolean);
const scopes = () => [...document.querySelectorAll('[name=scope]:checked')].map(input => input.value);
const query = (values = {}) => {
  const params = new URLSearchParams({ projectId: $('project').value, ...values });
  for (const scope of scopes()) params.append('scope', scope);
  return params.toString();
};
function notice(message, error = false) {
  $('notice').hidden = !message;
  $('notice').textContent = message;
  $('notice').className = error ? 'error' : 'success';
}
const run = action => async event => {
  try {
    await action(event);
  } catch (error) {
    notice(error.message, true);
  }
};
async function api(route, body) {
  const response = await fetch(route, {
    credentials: 'same-origin',
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? { Accept: 'application/json' } : { 'Content-Type': 'application/json', 'X-ECC-CSRF': state.csrf },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  if (response.status === 401) {
    location.assign('/login');
    throw new Error('请重新登录。');
  }
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || '记忆操作失败，请重试。');
  return data;
}
function requireScopes() {
  const selected = scopes();
  if (!selected.length) throw new Error('请至少选择一个记忆范围。');
  return selected;
}
function sourceLine(label, value) {
  const item = el('div', undefined, 'metadata-row');
  item.append(el('dt', label), el('dd', value || '—'));
  return item;
}
function renderRoots(roots) {
  $('roots').replaceChildren(
    ...Object.entries(roots).map(([scope, root]) => {
      const line = el('div', undefined, 'root-row');
      line.append(el('span', state.scopes[scope]), el('code', root.path), el('span', root.exists ? '目录已存在' : '尚未创建', 'muted'));
      return line;
    })
  );
}
async function bootstrap() {
  const selected = $('project').value;
  const data = await api('/api/memory/bootstrap' + (selected ? '?projectId=' + encodeURIComponent(selected) : ''));
  state.csrf = data.csrf;
  state.roots = data.roots;
  state.kinds = Object.fromEntries(data.kinds.map(kind => [kind.id, kind.name]));
  state.scopes = Object.fromEntries(data.scopes.map(scope => [scope.id, scope.name]));
  if (!$('project').options.length) {
    $('project').replaceChildren(...data.projects.map(project => option(project.id, project.name)));
    $('project').value = data.projectId;
    $('kind').append(...data.kinds.map(kind => option(kind.id, kind.name)));
    $('write-kind').replaceChildren(...data.kinds.map(kind => option(kind.id, kind.name)));
    $('write-kind').value = 'note';
  }
  renderRoots(data.roots);
}
function diagnostics(result) {
  const area = $('diagnostics');
  area.replaceChildren();
  area.hidden = false;
  area.append(el('h3', result.ok === undefined ? '检索状态' : result.ok ? '检查通过' : '检查发现问题'));
  const counts = [
    ['记忆条目', result.memoryCount],
    ['无效文件', result.invalidFileCount],
    ['重复编号', result.duplicateIdCount],
    ['关联缺失', result.brokenLinkCount],
    ['跳过的链接文件', result.skippedSymlinkCount]
  ].filter(([, value]) => value !== undefined);
  area.append(el('p', counts.map(([name, value]) => name + ' ' + value).join(' · ')));
  if (result.truncated) area.append(el('p', '本次扫描达到上限，请缩小范围后再次检查。', 'error'));
  const details = [...(result.invalidFiles || []), ...(result.duplicateIds || []), ...(result.brokenLinks || []), ...(result.skippedSymlinks || [])];
  if (details.length) area.append(el('pre', JSON.stringify(details, null, 2)));
}
async function search() {
  requireScopes();
  const selectedProject = $('project').value;
  const result = await api(
    '/api/memory/search?' +
      query({ q: $('query').value, kind: $('kind').value, targetHarness: $('target').value, limit: $('limit').value })
        .replace(/&kind=(?=&|$)/, '')
        .replace(/&targetHarness=(?=&|$)/, '')
  );
  if (selectedProject !== $('project').value) return;
  $('result-count').textContent = result.results.length + ' 条';
  const entries = result.results.map(({ memory, excerpt }) => {
    const button = el('button', undefined, 'memory-card');
    button.type = 'button';
    button.append(
      el('span', state.scopes[memory.scope] + ' · ' + state.kinds[memory.kind], 'muted'),
      el('h3', memory.title),
      el('p', excerpt),
      el('span', '待核对 · ' + new Date(memory.updatedAt).toLocaleString('zh-CN'), 'card-footer')
    );
    button.addEventListener(
      'click',
      run(() => read(memory.id, memory.scope))
    );
    return button;
  });
  $('results').replaceChildren(...(entries.length ? entries : [el('p', '没有找到符合条件的记忆。', 'empty')]));
  const report = result.diagnostics;
  if (report.invalidFileCount || report.skippedSymlinkCount || report.truncated) diagnostics(report);
  else $('diagnostics').hidden = true;
}
async function read(id, scope) {
  const params = new URLSearchParams({ projectId: $('project').value, id });
  for (const selectedScope of new Set([...scopes(), scope])) params.append('scope', selectedScope);
  const selectedProject = $('project').value;
  const result = await api('/api/memory/read?' + params);
  if (selectedProject !== $('project').value) return;
  state.active = result;
  const memory = result.memory;
  const heading = el('div', undefined, 'detail-heading');
  const actions = el('div', undefined, 'toolbar');
  const download = el('button', '下载原文');
  download.type = 'button';
  download.addEventListener('click', () => {
    const link = el('a');
    link.href = URL.createObjectURL(new Blob([result.document], { type: 'text/markdown;charset=utf-8' }));
    link.download = memory.id + '.md';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  });
  const handoff = el('button', '以此条目交接');
  handoff.type = 'button';
  handoff.addEventListener('click', () => openWrite(result));
  actions.append(download, handoff);
  heading.append(el('h2', memory.title), actions);
  const meta = el('dl', undefined, 'metadata');
  meta.append(
    sourceLine('编号', memory.id),
    sourceLine('范围', state.scopes[memory.scope]),
    sourceLine('类型', state.kinds[memory.kind]),
    sourceLine('状态', memory.status === 'active' ? '使用中 · 待核对' : memory.status + ' · 待核对'),
    sourceLine('来源工具', memory.sourceHarness),
    sourceLine('接收工具', memory.targetHarnesses.join(', ')),
    sourceLine('来源文件', result.sourcePath),
    sourceLine('标签', memory.tags.join(', ')),
    sourceLine('创建时间', memory.createdAt)
  );
  const article = $('memory-detail');
  article.replaceChildren(heading, meta, el('pre', memory.body, 'memory-body'));
  for (const [label, ids] of [
    ['关联记忆', memory.links],
    ['引用这条记忆', result.backlinks.map(link => link.id)]
  ]) {
    if (!ids.length) continue;
    const section = el('section', undefined, 'related');
    section.append(el('h3', label));
    for (const linked of ids) {
      const button = el('button', linked);
      button.type = 'button';
      button.addEventListener(
        'click',
        run(() => read(linked, scope))
      );
      section.append(button);
    }
    article.append(section);
  }
}
function openWrite(existing) {
  $('write-form').reset();
  $('write-kind').value = 'note';
  if (existing) {
    $('write-operation').value = 'handoff';
    $('write-title').value = '交接：' + existing.memory.title;
    $('write-body').value = existing.memory.body;
    $('write-scope').value = existing.memory.scope;
    $('write-links').value = existing.memory.id;
    $('write-source').value = existing.memory.sourceHarness;
  }
  $('write-kind').disabled = Boolean(existing);
  $('write-dialog').showModal();
}
async function write(event) {
  event.preventDefault();
  const projectId = $('project').value;
  const operation = $('write-operation').value;
  const body = {
    projectId,
    scope: $('write-scope').value,
    kind: $('write-kind').value,
    title: $('write-title').value,
    body: $('write-body').value,
    sourceHarness: $('write-source').value || undefined,
    targetHarnesses: csv($('write-targets').value),
    tags: csv($('write-tags').value),
    links: csv($('write-links').value)
  };
  if (new TextEncoder().encode(body.body).length > 64 * 1024) throw new Error('记忆正文最多支持 64 KiB。');
  if (!body.targetHarnesses.length) delete body.targetHarnesses;
  $('save-memory').disabled = true;
  try {
    const result = await api('/api/memory/' + operation, body);
    $('write-dialog').close();
    if ($('project').value === projectId) {
      await bootstrap();
      await search();
      await read(result.memory.id, result.memory.scope);
    }
    notice('记忆已保存，来源文件为 ' + result.sourcePath + '。');
  } finally {
    $('save-memory').disabled = false;
  }
}
$('search').addEventListener('click', run(search));
$('query').addEventListener(
  'keydown',
  run(async event => {
    if (event.key === 'Enter') await search();
  })
);
$('project').addEventListener(
  'change',
  run(async () => {
    state.active = null;
    $('memory-detail').replaceChildren(el('p', '请选择一条记忆。', 'empty'));
    await bootstrap();
    await search();
  })
);
$('new-memory').addEventListener('click', () => openWrite());
$('cancel-write').addEventListener('click', () => $('write-dialog').close());
$('write-form').addEventListener('submit', run(write));
$('write-operation').addEventListener('change', () => {
  $('write-kind').disabled = $('write-operation').value === 'handoff';
});
$('initialize').addEventListener(
  'click',
  run(async () => {
    await api('/api/memory/init', { projectId: $('project').value, scopes: requireScopes() });
    await bootstrap();
    notice('所选记忆范围已经初始化。');
  })
);
$('doctor').addEventListener(
  'click',
  run(async () => diagnostics(await api('/api/memory/doctor', { projectId: $('project').value, scopes: requireScopes() })))
);
bootstrap()
  .then(search)
  .catch(error => notice(error.message, true));
