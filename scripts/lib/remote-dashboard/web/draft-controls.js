// Adapted from T3 Code v0.1.12 (MIT), DraftHeroHeadline, BranchToolbar and threadTitle.
// https://github.com/pingdotgg/t3code/tree/ca81b7b97a1c4b91e5ac25768d0f6629f37732fd

function normalizedTitle(text) {
  return String(text || '').trim().replace(/\s+/gu, ' ').normalize('NFC');
}

export function deriveDraftTitle(text, attachments = []) {
  const prose = normalizedTitle(text);
  const image = attachments.some(item => item?.type === 'image' || item?.mime?.startsWith('image/'));
  const filename = normalizedTitle(attachments[0]?.name);
  const value = prose || (image ? '已附图片' : filename ? '文件 ' + filename : '新会话');
  if (value.length <= 150) return value;
  let shortened = '';
  for (const character of value) {
    if (shortened.length + character.length > 149) break;
    shortened += character;
  }
  return shortened + '…';
}

export function resolveDraftBaseBranch(refs, explicit) {
  const names = (refs.branches || []).filter(name => typeof name === 'string' && name);
  return [explicit, refs.defaultBranch, refs.current, names[0]].find(name => names.includes(name)) || null;
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(className, label, handler) {
  const node = element('button', className, label);
  node.type = 'button';
  node.addEventListener('click', handler);
  return node;
}

export function createDraftControls({ projectHost, workspaceHost, loadBranches, onChange }) {
  let projects = [];
  let draft = null;
  let refs = null;
  let pending = false;
  let error = '';
  let disabled = false;
  let generation = 0;
  let picker = null;
  let pickerKind = null;
  let pickerTrigger = null;
  let pickerList = null;
  let pickerQuery = '';
  let highlighted = -1;

  const projectButton = button('draft-project-trigger', '选择项目', () => open('project', projectButton));
  projectButton.dataset.draftProjectTrigger = '';
  projectButton.setAttribute('aria-label', '选择项目');
  const heading = element('h1', 'draft-project-heading');
  heading.append(element('span', 'draft-heading-prompt', '要在'), projectButton,
    element('span', 'draft-heading-prompt', '中做什么？'));
  projectHost.replaceChildren(heading);

  const workspaceButton = button('draft-context-trigger', '本地', () => open('workspace', workspaceButton));
  workspaceButton.dataset.draftWorkspaceTrigger = '';
  workspaceButton.setAttribute('aria-label', '选择工作区');
  const branchButton = button('draft-context-trigger draft-branch-trigger', '', () => {
    if (error) void refreshBranches();
    open('branch', branchButton);
  });
  branchButton.dataset.draftBranchTrigger = '';
  branchButton.setAttribute('aria-label', '选择起始分支');
  const workspaceStatus = element('span', 'draft-context-status');
  workspaceStatus.setAttribute('role', 'status');
  workspaceHost.classList.add('draft-context-strip');
  workspaceHost.replaceChildren(workspaceButton, branchButton, workspaceStatus);

  for (const trigger of [projectButton, workspaceButton, branchButton]) {
    trigger.setAttribute('aria-haspopup', 'dialog');
    trigger.setAttribute('aria-expanded', 'false');
    trigger.addEventListener('keydown', event => {
      if (event.key !== 'ArrowDown') return;
      event.preventDefault();
      trigger.click();
    });
  }

  function selection() {
    return {
      projectId: draft?.projectId || null,
      workspace: draft?.workspace || 'project',
      baseBranch: draft?.workspace === 'worktree' ? draft.baseBranch || null : null,
    };
  }

  function emit() {
    onChange?.(selection());
  }

  function render() {
    projectHost.hidden = !draft;
    workspaceHost.hidden = !draft;
    const project = projects.find(item => item.id === draft?.projectId);
    projectButton.textContent = project?.name || '选择项目';
    projectButton.title = project?.name || '选择项目';
    projectButton.disabled = disabled || !projects.length;
    workspaceButton.textContent = draft?.workspace === 'worktree' ? '新的工作树' : '本地';
    workspaceButton.disabled = disabled || !project;
    const worktree = draft?.workspace === 'worktree';
    branchButton.hidden = !worktree;
    branchButton.disabled = disabled || !project || pending;
    branchButton.textContent = pending ? '正在读取分支…' : error ? '重试加载分支' : draft?.baseBranch ? '起点 ' + draft.baseBranch : '选择起始分支';
    branchButton.title = draft?.baseBranch || '';
    workspaceStatus.textContent = error || (!worktree && refs?.current ? refs.current : '');
    workspaceStatus.classList.toggle('has-error', Boolean(error));
    if (picker) renderOptions();
  }

  async function refreshBranches() {
    const projectId = draft?.projectId;
    const currentGeneration = ++generation;
    refs = null;
    error = '';
    pending = Boolean(projectId);
    render();
    if (!projectId) return;
    try {
      const result = await loadBranches(projectId);
      if (generation !== currentGeneration || draft?.projectId !== projectId) return;
      refs = result;
      const baseBranch = resolveDraftBaseBranch(result, draft.baseBranch);
      draft = { ...draft, baseBranch, workspace: result.available ? draft.workspace : 'project' };
    } catch (failure) {
      if (generation !== currentGeneration || draft?.projectId !== projectId) return;
      error = failure?.message || '无法读取分支，请重试。';
    } finally {
      if (generation === currentGeneration && draft?.projectId === projectId) {
        pending = false;
        render();
        emit();
      }
    }
  }

  function options() {
    if (pickerKind === 'project') {
      return projects.map(item => ({ value: item.id, label: item.name, selected: item.id === draft?.projectId }));
    }
    if (pickerKind === 'workspace') return [
      { value: 'project', label: '本地', description: '使用项目当前目录', selected: draft?.workspace === 'project' },
      { value: 'worktree', label: '新的工作树', description: pending ? '正在检查 Git 仓库…' : '首次发送时从选定分支创建', selected: draft?.workspace === 'worktree', disabled: pending || !refs?.available },
    ];
    return (refs?.branches || []).map(name => ({ value: name, label: name, selected: name === draft?.baseBranch }));
  }

  function choose(item) {
    if (!draft || disabled || item.disabled) return;
    const kind = pickerKind;
    close();
    if (kind === 'project') {
      if (draft.projectId === item.value) return;
      draft = { projectId: item.value, workspace: draft.workspace, baseBranch: null };
      const projectChange = ++generation;
      refs = null;
      pending = false;
      error = '';
      render();
      emit();
      // The parent may remount this draft synchronously when the project changes.
      if (generation === projectChange && draft?.projectId === item.value) void refreshBranches();
    } else {
      draft = kind === 'workspace' ? { ...draft, workspace: item.value } : { ...draft, baseBranch: item.value };
      render();
      emit();
    }
  }

  function renderOptions() {
    if (!pickerList) return;
    const query = pickerQuery.trim().toLocaleLowerCase();
    const matches = options().filter(item => !query || item.label.toLocaleLowerCase().includes(query));
    pickerList.replaceChildren();
    highlighted = -1;
    for (const item of matches.slice(0, 100)) {
      const row = button('draft-picker-option', '', () => choose(item));
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', String(item.selected));
      row.disabled = Boolean(item.disabled);
      row.dataset.value = item.value;
      const copy = element('span', 'draft-option-copy');
      copy.append(element('span', 'draft-option-label', item.label));
      if (item.description) copy.append(element('span', 'draft-option-description', item.description));
      row.append(copy, element('span', 'draft-option-check', item.selected ? '✓' : ''));
      pickerList.append(row);
    }
    if (!matches.length) pickerList.append(element('p', 'draft-picker-empty',
      pending ? '正在读取分支…' : error || (pickerKind === 'project' ? '没有匹配的项目。' : '没有匹配的分支。')));
    if (matches.length > 100) pickerList.append(element('p', 'draft-picker-empty', '继续输入以缩小范围。'));
    place();
  }

  function place() {
    if (!picker || !pickerTrigger) return;
    const bounds = pickerTrigger.getBoundingClientRect();
    const viewport = window.visualViewport;
    const leftEdge = viewport?.offsetLeft || 0;
    const topEdge = viewport?.offsetTop || 0;
    const width = viewport?.width || window.innerWidth;
    const height = viewport?.height || window.innerHeight;
    const measured = picker.getBoundingClientRect();
    const center = pickerKind === 'project' ? bounds.left + bounds.width / 2 - measured.width / 2 : bounds.left;
    const left = Math.max(leftEdge + 10, Math.min(center, leftEdge + width - measured.width - 10));
    const below = bounds.bottom + 7;
    const fitsBelow = below + measured.height <= topEdge + height - 10;
    const top = fitsBelow ? below : Math.max(topEdge + 10, bounds.top - measured.height - 7);
    picker.style.left = left + 'px';
    picker.style.top = top + 'px';
  }

  function outside(event) {
    if (!picker?.contains(event.target) && !pickerTrigger?.contains(event.target)) close(false);
  }

  function navigate(event) {
    if (event.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
      return;
    }
    const rows = [...pickerList.querySelectorAll('button:not(:disabled)')];
    if (!rows.length) return;
    if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault();
      if (event.key === 'Home') highlighted = 0;
      else if (event.key === 'End') highlighted = rows.length - 1;
      else if (highlighted < 0) highlighted = event.key === 'ArrowDown' ? 0 : rows.length - 1;
      else highlighted = (highlighted + (event.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length;
      rows.forEach((row, index) => row.classList.toggle('highlighted', index === highlighted));
      rows[highlighted].scrollIntoView({ block: 'nearest' });
    } else if (event.key === 'Enter' && (event.target.tagName === 'INPUT' || highlighted >= 0)) {
      event.preventDefault();
      rows[Math.max(0, highlighted)]?.click();
    }
  }

  function open(kind, trigger) {
    if (!draft || disabled || trigger.disabled) return;
    if (picker && pickerKind === kind) { close(); return; }
    close(false);
    pickerKind = kind;
    pickerTrigger = trigger;
    pickerQuery = '';
    picker = element('div', 'draft-picker');
    picker.dataset.draftPicker = kind;
    picker.setAttribute('role', 'dialog');
    picker.setAttribute('aria-label', kind === 'project' ? '选择项目' : kind === 'workspace' ? '选择工作区' : '选择起始分支');
    trigger.setAttribute('aria-expanded', 'true');
    if (kind !== 'workspace') {
      const search = element('input', 'draft-picker-search');
      search.type = 'search';
      search.placeholder = kind === 'project' ? '搜索项目…' : '搜索分支…';
      search.setAttribute('aria-label', kind === 'project' ? '搜索项目' : '搜索分支');
      search.autocomplete = 'off';
      search.addEventListener('input', () => { pickerQuery = search.value; renderOptions(); });
      picker.append(search);
    } else picker.append(element('div', 'draft-picker-label', '工作区'));
    pickerList = element('div', 'draft-picker-list');
    pickerList.setAttribute('role', 'listbox');
    picker.append(pickerList);
    document.body.append(picker);
    renderOptions();
    picker.addEventListener('keydown', navigate);
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    window.visualViewport?.addEventListener('resize', place);
    const focusTarget = picker.querySelector('input,button:not(:disabled)');
    focusTarget?.focus({ preventScroll: true });
  }

  function close(restoreFocus = true) {
    const trigger = pickerTrigger;
    picker?.remove();
    pickerTrigger?.setAttribute('aria-expanded', 'false');
    picker = null;
    pickerList = null;
    pickerTrigger = null;
    pickerKind = null;
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('focusin', outside);
    window.removeEventListener('resize', place);
    window.removeEventListener('scroll', place, true);
    window.visualViewport?.removeEventListener('resize', place);
    if (restoreFocus) trigger?.focus({ preventScroll: true });
  }

  render();
  return {
    setProjects(next) { projects = [...next]; render(); },
    setDraft(next) {
      const changedProject = next?.projectId !== draft?.projectId;
      draft = next ? { ...next } : null;
      if (!draft) { generation++; pending = false; refs = null; error = ''; close(false); }
      else if (changedProject) { close(false); void refreshBranches(); }
      else if (refs?.available) draft.baseBranch = resolveDraftBaseBranch(refs, draft.baseBranch);
      render();
    },
    getSelection: selection,
    ready: () => Boolean(draft && projects.some(item => item.id === draft.projectId) &&
      (draft.workspace !== 'worktree' || (!pending && refs?.available && refs.branches.includes(draft.baseBranch)))),
    setDisabled(value) { disabled = Boolean(value); if (disabled) close(false); render(); },
    openWorkspace() { open('workspace', workspaceButton); },
    openBranch() { if (draft?.workspace === 'worktree') branchButton.click(); },
    close,
    isOpen: () => Boolean(picker),
  };
}
