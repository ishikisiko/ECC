'use strict';

const { isDeepStrictEqual } = require('node:util');
const { runInNewContext } = require('node:vm');

const DEFAULT_DECISIONS = ['accept', 'acceptForSession', 'decline', 'cancel'];
const SUPPORTED_METHODS = new Set([
  'item/commandExecution/requestApproval', 'item/fileChange/requestApproval',
  'item/permissions/requestApproval', 'item/tool/requestUserInput',
  'mcpServer/elicitation/request', 'execCommandApproval', 'applyPatchApproval',
]);
const DISPLAY_FIELDS = [
  'threadId', 'turnId', 'itemId', 'conversationId', 'callId', 'command', 'cwd',
  'reason', 'kind', 'commandActions', 'parsedCmd', 'additionalPermissions',
  'networkApprovalContext', 'proposedExecpolicyAmendment',
  'proposedNetworkPolicyAmendments', 'grantRoot', 'fileChanges', 'permissions',
  'questions', 'isBlocking', 'autoResolutionMs', 'mode', 'message', 'serverName',
  'requestedSchema', 'url', 'elicitationId', 'startedAtMs', 'description', 'title',
];

function invalid(message) {
  return Object.assign(new Error(message), { status: 400 });
}

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function copy(value) {
  return structuredClone(value);
}

function approvalThreadId(message) {
  return message.params?.threadId || message.params?.conversationId || null;
}

function offeredDecisions(message) {
  const params = message.params || {};
  if (Array.isArray(params.availableDecisions)) return copy(params.availableDecisions);
  const decisions = [...DEFAULT_DECISIONS];
  if (message.method === 'item/commandExecution/requestApproval') {
    if (Array.isArray(params.proposedExecpolicyAmendment)) {
      decisions.push({ acceptWithExecpolicyAmendment: { execpolicy_amendment: copy(params.proposedExecpolicyAmendment) } });
    }
    for (const amendment of params.proposedNetworkPolicyAmendments || []) {
      decisions.push({ applyNetworkPolicyAmendment: { network_policy_amendment: copy(amendment) } });
    }
  }
  return decisions;
}

function safeHttpUrl(value) {
  try {
    return ['https:', 'http:'].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

function approvalDetails(message, publicId) {
  const source = message.params || {};
  const params = Object.fromEntries(DISPLAY_FIELDS.filter(key => source[key] !== undefined).map(key => [key, copy(source[key])]));
  const isMcp = message.method === 'mcpServer/elicitation/request';
  const supportedMode = ['form', 'openai/form', 'openaiForm', 'url'].includes(source.mode);
  params.supported = SUPPORTED_METHODS.has(message.method) && (!isMcp || supportedMode);
  if (source.mode === 'url' && !safeHttpUrl(source.url)) {
    delete params.url;
    params.supported = false;
  }
  params.availableDecisions = isMcp ? ['accept', 'decline', 'cancel'] : offeredDecisions(message);
  return { id: publicId, method: message.method, params };
}

function subset(value, requested, depth = 0) {
  if (depth > 16) return false;
  if (Array.isArray(value)) {
    return Array.isArray(requested) && value.every(item => requested.some(offered => isDeepStrictEqual(item, offered)));
  }
  if (object(value)) {
    return object(requested) && Object.entries(value).every(([key, item]) =>
      Object.hasOwn(requested, key) && subset(item, requested[key], depth + 1));
  }
  return isDeepStrictEqual(value, requested);
}

function permissionReply(params, body) {
  if (!DEFAULT_DECISIONS.includes(body.decision)) throw invalid('请选择有效的权限处理方式');
  if (['decline', 'cancel'].includes(body.decision)) return { permissions: {}, scope: 'turn' };
  const permissions = body.permissions === undefined ? params.permissions : body.permissions;
  if (!object(permissions) || !subset(permissions, params.permissions || {})) {
    throw invalid('授予的权限必须属于本次请求范围');
  }
  return { permissions: copy(permissions), scope: body.decision === 'acceptForSession' ? 'session' : 'turn' };
}

function userInputReply(params, body) {
  const questions = params.questions || [];
  if (!object(body.answers) || Object.keys(body.answers).length !== questions.length) {
    throw invalid('请回答本次请求中的所有问题');
  }
  const answers = Object.fromEntries(questions.map(question => {
    const answer = body.answers[question.id];
    const values = Array.isArray(answer) ? answer : answer?.answers;
    if (!Array.isArray(values) || values.length === 0 || values.length > 32 ||
        !values.every(value => typeof value === 'string' && value.length <= 32768)) {
      throw invalid('回答格式无效');
    }
    return [question.id, { answers: [...values] }];
  }));
  return { answers };
}

function typed(value, type) {
  if (type === 'object') return object(value);
  if (type === 'array') return Array.isArray(value);
  if (type === 'null') return value === null;
  if (type === 'integer') return Number.isSafeInteger(value);
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
  return ['string', 'boolean'].includes(type) && typeof value === type;
}

// MCP forms carry a JSON schema. Validate the supplied values before responding
// so malformed forms cannot silently become approval of a different value.
function matchesSchema(value, schema, depth = 0) {
  if (depth > 16 || schema === false) return false;
  if (schema === true) return true;
  if (!object(schema) || schema.$ref) return false;
  if (schema.type && ![].concat(schema.type).some(type => typed(value, type))) return false;
  if (schema.enum && !schema.enum.some(option => isDeepStrictEqual(value, option))) return false;
  if (Object.hasOwn(schema, 'const') && !isDeepStrictEqual(value, schema.const)) return false;
  if (schema.allOf && !schema.allOf.every(part => matchesSchema(value, part, depth + 1))) return false;
  if (schema.anyOf && !schema.anyOf.some(part => matchesSchema(value, part, depth + 1))) return false;
  if (schema.oneOf && schema.oneOf.filter(part => matchesSchema(value, part, depth + 1)).length !== 1) return false;
  if (typeof value === 'string') return stringMatches(value, schema);
  if (typeof value === 'number') return numberMatches(value, schema);
  if (Array.isArray(value)) return arrayMatches(value, schema, depth);
  if (object(value)) return objectMatches(value, schema, depth);
  return true;
}

function stringMatches(value, schema) {
  const length = Array.from(value).length;
  if (length > 32768 || (schema.minLength != null && length < schema.minLength) ||
      (schema.maxLength != null && length > schema.maxLength)) return false;
  if (schema.pattern) {
    try {
      // Bound regex execution because schemas may contain an expensive pattern.
      const matched = runInNewContext('new RegExp(pattern, \"u\").test(value)',
        { pattern: schema.pattern, value }, { timeout: 25 });
      if (!matched) return false;
    } catch {
      return false;
    }
  }
  if (schema.format === 'email') return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
  if (['uri', 'url'].includes(schema.format)) return safeHttpUrl(value);
  if (schema.format === 'date') return /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value));
  if (schema.format === 'date-time') return Number.isFinite(Date.parse(value));
  return true;
}

