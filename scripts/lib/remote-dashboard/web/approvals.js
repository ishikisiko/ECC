import { action, el, printable } from './render.js';

const names = {
  'item/commandExecution/requestApproval': '确认执行命令',
  'item/fileChange/requestApproval': '确认修改文件',
  'item/permissions/requestApproval': '确认访问权限',
  'item/tool/requestUserInput': 'Codex 需要你补充信息',
  'mcpServer/elicitation/request': '工具需要你确认',
  execCommandApproval: '确认执行命令',
  applyPatchApproval: '确认修改文件'
};
const labels = {
  accept: '允许本次',
  acceptForSession: '允许本会话',
  decline: '拒绝',
  cancel: '取消',
  approved: '允许本次',
  approved_for_session: '允许本会话',
  denied: '拒绝',
  abort: '取消'
};

function decisionLabel(decision) {
  if (typeof decision === 'string') return labels[decision] || decision;
  if (decision.acceptWithExecpolicyAmendment) return '允许并保存命令规则';
  if (decision.applyNetworkPolicyAmendment) return '应用网络访问规则';
  return '应用所列权限规则';
}

function fieldForSchema(name, schema, required) {
  const label = el('label', 'field');
  label.append(el('span', '', `${schema.title || name}${required ? ' *' : ''}`));
  let input;
  if (schema.enum) {
    input = el('select');
    for (const value of schema.enum) {
      const option = el('option', '', String(value));
      option.value = String(value);
      input.append(option);
    }
  } else {
    input = el('input');
    input.type = schema.type === 'boolean' ? 'checkbox' : schema.type === 'number' || schema.type === 'integer' ? 'number' : 'text';
    if (schema.format === 'email') input.type = 'email';
    if (schema.format === 'uri') input.type = 'url';
    if (schema.minimum !== undefined) input.min = schema.minimum;
    if (schema.maximum !== undefined) input.max = schema.maximum;
    if (schema.maxLength !== undefined) input.maxLength = schema.maxLength;
  }
  input.name = name;
  input.required = required && schema.type !== 'boolean';
  if (schema.default !== undefined) {
    if (schema.type === 'boolean') input.checked = schema.default;
    else input.value = String(schema.default);
  }
  label.append(input);
  if (schema.description) label.append(el('small', 'muted', schema.description));
  return label;
}

function questionForm(request, card, submit) {
  const form = el('form');
  for (const question of request.params.questions || []) {
    const group = el('fieldset', 'question');
    group.dataset.questionId = question.id;
    group.append(el('legend', '', question.question || question.header || question.id));
    for (const option of question.options || []) {
      const label = el('label', 'check');
      const input = el('input');
      input.type = 'radio';
      input.name = question.id;
      input.value = option.label;
      label.append(input, el('span', '', option.label));
      group.append(label);
      if (option.description) group.append(el('p', 'muted', option.description));
    }
    const text = el(question.isSecret ? 'input' : 'textarea');
    if (question.isSecret) text.type = 'password';
    text.placeholder = question.isSecret ? '输入所需信息' : '补充说明或直接输入答案';
    if (!question.isSecret) text.rows = 2;
    text.setAttribute('aria-label', `${question.header || question.id}的补充答案`);
    group.append(text);
    form.append(group);
  }
  const button = el('button', 'primary', '提交回答');
  button.type = 'submit';
  form.append(button);
  form.addEventListener('submit', event => {
    event.preventDefault();
    const answers = {};
    for (const group of form.querySelectorAll('fieldset')) {
      const selected = group.querySelector('input:checked');
      const answerField = group.querySelector('textarea, input[type="password"]');
      const text = answerField.value.trim();
      const values = [selected?.value, text].filter(Boolean);
      if (!values.length) {
        answerField.focus();
        answerField.setCustomValidity('请选择或填写答案。');
        answerField.reportValidity();
        group.addEventListener('input', () => answerField.setCustomValidity(''), { once: true });
        return;
      }
      answers[group.dataset.questionId] = values;
    }
    submit({ id: request.id, answers }, card);
  });
  card.append(form);
}

