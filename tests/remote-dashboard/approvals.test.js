'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { approvalThreadId, approvalDetails, approvalReply } = require('../../scripts/lib/remote-dashboard/approvals');

function request(method, params = {}) {
  return { id: 42, method, params: { threadId: 'thread-1', turnId: 'turn-1', ...params } };
}

function bad(action) {
  assert.throws(action, error => error.status === 400);
}

test('approval display hides native request ids and preserves offered decisions', () => {
  const message = request('item/commandExecution/requestApproval', { command: 'pwd', availableDecisions: ['accept', 'decline'], _meta: { secret: 'private' } });
  const details = approvalDetails(message, 'public-id');
  assert.equal(details.id, 'public-id');
  assert.equal(details.params.command, 'pwd');
  assert.equal(details.params._meta, undefined);
  assert.deepEqual(details.params.availableDecisions, ['accept', 'decline']);
  assert.equal(approvalThreadId(message), 'thread-1');
  assert.deepEqual(approvalReply(message, { decision: 'accept' }), { decision: 'accept' });
  bad(() => approvalReply(message, { decision: 'acceptForSession' }));
});

test('execpolicy and network amendments only accept the proposals displayed by Codex', () => {
  const amendment = { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['git', 'status'] } };
  const message = request('item/commandExecution/requestApproval', { proposedExecpolicyAmendment: ['git', 'status'] });
  assert.deepEqual(approvalReply(message, { decision: amendment }), { decision: amendment });
  bad(() => approvalReply(message, { decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['sh'] } } }));
  const network = { applyNetworkPolicyAmendment: { network_policy_amendment: { host: 'example.com', action: 'allow' } } };
  const managed = request('item/commandExecution/requestApproval', { availableDecisions: ['accept', network] });
  assert.deepEqual(approvalReply(managed, { decision: network }), { decision: network });
  bad(() => approvalReply(managed, { decision: 'cancel' }));
});

test('file changes require a valid explicit decision', () => {
  const message = request('item/fileChange/requestApproval');
  assert.deepEqual(approvalReply(message, { decision: 'decline' }), { decision: 'decline' });
  bad(() => approvalReply(message, {}));
  bad(() => approvalReply(message, { decision: 'approved_mcp_policy_amendment' }));
});

test('permissions can grant all requested permissions or a strict subset', () => {
  const permissions = { network: { enabled: true }, fileSystem: { read: ['/tmp/project'], write: ['/tmp/project/report'] } };
  const message = request('item/permissions/requestApproval', { permissions });
  assert.deepEqual(approvalReply(message, { decision: 'acceptForSession' }), { permissions, scope: 'session' });
  assert.deepEqual(approvalReply(message, { decision: 'decline' }), { permissions: {}, scope: 'turn' });
  assert.deepEqual(approvalReply(message, { decision: 'accept', permissions: { fileSystem: { read: ['/tmp/project'] } } }), { permissions: { fileSystem: { read: ['/tmp/project'] } }, scope: 'turn' });
  bad(() => approvalReply(message, { decision: 'accept', permissions: { fileSystem: { write: ['/'] } } }));
  bad(() => approvalReply(message, { decision: 'accept', permissions: { unknown: true } }));
});

test('user input accepts free text and rejects unknown or missing question ids', () => {
  const message = request('item/tool/requestUserInput', { questions: [{ id: 'choice', question: '选择', options: [{ label: '甲' }] }, { id: 'note', question: '说明' }] });
  assert.deepEqual(approvalReply(message, { answers: { choice: ['自定义'], note: { answers: ['说明'] } } }), { answers: { choice: { answers: ['自定义'] }, note: { answers: ['说明'] } } });
  bad(() => approvalReply(message, { answers: { choice: ['甲'] } }));
  bad(() => approvalReply(message, { answers: { choice: ['甲'], note: ['说明'], extra: ['value'] } }));
  bad(() => approvalReply(message, { answers: { choice: [7], note: ['说明'] } }));
});

test('MCP form acceptance validates typed fields, required keys and property boundaries', () => {
  const message = request('mcpServer/elicitation/request', { mode: 'form', requestedSchema: { type: 'object', properties: { name: { type: 'string', minLength: 2 }, age: { type: 'integer', minimum: 18 }, enabled: { type: 'boolean' } }, required: ['name', 'age'] } });
  assert.deepEqual(approvalReply(message, { decision: 'accept', content: { name: '用户', age: 20 } }), { action: 'accept', content: { name: '用户', age: 20 } });
  assert.deepEqual(approvalReply(message, { decision: 'cancel' }), { action: 'cancel', content: null });
  bad(() => approvalReply(message, { decision: 'accept', content: { name: '用户', age: '20' } }));
  bad(() => approvalReply(message, { decision: 'accept', content: { name: '用户', age: 17 } }));
  bad(() => approvalReply(message, { decision: 'accept', content: { name: '用户', age: 20, admin: true } }));
});

