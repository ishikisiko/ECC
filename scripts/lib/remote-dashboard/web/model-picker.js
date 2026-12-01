/*
 * Adapted from T3 Code v0.1.12, ca81b7b97a1c4b91e5ac25768d0f6629f37732fd.
 * MIT, Copyright (c) 2026 T3 Tools Inc. See ../T3-CODE-LICENSE.txt.
 * Sources: apps/web/src/components/chat/{ProviderModelPicker,ModelPickerContent,
 * ComposerModelEffort,ModelListRow,ModelPickerSidebar}.tsx,
 * packages/client-runtime/src/modelSearch.ts and packages/shared/src/searchRanking.ts.
 */

const effortLabels = { none: '无', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '很高', max: '最高', ultra: '极高' };
const favoriteKey = 'ecc-model-favorites';
const codexPath = 'M252.794 108.802C289.191 99.0484 326.265 110.305 351.148 135.135C385.113 126.072 422.85 134.862 449.492 161.505C476.136 188.149 484.925 225.888 475.862 259.85V259.854C500.696 284.735 511.95 321.81 502.198 358.207C492.447 394.602 464.161 421.084 430.215 430.217C421.083 464.162 394.603 492.448 358.206 502.199C321.812 511.951 284.734 500.693 259.852 475.864C225.887 484.927 188.15 476.137 161.507 449.495C134.864 422.851 126.073 385.111 135.136 351.149C110.304 326.266 99.0496 289.192 108.801 252.795C118.552 216.4 146.84 189.918 180.784 180.785C189.917 146.841 216.396 118.553 252.794 108.802ZM374.292 407.145C374.292 411.271 372.092 415.086 368.517 417.148L283.723 466.102C302.487 480.585 327.555 486.459 352.217 479.852C386.997 470.532 410.068 439.312 410.555 405.006V317.717C410.555 315.08 409.125 312.621 406.843 311.303L374.292 292.509V407.145ZM251.868 415.897C248.296 417.959 243.893 417.959 240.317 415.897L155.526 366.942C152.366 390.436 159.811 415.08 177.866 433.136H177.863C203.325 458.594 241.896 462.962 271.85 446.232L347.449 402.586C349.735 401.268 351.148 398.8 351.148 396.163V358.579L251.868 415.897ZM368.602 220.628C366.319 219.309 363.474 219.318 361.191 220.637L328.641 239.431L427.921 296.749C431.496 298.811 433.697 302.627 433.697 306.752V404.661C455.622 395.654 473.244 376.881 479.851 352.218C489.169 317.442 473.668 281.85 444.201 264.274L368.602 220.628ZM177.303 206.34C155.377 215.348 137.756 234.122 131.148 258.783C121.832 293.561 137.331 329.153 166.799 346.727L242.398 390.373C244.68 391.692 247.525 391.684 249.807 390.366L282.357 371.572L183.078 314.253C179.504 312.189 177.303 308.375 177.303 304.251V206.34ZM259.849 279.145V331.858L305.5 358.213L351.15 331.858V279.145L305.5 252.789L259.849 279.145ZM327.276 144.9C308.512 130.418 283.445 124.543 258.782 131.15C224.002 140.471 200.931 171.691 200.445 205.995V293.286C200.445 295.923 201.875 298.381 204.158 299.7L236.707 318.493V203.856C236.707 199.731 238.909 195.916 242.483 193.853L327.276 144.9ZM433.137 177.867C407.675 152.407 369.103 148.038 339.149 164.769L263.55 208.415C261.265 209.734 259.852 212.202 259.852 214.838V252.423L359.132 195.105C362.703 193.041 367.108 193.041 370.682 195.105L455.473 244.06C458.635 220.567 451.189 195.922 433.135 177.867H433.137Z';
let pickerNumber = 0;
let backgroundLocks = 0;
let originalBodyOverflow = '';

