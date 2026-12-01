'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { send, jsonBody } = require('./http');
const { fail, selection } = require('./state');

const filename = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}\.json$/;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const finished = new Set(['completed', 'cancelled', 'stopped']);
const now = () => new Date().toISOString();

function validateDefinition(source, projects) {
  if (typeof source !== 'string' || Buffer.byteLength(source) > 128 * 1024) throw fail(400, '工作流定义最多 128 KiB。');
  let value;
  try { value = JSON.parse(source); } catch { throw fail(400, '请填写有效的 JSON 工作流定义。'); }
  if (!value || Array.isArray(value) || typeof value !== 'object') throw fail(400, '工作流定义必须是 JSON 对象。');
  const fields = new Set(['name', 'title', 'version', 'projectId', 'sandbox', 'model', 'effort', 'serviceTier', 'steps']);
  if (Object.keys(value).some(key => !fields.has(key))) throw fail(400, '工作流定义包含未知字段。');
  if (typeof value.name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(value.name)) throw fail(400, '工作流名称请使用 1 到 80 个字母、数字、横线或下划线。');
  if (!Number.isInteger(value.version) || value.version < 1 || value.version > 1_000_000) throw fail(400, '工作流版本必须是正整数。');
  if (!projects.has(value.projectId)) throw fail(400, '请选择服务已配置的项目。');
  if (value.title !== undefined && (typeof value.title !== 'string' || !value.title.trim() || value.title.length > 150)) throw fail(400, '工作流标题最多 150 个字符。');
  if (!Array.isArray(value.steps) || !value.steps.length || value.steps.length > 32) throw fail(400, '工作流需要 1 到 32 个步骤。');
  const names = new Set();
  for (const step of value.steps) {
    if (!step || Array.isArray(step) || typeof step !== 'object' || !['agent', 'approval'].includes(step.type)) throw fail(400, '步骤类型支持 agent 和 approval。');
    const allowed = step.type === 'agent' ? ['name', 'type', 'prompt'] : ['name', 'type', 'question'];
    if (Object.keys(step).some(key => !allowed.includes(key))) throw fail(400, '工作流步骤包含未知字段。');
    if (typeof step.name !== 'string' || !step.name.trim() || step.name.length > 100 || names.has(step.name)) throw fail(400, '每个步骤需要唯一名称，最多 100 个字符。');
    names.add(step.name);
    const text = step.type === 'agent' ? step.prompt : step.question;
    if (typeof text !== 'string' || !text.trim() || text.length > 32_768) throw fail(400, '步骤任务或确认问题需要 1 到 32,768 个字符。');
  }
  return { ...value, ...selection(value), title: value.title || value.name };
}