test('MCP URL flow acknowledges a displayed safe URL and rejects unsupported verification', () => {
  const message = request('mcpServer/elicitation/request', { mode: 'url', url: 'https://example.com/oauth' });
  assert.deepEqual(approvalReply(message, { decision: 'accept' }), { action: 'accept', content: null });
  const unsupported = request('mcpServer/elicitation/request', { mode: 'openai/userVerification', challenge: 'x' });
  assert.equal(approvalDetails(unsupported, 'x').params.supported, false);
  bad(() => approvalReply(unsupported, { decision: 'accept' }));
  assert.deepEqual(approvalReply(unsupported, { decision: 'decline' }), { action: 'decline', content: null });
});

test('legacy approval methods use their own native decisions', () => {
  const message = request('execCommandApproval', { conversationId: 'legacy', threadId: undefined });
  assert.equal(approvalThreadId(message), 'legacy');
  assert.deepEqual(approvalReply(message, { decision: 'accept' }), { decision: 'approved' });
  assert.deepEqual(approvalReply(message, { decision: 'acceptForSession' }), { decision: 'approved_for_session' });
  assert.deepEqual(approvalReply(message, { decision: 'decline' }), { decision: { denied: { rejection: '用户拒绝了此请求' } } });
  assert.deepEqual(approvalReply(message, { decision: 'cancel' }), { decision: 'abort' });
  bad(() => approvalReply(request('item/tool/call'), { decision: 'accept' }));
});

test('MCP schemas validate arrays, enums, formats and bounded patterns', () => {
  const schema = { type: 'object', required: ['tags', 'email', 'code'], properties: {
    tags: { type: 'array', minItems: 1, maxItems: 2, uniqueItems: true, items: { type: 'string', enum: ['甲', '乙'] } },
    email: { type: 'string', format: 'email' },
    code: { type: 'string', pattern: '^[A-Z]{2}$' },
    amount: { type: 'number', exclusiveMinimum: 0, maximum: 10, multipleOf: 0.5 },
    timestamp: { type: 'string', format: 'date-time' },
    date: { type: 'string', format: 'date' },
    website: { type: 'string', format: 'uri' },
  } };
  const message = request('mcpServer/elicitation/request', { mode: 'openai/form', requestedSchema: schema });
  const content = { tags: ['甲'], email: 'user@example.com', code: 'AB', amount: 0.5, timestamp: '2026-12-01T12:00:00Z', date: '2026-12-01', website: 'https://example.com/' };
  assert.equal(approvalReply(message, { decision: 'accept', content }).action, 'accept');
  for (const changes of [{ tags: ['甲', '甲'] }, { tags: ['丙'] }, { email: 'invalid' }, { code: 'abc' }, { amount: 0.3 }, { timestamp: 'invalid' }, { date: 'invalid' }, { website: 'javascript:alert(1)' }]) {
    bad(() => approvalReply(message, { decision: 'accept', content: { ...content, ...changes } }));
  }
  const broken = request('mcpServer/elicitation/request', { mode: 'form', requestedSchema: { ...schema, properties: { ...schema.properties, code: { type: 'string', pattern: '[' } } } });
  bad(() => approvalReply(broken, { decision: 'accept', content }));
});

test('MCP object combinations reject ambiguous values and unsafe properties', () => {
  const message = request('mcpServer/elicitation/request', { mode: 'form', requestedSchema: { type: 'object', properties: {
    choice: { anyOf: [{ const: '甲' }, { const: '乙' }] },
    count: { allOf: [{ type: 'integer' }, { minimum: 1 }], oneOf: [{ maximum: 2 }, { minimum: 4 }] },
    nested: { type: 'object', additionalProperties: { type: 'boolean' } },
  }, required: ['choice', 'count'] } });
  assert.equal(approvalReply(message, { decision: 'accept', content: { choice: '甲', count: 2, nested: { show: true } } }).action, 'accept');
  bad(() => approvalReply(message, { decision: 'accept', content: { choice: '丙', count: 2 } }));
  bad(() => approvalReply(message, { decision: 'accept', content: { choice: '甲', count: 3 } }));
  bad(() => approvalReply(message, { decision: 'accept', content: { choice: '甲', count: 2, nested: { show: 'true' } } }));
  bad(() => approvalReply(message, { decision: 'accept', content: JSON.parse('{"choice":"甲","count":2,"__proto__":{}}') }));
});

test('unsafe URLs are withheld from the browser and cannot be accepted', () => {
  const message = request('mcpServer/elicitation/request', { mode: 'url', url: 'javascript:alert(1)' });
  const detail = approvalDetails(message, 'p');
  assert.equal(detail.params.supported, false);
  assert.equal(detail.params.url, undefined);
  bad(() => approvalReply(message, { decision: 'accept' }));
  bad(() => approvalReply(message, { decision: 'acceptForSession' }));
  bad(() => approvalReply(message, null));
  assert.equal(approvalThreadId({}), null);
});