function numberMatches(value, schema) {
  return Number.isFinite(value) &&
    (schema.minimum == null || value >= schema.minimum) &&
    (schema.maximum == null || value <= schema.maximum) &&
    (schema.exclusiveMinimum == null || value > schema.exclusiveMinimum) &&
    (schema.exclusiveMaximum == null || value < schema.exclusiveMaximum) &&
    (schema.multipleOf == null || Math.abs(value / schema.multipleOf - Math.round(value / schema.multipleOf)) < 1e-8);
}

function arrayMatches(value, schema, depth) {
  if (value.length > 256 || (schema.minItems != null && value.length < schema.minItems) ||
      (schema.maxItems != null && value.length > schema.maxItems)) return false;
  if (schema.uniqueItems && new Set(value.map(item => JSON.stringify(item))).size !== value.length) return false;
  return !schema.items || value.every(item => matchesSchema(item, schema.items, depth + 1));
}

function objectMatches(value, schema, depth) {
  const properties = schema.properties || {};
  if ((schema.required || []).some(key => !Object.hasOwn(value, key))) return false;
  if (Object.keys(value).length > 256) return false;
  return Object.entries(value).every(([key, item]) => {
    if (['__proto__', 'prototype', 'constructor'].includes(key)) return false;
    if (Object.hasOwn(properties, key)) return matchesSchema(item, properties[key], depth + 1);
    // Elicitation schemas describe the permitted form fields. Additional keys
    // need an explicit additionalProperties declaration.
    return schema.additionalProperties !== undefined && matchesSchema(item, schema.additionalProperties, depth + 1);
  });
}

function mcpReply(message, body) {
  const params = message.params || {};
  const action = body.decision || body.action;
  if (!['accept', 'decline', 'cancel'].includes(action)) throw invalid('请选择有效的表单处理方式');
  if (action !== 'accept') return { action, content: null };
  if (!approvalDetails(message, '').params.supported) throw invalid('此验证方式需要支持它的客户端');
  if (params.mode === 'url') return { action, content: null };
  if (!object(body.content) || !matchesSchema(body.content, params.requestedSchema)) {
    throw invalid('表单内容未满足请求中的字段要求');
  }
  return { action, content: copy(body.content) };
}

function legacyReply(body) {
  const decisions = {
    accept: 'approved', acceptForSession: 'approved_for_session',
    decline: { denied: { rejection: '用户拒绝了此请求' } }, cancel: 'abort',
  };
  if (!Object.hasOwn(decisions, body.decision)) throw invalid('请选择有效的审批决定');
  return { decision: decisions[body.decision] };
}

function approvalReply(message, body) {
  if (!object(body)) throw invalid('审批回答格式无效');
  if (!SUPPORTED_METHODS.has(message.method)) throw invalid('此请求需要专用客户端处理');
  if (message.method === 'item/permissions/requestApproval') return permissionReply(message.params || {}, body);
  if (message.method === 'item/tool/requestUserInput') return userInputReply(message.params || {}, body);
  if (message.method === 'mcpServer/elicitation/request') return mcpReply(message, body);
  if (['execCommandApproval', 'applyPatchApproval'].includes(message.method)) return legacyReply(body);
  const offered = offeredDecisions(message);
  const decision = offered.find(value => isDeepStrictEqual(value, body.decision));
  if (decision === undefined) throw invalid('此审批决定未在本次请求中提供');
  return { decision: copy(decision) };
}

module.exports = { approvalThreadId, approvalDetails, approvalReply };
