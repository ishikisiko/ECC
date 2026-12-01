export function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

export function action(label, handler, className = '') {
  const button = el('button', className, label);
  button.type = 'button';
  button.addEventListener('click', handler);
  return button;
}

export function printable(value) {
  if (value == null) return '';
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}

function inlineText(text) {
  const fragment = document.createDocumentFragment();
  const pattern = /(`[^`\n]+`)|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g;
  let cursor = 0;
  for (const match of text.matchAll(pattern)) {
    fragment.append(document.createTextNode(text.slice(cursor, match.index)));
    if (match[1]) fragment.append(el('code', '', match[1].slice(1, -1)));
    else {
      const link = el('a', '', match[2]);
      link.href = match[3];
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      fragment.append(link);
    }
    cursor = match.index + match[0].length;
  }
  fragment.append(document.createTextNode(text.slice(cursor)));
  return fragment;
}

export function richText(text) {
  const fragment = document.createDocumentFragment();
  const source = String(text || '');
  function paragraphs(value) {
    for (const paragraph of value.split(/\n\s*\n/)) {
      if (!paragraph.trim()) continue;
      const node = el('p');
      node.append(inlineText(paragraph));
      fragment.append(node);
    }
  }
  let cursor = 0;
  for (const match of source.matchAll(/```[^\n]*\n([\s\S]*?)(?:```|$)/g)) {
    paragraphs(source.slice(cursor, match.index));
    fragment.append(el('pre', '', match[1]));
    cursor = match.index + match[0].length;
  }
  paragraphs(source.slice(cursor));
  return fragment;
}

const itemNames = {
  commandExecution: '执行命令',
  fileChange: '文件改动',
  mcpToolCall: '工具调用',
  dynamicToolCall: '工具调用',
  reasoning: '思考摘要',
  plan: '任务计划',
  webSearch: '搜索资料',
  imageView: '查看图片',
  contextCompaction: '整理上下文',
  collabAgentToolCall: '代理协作',
  imageGeneration: '生成图片',
  enteredReviewMode: '开始审查',
  exitedReviewMode: '审查结果',
  userInput: '用户输入'
};
const statusNames = { inProgress: '处理中', completed: '已完成', failed: '失败', declined: '已拒绝', interrupted: '已停止' };

function userContent(item, body) {
  for (const part of item.content || []) {
    if (part.text) body.append(richText(part.text));
    const attachmentUrl = part.attachmentUrl;
    if (attachmentUrl && /^\/api\/remote\/attachment\//.test(attachmentUrl)) {
      if (part.type === 'localImage' || part.type === 'image') {
        const image = el('img');
        image.src = attachmentUrl;
        image.alt = part.attachmentName || '消息附件';
        image.loading = 'lazy';
        body.append(image);
      } else {
        const link = el('a', 'attachment-link', part.attachmentName || '下载附件');
        link.href = attachmentUrl;
        link.target = '_blank';
        link.rel = 'noopener';
        body.append(link);
      }
    } else if (part.type === 'localImage' && part.path) {
      body.append(el('p', 'muted', part.attachmentName || '图片附件'));
    }
  }
}

export function renderItem(item, turn, onFork) {
  if (item.type === 'agentMessage' || item.type === 'userMessage') {
    const message = el('article', `message ${item.type === 'userMessage' ? 'user' : 'assistant'}`);
    const label = el('div', 'message-label');
    label.append(el('span', '', item.type === 'userMessage' ? '你' : 'Codex'));
    if (item.type === 'agentMessage' && turn.status !== 'inProgress') label.append(action('从这里分支', () => onFork(turn.id)));
    const body = el('div', 'message-content');
    if (item.type === 'userMessage') userContent(item, body);
    else body.append(richText(item.text || item.content?.map(part => part.text || '').join('\n') || ''));
    message.append(label, body);
    return message;
  }
  const details = el('details', 'tool');
  details.dataset.itemId = item.id;
  if (item.type === 'plan' || item.type === 'fileChange') details.open = true;
  const summary = el('summary', '', itemNames[item.type] || item.type || '任务事件');
  if (item.type === 'mcpToolCall' && item.tool) summary.append(document.createTextNode(` · ${item.tool}`));
  if (item.status) summary.append(el('span', 'tool-state', statusNames[item.status] || item.status));
  details.append(summary);
  const body = el('div', 'tool-content');
  if (item.type === 'commandExecution') {
    body.append(el('pre', '', item.command || ''), el('pre', '', item.aggregatedOutput || item.output || ''));
    if (item.exitCode != null) body.append(el('p', 'muted', `退出码 ${item.exitCode}`));
  } else if (item.type === 'fileChange') {
    for (const change of item.changes || []) {
      body.append(el('p', '', change.path || '项目文件'), el('pre', 'diff', change.diff || printable(change.kind)));
    }
  } else if (item.type === 'reasoning') {
    body.append(richText((item.summary || []).map(printable).join('\n\n') || (item.content || []).map(printable).join('\n\n') || ''));
  } else if (item.type === 'plan') body.append(richText(item.text || printable(item.plan)));
  else {
    const display = { ...item };
    delete display.id;
    delete display.type;
    body.append(el('pre', '', printable(display)));
  }
  details.append(body);
  return details;
}

export function renderTimeline(container, turns, onFork) {
  const opened = new Map([...container.querySelectorAll('details[data-item-id]')].map(node => [node.dataset.itemId, node.open]));
  const fragment = document.createDocumentFragment();
  for (const turn of turns) {
    const section = el('section', 'turn');
    section.dataset.turnId = turn.id;
    for (const item of turn.items || []) section.append(renderItem(item, turn, onFork));
    if (turn.error) section.append(el('div', 'turn-error', turn.error.message || printable(turn.error)));
    if (turn.status === 'interrupted') section.append(el('p', 'muted', '任务已停止，你可以继续发送消息。'));
    fragment.append(section);
  }
  container.replaceChildren(fragment);
  for (const node of container.querySelectorAll('details[data-item-id]')) {
    if (opened.has(node.dataset.itemId)) node.open = opened.get(node.dataset.itemId);
  }
}