function createWorkflowSurface({ sessions, config, reportError = () => {} }) {
  const directory = path.join(config.stateDir, 'workflows');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (fs.realpathSync(directory) !== directory) throw new Error('工作流状态目录必须是独立的真实目录。');
  const statePath = path.join(directory, 'state.json');
  const state = fs.existsSync(statePath)
    ? JSON.parse(fs.readFileSync(statePath, { encoding: 'utf8', flag: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW }))
    : { revision: 0, definitions: {}, runs: [] };
  const jobs = new Map();
  const cancellations = new Map();
  let closed = false;

  function persist() {
    const temporary = path.join(directory, '.state-' + randomUUID() + '.tmp');
    try {
      fs.writeFileSync(temporary, JSON.stringify(state), { mode: 0o600, flag: 'wx' });
      fs.renameSync(temporary, statePath);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }

  function publicRun(run) {
    const { definition, steps, nextStep, question, requestId, ...result } = run;
    return result;
  }

  function snapshot() {
    return {
      workflows: Object.values(state.definitions).map(({ definition }) => ({
        name: definition.name, version: definition.version, triggers: [],
      })),
      runs: state.runs.map(publicRun).reverse(),
      questions: state.runs.filter(run => run.question && run.status === 'waiting').map(run => run.question),
      definition: { revision: state.revision, problem: null },
    };
  }

  function counts() {
    return {
      needsYou: state.runs.filter(run => run.status === 'paused' || run.status === 'waiting').length,
      active: state.runs.filter(run => !finished.has(run.status)).length,
      total: state.runs.length,
    };
  }

  function definitions() {
    return {
      directory, single: false, revision: state.revision, problem: null, problems: [],
      files: Object.entries(state.definitions).map(([name, record]) => ({
        name, source: record.source, workflows: [`${record.definition.name}@${record.definition.version}`], problems: [],
      })),
    };
  }

  function getRun(id) {
    const run = state.runs.find(item => item.runId === id);
    if (!run) throw fail(404, '找不到这次工作流运行。');
    return run;
  }

  function detail(id) {
    const run = getRun(id);
    return { run: publicRun(run), steps: run.steps.map(({ creationId, messageId, turnId, nativeThreadId, ...step }) => step), references: [] };
  }

  function pause(run, error) {
    if (finished.has(run.status)) return;
    run.status = 'paused';
    run.detail = String(error.message || error).slice(0, 2000);
    run.pauses += 1;
    run.updatedAt = now();
    persist();
  }

  function stepRecord(step) {
    return {
      name: step.name, kind: step.type === 'agent' ? 'agent' : 'ask', status: 'running', attempts: 1,
      detail: step.type === 'agent' ? step.prompt : step.question, threadId: null, environmentId: null,
      result: null, said: null, startedAt: now(), endedAt: null,
      creationId: randomUUID(), messageId: randomUUID(), turnId: null, nativeThreadId: null,
    };
  }

  async function advance(run) {
    if (closed || run.status !== 'running') return;
    const spec = run.definition.steps[run.nextStep];
    if (!spec) {
      run.status = 'completed';
      run.result = run.steps.at(-1)?.result ?? null;
      run.detail = null;
      run.endedAt = run.updatedAt = now();
      persist();
      return;
    }
    let step = run.steps[run.nextStep];
    if (!step) {
      step = stepRecord(spec);
      run.steps.push(step);
      run.updatedAt = now();
      persist();
    }
    if (spec.type === 'approval') {
      run.status = 'waiting';
      run.detail = spec.question;
      run.question = {
        runId: run.runId, name: step.name, request: { title: spec.question, choices: ['继续', '停止'] },
        askedAt: step.startedAt,
        thread: run.steps.slice(0, -1).findLast(item => item.threadId)?.threadId
          ? { threadId: run.steps.slice(0, -1).findLast(item => item.threadId).threadId, environmentId: null } : null,
      };
      run.updatedAt = now();
      persist();
      return;
    }
    if (!step.threadId) {
      const thread = await sessions.create({
        projectId: run.definition.projectId, workspace: 'project', name: `${run.title} · ${step.name}`.slice(0, 150),
        creationId: step.creationId, ...selection(run.definition),
      });
      step.threadId = thread.clientThreadId || thread.id;
      step.nativeThreadId = thread.id;
      run.updatedAt = now();
      persist();
    }
    if (closed || run.status !== 'running') return;
    const previous = run.steps.slice(0, run.nextStep).filter(item => item.result != null)
      .map(item => `${item.name}\n${typeof item.result === 'string' ? item.result : JSON.stringify(item.result)}`).join('\n\n');
    const prompt = previous ? `${spec.prompt}\n\n前面步骤的结果\n${previous.slice(-30_000)}` : spec.prompt;
    await sessions.mutate(step.nativeThreadId, 'message', {
      id: step.messageId, text: prompt, delivery: 'queue', ...selection(run.definition),
    });
    if (closed || run.status !== 'running') return;
    const message = sessions.state.message(step.messageId);
    if (['failed', 'uncertain', 'cancelled'].includes(message?.state)) throw new Error(message.error || '步骤消息未完成，请进入对应会话检查后恢复工作流。');
    let view = sessions.update(step.nativeThreadId);
    let turns = view.liveTurns || [];
    if (!turns.length && message?.state === 'sent') {
      view = await sessions.snapshot(step.nativeThreadId);
      turns = [...(view.turns || []), ...(view.liveTurns || [])];
    }
    if (closed || run.status !== 'running') return;
    const turn = step.turnId ? turns.find(item => item.id === step.turnId) : turns[0];
    if (!turn || ['queued', 'sending'].includes(message?.state)) return;
    if (!step.turnId) { step.turnId = turn.id; persist(); }
    if (turn.status === 'inProgress' || view.activeTurn) return;
    if (turn.status !== 'completed') throw new Error(turn.error?.message || '代理步骤已中断，请检查对应会话后恢复。');
    step.status = 'completed';
    // The linked Codex conversation retains the full reply. Bound the persisted workflow summary.
    step.result = (turn.items || []).filter(item => item.type === 'agentMessage').map(item => item.text || '').join('\n').slice(-12_000);
    step.endedAt = now();
    run.nextStep += 1;
    run.updatedAt = now();
    persist();
    if (!closed) queueMicrotask(() => schedule(run));
  }

  function schedule(run) {
    if (closed || run.status !== 'running' || jobs.has(run.runId)) return;
    const task = advance(run).catch(error => {
      reportError(error);
      pause(run, error);
    }).finally(() => jobs.delete(run.runId));
    jobs.set(run.runId, task);
  }

  function start(body) {
    if (typeof body.requestId !== 'string' || !uuid.test(body.requestId)) throw fail(400, '工作流启动编号无效。');
    const existing = state.runs.find(run => run.requestId === body.requestId);
    if (existing) {
      if (existing.workflow !== body.name) throw fail(409, '该启动编号已经用于其他工作流。');
      return { runId: existing.runId };
    }
    const record = Object.values(state.definitions).find(item => item.definition.name === body.name);
    if (!record) throw fail(404, '找不到这个工作流，请先保存定义。');
    if (state.runs.filter(run => !finished.has(run.status)).length >= 4) throw fail(429, '最多同时保留 4 个进行中的工作流。');
    if (state.runs.length >= 256) throw fail(409, '工作流运行记录已达到 256 条，请先管理已有记录。');
    const at = now();
    const run = {
      runId: randomUUID(), requestId: body.requestId, workflow: record.definition.name, version: record.definition.version,
      title: record.definition.title, status: 'running', detail: null, result: null, pauses: 0, retired: false,
      resumesAt: null, parentRunId: null, parentStep: null, startedAt: at, updatedAt: at, endedAt: null,
      definition: record.definition, steps: [], nextStep: 0, question: null,
    };
    state.runs.push(run);
    persist();
    schedule(run);
    return { runId: run.runId };
  }

  function save(body) {
    if (typeof body.name !== 'string' || !filename.test(body.name)) return { changed: false, problems: [{ message: '定义文件名需要以 .json 结尾。' }] };
    try {
      const definition = validateDefinition(body.source, config.projects);
      if (Object.entries(state.definitions).some(([name, record]) => name !== body.name && record.definition.name === definition.name)) throw fail(400, '另一个文件已经定义了同名工作流。');
      if (!state.definitions[body.name] && Object.keys(state.definitions).length >= 64) throw fail(400, '最多保存 64 个工作流定义。');
      state.definitions[body.name] = { source: body.source, definition };
      state.revision += 1;
      persist();
      return { changed: true, problems: [] };
    } catch (error) {
      if (!error.status) throw error;
      return { changed: false, problems: [{ message: error.message, file: body.name }] };
    }
  }

  async function cancel(run, reason) {
    if (finished.has(run.status) && run.status !== 'cancelled') return;
    if (cancellations.has(run.runId)) return cancellations.get(run.runId);
    const task = (async () => {
      if (run.status !== 'cancelled') {
        run.status = 'cancelled';
        run.detail = typeof reason === 'string' ? reason.slice(0, 2000) : '用户停止了工作流。';
        run.question = null;
        run.endedAt = run.updatedAt = now();
        persist();
      }
      // An in-flight step can still be creating its thread or enqueueing its message.
      await jobs.get(run.runId);
      const step = run.steps[run.nextStep];
      if (!step?.nativeThreadId) return;
      if (['queued', 'sending'].includes(sessions.state.message(step.messageId)?.state)) {
        await sessions.draining?.get(step.nativeThreadId);
      }
      const message = sessions.state.message(step.messageId);
      if (['queued', 'failed', 'uncertain'].includes(message?.state)) {
        await sessions.mutate(step.nativeThreadId, 'queue/cancel', { id: step.messageId });
      }
      const view = sessions.update(step.nativeThreadId);
      const ownTurnId = step.turnId || view.liveTurns?.[0]?.id;
      if (message?.state === 'sent' && view.activeTurn && view.activeTurn === ownTurnId) {
        await sessions.mutate(step.nativeThreadId, 'interrupt', {});
      }
    })().finally(() => cancellations.delete(run.runId));
    cancellations.set(run.runId, task);
    return task;
  }

  async function handle(req, res, url) {
    const action = url.pathname.slice('/api/remote/workflows/'.length);
    if (req.method === 'GET') {
      if (action === 'snapshot') return send(res, 200, snapshot());
      if (action === 'counts') return send(res, 200, counts());
      if (action === 'get') return send(res, 200, detail(url.searchParams.get('runId')));
      if (action === 'definitions') return send(res, 200, definitions());
    }
    if (req.method !== 'POST') throw fail(404, '找不到这个工作流操作。');
    const body = await jsonBody(req, 256 * 1024);
    if (action === 'save') return send(res, 200, save(body));
    if (action === 'delete') {
      if (typeof body.name !== 'string' || !filename.test(body.name)) throw fail(400, '工作流定义文件名无效。');
      const changed = Object.hasOwn(state.definitions, body.name);
      delete state.definitions[body.name];
      if (changed) { state.revision += 1; persist(); }
      return send(res, 200, { changed, problems: [] });
    }
    if (action === 'start') return send(res, 200, start(body));
    const run = getRun(body.runId);
    if (action === 'cancel') await cancel(run, body.reason);
    else if (action === 'answer') {
      if (run.status !== 'waiting' || body.name !== run.question?.name || !['继续', '停止'].includes(body.choice)) throw fail(409, '这个确认问题已经处理或回答无效。');
      if (body.choice === '停止') await cancel(run, body.reason);
      else {
        const step = run.steps[run.nextStep];
        step.status = 'completed';
        step.result = { choice: body.choice, ...(typeof body.reason === 'string' ? { reason: body.reason.slice(0, 2000) } : {}) };
        step.endedAt = now();
        run.question = null;
        run.nextStep += 1;
        run.status = 'running';
        run.detail = null;
        run.updatedAt = now();
        persist();
        schedule(run);
      }
    } else if (action === 'resume') {
      if (run.status !== 'paused') throw fail(409, '只有暂停的工作流可以恢复。');
      const step = run.steps[run.nextStep];
      if (step?.nativeThreadId) {
        const message = sessions.state.message(step.messageId);
        if (message?.state === 'uncertain') throw fail(409, '步骤消息结果尚未确定，请先进入对应会话检查。');
        if (message?.state === 'failed') await sessions.mutate(step.nativeThreadId, 'queue/retry', { id: step.messageId });
        if (step.turnId && message?.state === 'sent') {
          let view = sessions.update(step.nativeThreadId);
          let turn = (view.liveTurns || []).find(item => item.id === step.turnId);
          if (!turn) {
            view = await sessions.snapshot(step.nativeThreadId);
            turn = [...(view.turns || []), ...(view.liveTurns || [])].find(item => item.id === step.turnId);
          }
          if (!turn) throw fail(409, '步骤结果尚未确定，请先进入对应会话检查。');
          if (!['completed', 'inProgress'].includes(turn.status)) {
            Object.assign(step, stepRecord(run.definition.steps[run.nextStep]), { attempts: step.attempts + 1 });
          }
        }
      }
      run.status = 'running'; run.detail = null; run.updatedAt = now(); persist(); schedule(run);
    } else throw fail(404, '找不到这个工作流操作。');
    return send(res, 200, { ok: true });
  }

  const timer = setInterval(() => state.runs.forEach(schedule), 2000);
  timer.unref();
  queueMicrotask(() => state.runs.forEach(schedule));
  return {
    handle,
    async close() {
      closed = true;
      clearInterval(timer);
      await Promise.allSettled([...jobs.values(), ...cancellations.values()]);
    },
  };
}

module.exports = { createWorkflowSurface, validateDefinition };