function elicitationForm(request, card, submit) {
  const params = request.params;
  if (params.url) {
    try {
      const url = new URL(params.url);
      if (url.protocol === 'https:' || url.protocol === 'http:') {
        const link = el('a', 'attachment-link', '打开工具授权页面 ↗');
        link.href = url.href;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        card.append(link);
      }
    } catch {
      card.append(el('p', '', '工具返回的授权链接无法打开。'));
    }
  }
  const form = el('form');
  const schema = params.requestedSchema || {};
  const properties = Object.entries(schema.properties || {});
  const complex = properties.some(([, property]) => property.type === 'object' || property.type === 'array');
  if (complex) {
    const field = el('label', 'field', '按所列字段填写 JSON');
    const input = el('textarea');
    input.name = 'schema-json';
    input.rows = 5;
    input.value = '{}';
    input.addEventListener('input', () => input.setCustomValidity(''));
    field.append(input);
    form.append(el('pre', '', printable(schema)), field);
  } else {
    for (const [name, property] of properties) form.append(fieldForSchema(name, property, (schema.required || []).includes(name)));
  }
  const accept = el('button', 'primary', '确认提交');
  accept.type = 'submit';
  form.append(
    accept,
    action('拒绝', () => submit({ id: request.id, decision: 'decline' }, card)),
    action('取消', () => submit({ id: request.id, decision: 'cancel' }, card))
  );
  form.addEventListener('submit', event => {
    event.preventDefault();
    let content = {};
    if (complex) {
      try {
        content = JSON.parse(form.elements['schema-json'].value);
      } catch {
        form.elements['schema-json'].setCustomValidity('请输入有效的 JSON。');
        form.elements['schema-json'].reportValidity();
        return;
      }
    } else {
      for (const [name, property] of properties) {
        const input = form.elements[name];
        if (!input.value && !(schema.required || []).includes(name) && property.type !== 'boolean') continue;
        content[name] = property.type === 'boolean' ? input.checked : property.type === 'number' || property.type === 'integer' ? Number(input.value) : input.value;
      }
    }
    submit({ id: request.id, decision: 'accept', content }, card);
  });
  card.append(form);
}

export function renderApprovals(container, requests, submit) {
  const signature = JSON.stringify(requests);
  if (container.dataset.signature === signature) return;
  container.dataset.signature = signature;
  const fragment = document.createDocumentFragment();
  for (const request of requests) {
    const card = el('article', 'approval');
    card.dataset.requestId = String(request.id);
    card.append(el('h3', '', names[request.method] || '待处理请求'));
    const params = request.params || {};
    if (params.reason || params.message) card.append(el('p', '', params.reason || params.message));
    if (params.command) card.append(el('pre', '', printable(params.command)));
    if (params.cwd) card.append(el('p', 'muted', params.cwd));
    if (params.networkApprovalContext) card.append(el('pre', '', printable(params.networkApprovalContext)));
    if (params.permissions) card.append(el('pre', '', printable(params.permissions)));
    if (params.changes) card.append(el('pre', '', printable(params.changes)));
    if (params.supported === false) {
      card.append(el('p', '', '当前工具请求需要在服务器端处理。'));
    } else if (request.method === 'item/tool/requestUserInput') questionForm(request, card, submit);
    else if (request.method === 'mcpServer/elicitation/request') elicitationForm(request, card, submit);
    else {
      const decisions = params.availableDecisions || ['accept', 'acceptForSession', 'decline', 'cancel'];
      for (const decision of decisions) {
        card.append(action(decisionLabel(decision), () => submit({ id: request.id, decision }, card), decision === 'accept' ? 'primary' : ''));
      }
    }
    fragment.append(card);
  }
  container.replaceChildren(fragment);
}