export function modelCatalog(models = []) {
  const seen = new Set();
  return models.flatMap(item => {
    const model = item.model || item.id;
    if (typeof model !== 'string' || !model || seen.has(model)) return [];
    seen.add(model);
    const efforts = [...new Set((item.supportedReasoningEfforts || []).map(choice =>
      typeof choice === 'string' ? choice : choice.reasoningEffort).filter(value => typeof value === 'string' && value))];
    const advertisedTiers = item.serviceTiers?.length ? item.serviceTiers : (item.additionalSpeedTiers || []).map(id => ({ id }));
    const tiers = [{ id: 'default', name: '标准' }];
    for (const tier of advertisedTiers) {
      const id = tier.id === 'fast' ? 'priority' : tier.id;
      if (typeof id === 'string' && !tiers.some(option => option.id === id)) tiers.push({ ...tier, id });
    }
    return [{ ...item, model, displayName: item.displayName || model, efforts, tiers }];
  });
}

function validEffort(model, effort) {
  if (!model) return effort || null;
  if (model.efforts.includes(effort)) return effort;
  return model.efforts.includes(model.defaultReasoningEffort) ? model.defaultReasoningEffort : model.efforts[0] || null;
}

function validTier(model, tier) {
  if (!model) return tier || null;
  const value = tier === 'fast' && model.tiers.some(option => option.id === 'priority') ? 'priority' : tier;
  if (model.tiers.some(option => option.id === value)) return value;
  const fallback = model.defaultServiceTier === 'fast' ? 'priority' : model.defaultServiceTier;
  return model.tiers.some(option => option.id === fallback) ? fallback : 'default';
}

export function normalizeModelSelection(models, saved = {}) {
  const catalog = modelCatalog(models);
  const model = catalog.find(item => item.model === saved.model) || catalog.find(item => item.isDefault) || catalog[0];
  return {
    model: model?.model || null,
    effort: validEffort(model, model?.model === saved.model ? saved.effort : null),
    serviceTier: validTier(model, model?.model === saved.model ? saved.serviceTier : null),
  };
}

function matchScore(field, token, base) {
  if (!field) return null;
  if (field === token) return base;
  if (field.startsWith(token)) return base + 2;
  if ([' ', '-', '_', '/'].some(marker => field.includes(marker + token))) return base + 4;
  if (field.includes(token)) return base + 6;
  if (token.length < 3) return null;
  let position = 0;
  let previous = -1;
  let first = -1;
  let gaps = 0;
  for (let index = 0; index < field.length; index++) {
    if (field[index] !== token[position]) continue;
    if (first < 0) first = index;
    if (previous >= 0) gaps += index - previous - 1;
    previous = index;
    if (++position === token.length) return base + 100 + gaps * 3 + index - first + 1 - token.length;
  }
  return null;
}

export function rankModels(models, query, favorites = new Set()) {
  const words = query.trim().toLowerCase().split(/\s+/u).filter(Boolean);
  if (!words.length) return [...models];
  const exact = words.join(' ');
  const ranked = [];
  models.forEach((model, order) => {
    const name = model.displayName || model.model;
    const shortName = model.shortName;
    const fields = [name, ...(shortName ? [shortName] : []), 'codex', 'Codex', [name, shortName, 'codex', 'Codex'].filter(Boolean).join(' '), model.model]
      .map(value => value.toLowerCase());
    let score = 0;
    if (exact === name.trim().toLowerCase().replace(/\s+/gu, ' ') || (shortName && exact === shortName.trim().toLowerCase().replace(/\s+/gu, ' '))) score = -1000;
    else {
      for (const word of words) {
        const matches = fields.map((field, index) => matchScore(field, word, index * 10)).filter(value => value !== null);
        if (!matches.length) return;
        score += Math.min(...matches);
      }
      if (favorites.has(model.model)) score -= 24;
    }
    ranked.push({ model, score, order });
  });
  return ranked.sort((a, b) => a.score - b.score || Number(favorites.has(b.model.model)) - Number(favorites.has(a.model.model)) || a.order - b.order).map(item => item.model);
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(label, className, handler) {
  const node = element('button', className, label);
  node.type = 'button';
  if (handler) node.addEventListener('click', handler);
  return node;
}

function codexIcon() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '100 100 411 411');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('ecc-model-provider-icon');
  const path = document.createElementNS(svg.namespaceURI, 'path');
  path.setAttribute('d', codexPath);
  path.setAttribute('fill-rule', 'evenodd');
  svg.append(path);
  return svg;
}

