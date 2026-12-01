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

function inlineText(text, depth = 0) {
  const fragment = document.createDocumentFragment();
  const pattern = /(`[^`\n]+`)|(\*\*([^*\n]+)\*\*)|(~~([^~\n]+)~~)|(\*([^*\n]+)\*)|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g;
  let cursor = 0;
  for (const match of text.matchAll(pattern)) {
    fragment.append(document.createTextNode(text.slice(cursor, match.index)));
    if (match[1]) fragment.append(el('code', '', match[1].slice(1, -1)));
    else if (match[2] || match[4] || match[6]) {
      const node = el(match[2] ? 'strong' : match[4] ? 'del' : 'em');
      const content = match[3] || match[5] || match[7];
      node.append(depth < 3 ? inlineText(content, depth + 1) : document.createTextNode(content));
      fragment.append(node);
    } else {
      const link = el('a', '', match[8]);
      link.href = match[9];
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      fragment.append(link);
    }
    cursor = match.index + match[0].length;
  }
  fragment.append(document.createTextNode(text.slice(cursor)));
  return fragment;
}

function codeBlock(code, language) {
  const block = el('div', 'code-block');
  const heading = el('div', 'code-heading');
  const copy = action('复制代码', async () => {
    try {
      await navigator.clipboard.writeText(code);
      copy.textContent = '已复制';
      setTimeout(() => { if (copy.isConnected) copy.textContent = '复制代码'; }, 1800);
    } catch { copy.textContent = '请选中代码复制'; }
  });
  heading.append(el('span', '', language || '代码'), copy);
  block.append(heading, el('pre', '', code));
  return block;
}

function tableCells(line) {
  return line.trim().replace(/^\||\|$/g, '').split('|').map(cell => cell.trim());
}

function tableBlock(lines) {
  const wrapper = el('div', 'markdown-table');
  const table = el('table');
  const head = el('thead');
  const headings = el('tr');
  for (const value of tableCells(lines[0])) {
    const cell = el('th');
    cell.scope = 'col';
    cell.append(inlineText(value));
    headings.append(cell);
  }
  head.append(headings);
  const body = el('tbody');
  for (const line of lines.slice(2)) {
    const row = el('tr');
    for (const value of tableCells(line)) {
      const cell = el('td');
      cell.append(inlineText(value));
      row.append(cell);
    }
    body.append(row);
  }
  table.append(head, body);
  wrapper.append(table);
  return wrapper;
}

export function richText(text) {
  const fragment = document.createDocumentFragment();
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  let index = 0;
  const isTable = at => lines[at]?.includes('|') && /^\s*\|?\s*:?-{3,}/.test(lines[at + 1] || '');
  const startsBlock = at => /^\s*(?:```|#{1,6}\s|[-*+]\s|\d+[.)]\s|>\s?)/.test(lines[at]) || isTable(at);
  while (index < lines.length) {
    if (!lines[index].trim()) { index++; continue; }
    const fence = lines[index].match(/^\s*```([^\s`]*)[^`]*$/);
    if (fence) {
      const content = [];
      index++;
      while (index < lines.length && !/^\s*```\s*$/.test(lines[index])) content.push(lines[index++]);
      if (index < lines.length) index++;
      fragment.append(codeBlock(content.join('\n'), fence[1]));
      continue;
    }
    if (isTable(index)) {
      const rows = [lines[index++], lines[index++]];
      while (index < lines.length && lines[index].trim() && lines[index].includes('|')) rows.push(lines[index++]);
      fragment.append(tableBlock(rows));
      continue;
    }
    const heading = lines[index].match(/^\s*(#{1,6})\s+(.+?)\s*#*$/);
    if (heading) {
      const node = el('h' + Math.min(4, heading[1].length + 1));
      node.append(inlineText(heading[2]));
      fragment.append(node);
      index++;
      continue;
    }
    const list = lines[index].match(/^\s*([-*+]|\d+[.)])\s+(.+)$/);
    if (list) {
      const ordered = /^\d/.test(list[1]);
      const node = el(ordered ? 'ol' : 'ul');
      if (ordered) node.start = Number.parseInt(list[1], 10);
      let match;
      while (index < lines.length && (match = lines[index].match(/^\s*([-*+]|\d+[.)])\s+(.+)$/)) && /^\d/.test(match[1]) === ordered) {
        const item = el('li');
        const task = match[2].match(/^\[([ xX])\]\s+(.*)$/);
        if (task) {
          const check = el('input');
          check.type = 'checkbox';
          check.checked = task[1].toLowerCase() === 'x';
          check.disabled = true;
          item.append(check, document.createTextNode(' '), inlineText(task[2]));
        } else item.append(inlineText(match[2]));
        node.append(item);
        index++;
      }
      fragment.append(node);
      continue;
    }
    if (/^\s*>/.test(lines[index])) {
      const quote = [];
      while (index < lines.length && /^\s*>/.test(lines[index])) quote.push(lines[index++].replace(/^\s*>\s?/, ''));
      const node = el('blockquote');
      node.append(inlineText(quote.join('\n')));
      fragment.append(node);
      continue;
    }
    const paragraph = [lines[index++]];
    while (index < lines.length && lines[index].trim() && !startsBlock(index)) paragraph.push(lines[index++]);
    const node = el('p');
    node.append(inlineText(paragraph.join('\n')));
    fragment.append(node);
  }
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
    message.dataset.itemId = item.id;
    const label = el('div', 'message-label');
    label.append(el('span', '', item.type === 'userMessage' ? '你' : 'Codex'));
    if (onFork && item.type === 'agentMessage' && turn.status !== 'inProgress') label.append(action('从这里分支', () => onFork(turn.id)));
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
  if (item.status) {
    const status = el('span', 'tool-state', statusNames[item.status] || item.status);
    status.dataset.state = item.status;
    summary.append(status);
  }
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

const renderedItems = new WeakMap();

export function renderTimeline(container, turns, onFork) {
  const existing = new Map([...container.querySelectorAll('[data-item-id]')].map(node => [node.dataset.itemId, node]));
  const fragment = document.createDocumentFragment();
  for (const turn of turns) {
    const section = el('section', 'turn');
    section.dataset.turnId = turn.id;
    for (const item of turn.items || []) {
      const previous = existing.get(item.id);
      const signature = JSON.stringify([item, turn.status]);
      if (previous && renderedItems.get(previous) === signature) {
        section.append(previous);
        continue;
      }
      const node = renderItem(item, turn, onFork);
      if (node.tagName === 'DETAILS' && previous?.tagName === 'DETAILS') node.open = previous.open;
      renderedItems.set(node, signature);
      section.append(node);
    }
    if (turn.error) section.append(el('div', 'turn-error', turn.error.message || printable(turn.error)));
    if (turn.status === 'interrupted') section.append(el('p', 'muted', '任务已停止，你可以继续发送消息。'));
    fragment.append(section);
  }
  container.replaceChildren(fragment);
}