function readFavorites() {
  try {
    const saved = JSON.parse(localStorage.getItem(favoriteKey) || '[]');
    return new Set(Array.isArray(saved) ? saved.filter(value => typeof value === 'string').slice(0, 128) : []);
  } catch { return new Set(); }
}

export function createModelPicker(host, { onChange = () => {} } = {}) {
  let catalog = [];
  let defaultSelection = {};
  let selected = { model: null, effort: null, serviceTier: null };
  let favorites = readFavorites();
  let category = 'codex';
  let disabled = false;
  let activeIndex = 0;
  let visibleModels = [];
  let open = false;
  let backgroundLocked = false;
  const coarsePointer = () => matchMedia('(pointer: coarse)').matches;
  const id = 'ecc-model-picker-' + ++pickerNumber;
  const trigger = button('', 'ecc-model-trigger', () => open ? close() : show());
  trigger.dataset.modelPickerTrigger = '';
  trigger.setAttribute('aria-haspopup', 'dialog');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.setAttribute('aria-controls', id);
  const title = element('span', 'ecc-model-trigger-name');
  const detail = element('span', 'ecc-model-trigger-effort');
  trigger.append(codexIcon(), title, detail);
  const popup = element('div', 'ecc-model-picker');
  popup.id = id;
  popup.dataset.modelPicker = '';
  popup.setAttribute('popover', 'auto');
  popup.setAttribute('role', 'dialog');
  popup.setAttribute('aria-label', '选择模型与思考强度');
  popup.tabIndex = -1;
  const body = element('div', 'ecc-model-picker-body');
  const modelsPane = element('div', 'ecc-model-pane');
  const rail = element('div', 'ecc-model-rail');
  rail.setAttribute('role', 'toolbar');
  rail.setAttribute('aria-label', '模型分类');
  rail.setAttribute('aria-orientation', 'vertical');
  const favoriteTab = button('★', 'ecc-model-category', () => switchCategory('favorites'));
  favoriteTab.setAttribute('aria-label', '收藏模型');
  const codexTab = button('', 'ecc-model-category', () => switchCategory('codex'));
  codexTab.setAttribute('aria-label', 'Codex 模型');
  codexTab.append(codexIcon());
  rail.append(favoriteTab, element('div', 'ecc-model-rail-divider'), codexTab);
  const listPane = element('div', 'ecc-model-list-pane');
  const searchBox = element('div', 'ecc-model-search-box');
  const search = element('input', 'ecc-model-search');
  search.type = 'search';
  search.placeholder = '搜索模型…';
  search.setAttribute('aria-label', '搜索模型');
  search.setAttribute('role', 'combobox');
  search.setAttribute('aria-expanded', 'true');
  search.setAttribute('aria-autocomplete', 'list');
  search.setAttribute('autocomplete', 'off');
  search.dataset.modelSearch = '';
  const list = element('div', 'ecc-model-list');
  list.id = id + '-list';
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', '可用模型');
  search.setAttribute('aria-controls', list.id);
  searchBox.append(search);
  listPane.append(searchBox, list);
  modelsPane.append(rail, listPane);
  const effortPane = element('div', 'ecc-model-effort-pane');
  const effortHeader = element('div', 'ecc-model-effort-header');
  const effortModel = element('span', 'ecc-model-effort-model');
  effortHeader.append(element('span', '', '思考强度'), effortModel);
  const levels = element('div', 'ecc-model-effort-list');
  levels.setAttribute('role', 'radiogroup');
  levels.setAttribute('aria-label', '思考强度');
  effortPane.append(effortHeader, levels);
  body.append(modelsPane, effortPane);
  const footer = element('div', 'ecc-model-picker-footer');
  footer.setAttribute('role', 'radiogroup');
  footer.setAttribute('aria-label', '运行速度');
  popup.append(body, footer);
  host.replaceChildren(trigger, popup);

  function emitChange() {
    onChange({ ...selected });
  }

  function renderTrigger() {
    const model = catalog.find(item => item.model === selected.model);
    title.textContent = model?.displayName || selected.model || '选择模型';
    const effort = validEffort(model, selected.effort);
    const speed = validTier(model, selected.serviceTier ?? defaultSelection.serviceTier);
    detail.textContent = [effort ? effortLabels[effort] || effort : null, speed && speed !== 'default' ? speed === 'ultrafast' ? '⚡⚡' : '⚡' : null].filter(Boolean).join(' ');
    detail.hidden = !detail.textContent;
    trigger.title = [title.textContent, detail.textContent].filter(Boolean).join(' · ');
    trigger.setAttribute('aria-label', '选择模型与思考强度，' + trigger.title);
    trigger.disabled = disabled;
  }

  function renderEfforts() {
    const model = catalog.find(item => item.model === selected.model);
    effortModel.textContent = model?.displayName || selected.model || '';
    levels.replaceChildren();
    if (!model?.efforts.length) {
      levels.append(element('p', 'ecc-model-empty', model ? '此模型没有可选思考强度。' : selected.model ? '当前模型未在可用列表中。' : '请先选择模型。'));
      return;
    }
    for (const [index, effort] of model.efforts.entries()) {
      const isSelected = validEffort(model, selected.effort) === effort;
      const row = button('', 'ecc-model-effort-option', () => {
        selected = { ...selected, effort };
        renderTrigger();
        renderEfforts();
        focusEffort();
        emitChange();
      });
      row.dataset.effortOption = effort;
      row.setAttribute('role', 'radio');
      row.setAttribute('aria-checked', String(isSelected));
      row.tabIndex = isSelected || (!selected.effort && index === 0) ? 0 : -1;
      row.append(element('span', '', effortLabels[effort] || effort));
      const description = (model.supportedReasoningEfforts || []).find(option => typeof option === 'object' && option.reasoningEffort === effort)?.description;
      if (description) row.title = description;
      if (isSelected) row.append(element('span', 'ecc-model-check', '✓'));
      else if (effort === model.defaultReasoningEffort) row.append(element('span', 'ecc-model-default', '默认'));
      levels.append(row);
    }
  }

  function focusEffort() {
    const row = levels.querySelector('[aria-checked="true"]') || levels.querySelector('[data-effort-option]');
    row?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: 'nearest' });
  }

  function chooseModel(model) {
    selected = {
      model: model.model,
      effort: validEffort(model, selected.effort),
      serviceTier: selected.serviceTier === null ? null : validTier(model, selected.serviceTier),
    };
    renderTrigger();
    renderModels();
    renderEfforts();
    renderSpeed();
    requestAnimationFrame(focusEffort);
    emitChange();
  }

  function renderSpeed() {
    const model = catalog.find(item => item.model === selected.model);
    footer.replaceChildren();
    footer.hidden = !model || model.tiers.length < 2;
    if (footer.hidden) return;
    const label = element('span', 'ecc-model-speed-label', '速度');
    const group = element('div', 'ecc-model-speed-options');
    footer.append(label, group);
    for (const tier of model.tiers) {
      const name = ({ default: '标准', fast: '快速', priority: '快速', ultrafast: '极速' })[tier.id] || tier.name || tier.id;
      const pick = button(name, 'ecc-model-speed-option', () => {
        selected = { ...selected, serviceTier: tier.id };
        renderTrigger();
        renderSpeed();
        footer.querySelector('[aria-checked="true"]')?.focus({ preventScroll: true });
        emitChange();
      });
      pick.dataset.serviceTier = tier.id;
      pick.setAttribute('role', 'radio');
      pick.setAttribute('aria-checked', String(validTier(model, selected.serviceTier ?? defaultSelection.serviceTier) === tier.id));
      if (tier.description) pick.title = tier.description;
      group.append(pick);
    }
  }

  function toggleFavorite(model) {
    if (!favorites.delete(model)) favorites.add(model);
    try { localStorage.setItem(favoriteKey, JSON.stringify([...favorites].slice(0, 128))); } catch {}
    renderModels();
  }

  function renderModels() {
    const searching = Boolean(search.value.trim());
    rail.hidden = searching;
    favoriteTab.setAttribute('aria-pressed', String(category === 'favorites'));
    codexTab.setAttribute('aria-pressed', String(category === 'codex'));
    visibleModels = searching ? rankModels(catalog, search.value, favorites)
      : category === 'favorites' ? catalog.filter(item => favorites.has(item.model))
        : [...catalog.filter(item => favorites.has(item.model)), ...catalog.filter(item => !favorites.has(item.model))];
    activeIndex = Math.max(0, Math.min(activeIndex, visibleModels.length - 1));
    list.replaceChildren();
    for (const [index, model] of visibleModels.entries()) {
      const row = element('div', 'ecc-model-row');
      row.dataset.highlighted = String(index === activeIndex);
      const pick = button('', 'ecc-model-option', () => chooseModel(model));
      pick.dataset.modelOption = model.model;
      pick.id = id + '-option-' + index;
      pick.setAttribute('role', 'option');
      pick.setAttribute('aria-selected', String(selected.model === model.model));
      pick.tabIndex = -1;
      pick.append(codexIcon(), element('span', 'ecc-model-option-name', model.displayName));
      pick.title = model.displayName;
      if (selected.model === model.model) pick.append(element('span', 'ecc-model-check', '✓'));
      const favorite = button(favorites.has(model.model) ? '★' : '☆', 'ecc-model-star', () => toggleFavorite(model.model));
      favorite.dataset.modelFavorite = model.model;
      favorite.setAttribute('aria-label', (favorites.has(model.model) ? '取消收藏 ' : '收藏 ') + model.displayName);
      favorite.setAttribute('aria-pressed', String(favorites.has(model.model)));
      row.append(pick, favorite);
      row.addEventListener('pointermove', () => { activeIndex = index; highlight(); });
      list.append(row);
    }
    if (!visibleModels.length) list.append(element('p', 'ecc-model-empty', searching ? '没有找到匹配的模型。' : category === 'favorites' ? '还没有收藏模型。' : '暂时没有可用模型。'));
    highlight();
  }

  function highlight() {
    const rows = [...list.querySelectorAll('.ecc-model-row')];
    rows.forEach((row, index) => { row.dataset.highlighted = String(index === activeIndex); });
    const option = rows[activeIndex]?.querySelector('[data-model-option]');
    if (option) search.setAttribute('aria-activedescendant', option.id);
    else search.removeAttribute('aria-activedescendant');
  }

  function switchCategory(value) {
    category = value;
    search.value = '';
    activeIndex = 0;
    renderModels();
    if (!coarsePointer()) search.focus({ preventScroll: true });
  }

  function position() {
    if (!open) return;
    const anchor = trigger.getBoundingClientRect();
    const viewport = visualViewport;
    const width = viewport?.width || window.innerWidth;
    const height = viewport?.height || window.innerHeight;
    const offsetTop = viewport?.offsetTop || 0;
    const offsetLeft = viewport?.offsetLeft || 0;
    const bounds = popup.getBoundingClientRect();
    const top = Math.max(offsetTop + 8, Math.min(anchor.top - bounds.height - 8, offsetTop + height - bounds.height - 8));
    const left = Math.max(offsetLeft + 8, Math.min(anchor.right - bounds.width, offsetLeft + width - bounds.width - 8));
    popup.style.top = top + 'px';
    popup.style.left = left + 'px';
    popup.style.setProperty('--ecc-picker-available-height', Math.max(120, height - 16) + 'px');
  }

  function releaseBackground() {
    if (!backgroundLocked) return;
    backgroundLocked = false;
    if (--backgroundLocks === 0) document.body.style.overflow = originalBodyOverflow;
  }

  function closed() {
    if (!open) return;
    open = false;
    trigger.setAttribute('aria-expanded', 'false');
    releaseBackground();
    window.removeEventListener('resize', position);
    visualViewport?.removeEventListener('resize', position);
    visualViewport?.removeEventListener('scroll', position);
  }

  function close() {
    if (!open) return;
    popup.hidePopover();
    closed();
    trigger.focus({ preventScroll: true });
  }

  function show() {
    if (disabled || open) return;
    favorites = readFavorites();
    category = catalog.some(model => favorites.has(model.model)) ? 'favorites' : 'codex';
    search.value = '';
    activeIndex = 0;
    renderModels();
    renderEfforts();
    renderSpeed();
    open = true;
    trigger.setAttribute('aria-expanded', 'true');
    if (backgroundLocks++ === 0) originalBodyOverflow = document.body.style.overflow;
    backgroundLocked = true;
    document.body.style.overflow = 'hidden';
    popup.showPopover();
    position();
    window.addEventListener('resize', position);
    visualViewport?.addEventListener('resize', position);
    visualViewport?.addEventListener('scroll', position);
    if (coarsePointer()) popup.focus({ preventScroll: true });
    else search.focus({ preventScroll: true });
  }

  popup.addEventListener('toggle', event => { if (event.newState === 'closed') closed(); });
  popup.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
    if (event.key === 'Tab') {
      const focusable = [...popup.querySelectorAll('input,button:not([disabled])')].filter(item => !item.hidden && item.getClientRects().length && item.tabIndex >= 0);
      const first = focusable[0];
      const last = focusable.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    }
  });
  search.addEventListener('input', () => { activeIndex = 0; renderModels(); });
  search.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      event.stopPropagation();
      activeIndex = Math.max(0, Math.min(visibleModels.length - 1, activeIndex + (event.key === 'ArrowDown' ? 1 : -1)));
      highlight();
      list.querySelectorAll('.ecc-model-row')[activeIndex]?.scrollIntoView({ block: 'nearest' });
    } else if (event.key === 'Enter' || (event.key === 'ArrowRight' && search.selectionStart === search.value.length)) {
      event.preventDefault();
      event.stopPropagation();
      const model = visibleModels[activeIndex];
      if (model && model.model !== selected.model) chooseModel(model);
      else focusEffort();
    } else if ((event.key === 'ArrowLeft' && !search.value) || (event.key === 'Tab' && event.shiftKey && !rail.hidden)) {
      event.preventDefault();
      (category === 'favorites' ? favoriteTab : codexTab).focus();
    }
  });
  rail.addEventListener('keydown', event => {
    if (event.key === 'ArrowRight') { event.preventDefault(); search.focus(); }
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      (document.activeElement === favoriteTab ? codexTab : favoriteTab).focus();
    }
  });
  effortPane.addEventListener('keydown', event => {
    if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === 'ArrowLeft') { event.preventDefault(); search.focus(); return; }
    const rows = [...levels.querySelectorAll('[data-effort-option]')];
    const index = rows.indexOf(document.activeElement);
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      event.stopPropagation();
      rows[Math.max(0, Math.min(rows.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)))]?.focus();
    }
  });
  renderTrigger();
  return {
    setModels(models, defaults = {}) {
      catalog = modelCatalog(models);
      defaultSelection = defaults;
      if (!selected.model) selected = normalizeModelSelection(catalog, defaultSelection);
      else {
        const model = catalog.find(item => item.model === selected.model);
        selected = { model: selected.model, effort: selected.effort === null ? null : validEffort(model, selected.effort), serviceTier: selected.serviceTier === null ? null : validTier(model, selected.serviceTier) };
      }
      renderTrigger();
      if (open) { renderModels(); renderEfforts(); renderSpeed(); }
    },
    setSelection(selection = {}) {
      const model = catalog.find(item => item.model === selection.model);
      const next = selection.model ? {
        model: selection.model,
        effort: selection.effort === null ? null : validEffort(model, selection.effort),
        serviceTier: selection.serviceTier === null ? null : validTier(model, selection.serviceTier),
      } : normalizeModelSelection(catalog, selection);
      if (next.model === selected.model && next.effort === selected.effort && next.serviceTier === selected.serviceTier) return;
      selected = next;
      renderTrigger();
      if (open) { renderModels(); renderEfforts(); renderSpeed(); }
    },
    getSelection: () => ({ ...selected }),
    setDisabled(value) { disabled = Boolean(value); renderTrigger(); if (disabled) close(); },
    close,
    open: show,
    focusEffort() { if (!open) show(); requestAnimationFrame(focusEffort); },
    isOpen: () => open,
  };
}
