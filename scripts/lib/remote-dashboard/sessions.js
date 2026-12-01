'use strict';

const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { approvalThreadId, approvalDetails, approvalReply } = require('./approvals');
const { fail, selection } = require('./state');
const { listBranches, prepareWorkspace, workingProject } = require('./worktrees');

const requestMethods = new Set([
  'item/commandExecution/requestApproval', 'item/fileChange/requestApproval',
  'item/tool/requestUserInput', 'mcpServer/elicitation/request', 'item/permissions/requestApproval',
  'applyPatchApproval', 'execCommandApproval',
]);

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const maxLiveItems = 40;
const tail = (text, size = 24 * 1024) => text.length > size ? '…\n' + text.slice(-size) : text;
const appError = error => !error.code || typeof error.code === 'number';
const now = () => Math.floor(Date.now() / 1000);

function title(value, fallback = '') {
  if (value == null || value === '') return fallback;
  if (typeof value !== 'string' || value.trim().length > 150 || !value.trim()) throw fail(400, '请输入 1 到 150 个字符的会话名。');
  return value.trim();
}

class RemoteSessions extends EventEmitter {
  constructor({ config, state, files, engine, reportError }) {
    super();
    this.setMaxListeners(0);
    Object.assign(this, { config, state, files, engine, reportError });
    this.runtime = new Map();
    this.requests = new Map();
    this.draining = new Map();
    this.mutations = new Map();
    this.creating = new Map();
    this.closed = false;
    this.streamId = randomUUID();
    this.engine.on('notification', this.onNotification = msg => this.guard(() => this.notification(msg)));
    this.engine.on('request', this.onRequest = msg => this.guard(() => this.request(msg)));
    this.engine.on('offline', this.onOffline = error => this.offline(error));
  }

  guard(callback) {
    try {
      callback();
    } catch (error) {
      this.reportError(error);
    }
  }

  project(id) {
    const project = this.config.projects.get(id);
    if (!project) throw fail(404, '找不到该项目。');
    return project;
  }

  verifyProject(project) {
    try {
      if (fs.realpathSync(project.path) === project.path && fs.statSync(project.path).isDirectory()) return;
    } catch (error) {
      if (error.code !== 'ENOENT') this.reportError(error);
    }
    throw fail(409, '项目路径已经变更或不可用，请检查服务配置。');
  }

  workingProject(thread) {
    const project = this.project(thread.projectId);
    this.verifyProject(project);
    return workingProject(this.config, project, thread);
  }

  branches(id) {
    const project = this.project(id);
    this.verifyProject(project);
    return listBranches(project);
  }

  start() {
    if (this.closed) return Promise.reject(fail(503, '会话服务正在关闭。'));
    if (this.starting) return this.starting;
    if (this.engine.ready) return Promise.resolve();
    this.starting = this.engine.start().then(() => {
      this.emit('online');
      for (const id of this.state.pendingThreads()) this.drain(id);
    }).finally(() => { this.starting = null; });
    return this.starting;
  }

  view(id) {
    if (!this.runtime.has(id)) this.runtime.set(id, { turns: new Map(), loaded: false, active: null, diff: '', goal: null });
    return this.runtime.get(id);
  }

  offline(error) {
    for (const live of this.runtime.values()) {
      live.loaded = false;
      live.active = null;
      live.turns.clear();
    }
    this.requests.clear();
    this.emit('offline', { message: 'Codex 连接已断开，工作记录保留在本机。' });
    if (!this.closed && error) this.reportError(error);
  }

  publish(id) {
    this.emit('thread:' + id);
    this.emit('session-list');
  }

  setTurn(live, turn) {
    const before = live.turns.get(turn.id);
    live.turns.set(turn.id, {
      ...before, ...turn,
      items: turn.items?.length ? latestItems(turn.items) : (before?.items || []),
      omittedItems: turn.items?.length ? Math.max(0, turn.items.length - maxLiveItems) : before?.omittedItems || 0,
    });
    while (live.turns.size > 2) live.turns.delete(live.turns.keys().next().value);
  }

  finishRequests(id, turnId) {
    for (const [key, request] of this.requests) {
      if (request.threadId === id && request.message.params?.turnId === turnId &&
          request.message.params.isBlocking !== false) this.requests.delete(key);
    }
  }

  notification({ method, params: p = {} }) {
    const id = p.threadId;
    if (!id || !this.runtime.has(id)) return;
    const live = this.view(id);
    if (method === 'turn/started' || method === 'turn/completed') {
      this.setTurn(live, p.turn);
      if (method === 'turn/started') {
        live.active = p.turn.id;
        live.diff = '';
      } else {
        if (live.active === p.turn.id) live.active = null;
        this.finishRequests(id, p.turn.id);
        this.drain(id);
      }
    } else if (method === 'serverRequest/resolved') {
      this.requests.delete(id + ':' + String(p.requestId));
    } else if (method === 'turn/diff/updated') {
      live.diff = tail(p.diff || '', 256 * 1024);
    } else if (method === 'thread/goal/updated' || method === 'thread/goal/cleared') {
      live.goal = p.goal ?? null;
    } else if (method === 'thread/tokenUsage/updated') {
      live.tokenUsage = p.tokenUsage;
    } else if (method === 'item/started' || method === 'item/completed') {
      changeItem(live, p.turnId, p.item.id, () => boundedItem(p.item));
    } else if (typeof p.delta === 'string' && p.itemId && p.turnId) {
      if (!appendDelta(live, method, p)) return;
    } else {
      return;
    }
    this.publish(id);
  }

  request(message) {
    const id = approvalThreadId(message);
    if (!requestMethods.has(message.method) || !id || !this.runtime.has(id)) {
      this.engine.reject(message.id, { code: -32601, message: 'This client cannot handle the request.' });
      return;
    }
    const publicId = id + ':' + String(message.id);
    this.requests.set(publicId, { threadId: id, message, details: approvalDetails(message, publicId) });
    this.publish(id);
  }

  async bootstrap(csrf) {
    let models = [];
    let modelDefaults = {};
    let ready = false;
    try {
      await this.start();
      const [result, configResult] = await Promise.all([
        this.engine.call('model/list', { limit: 100 }),
        this.engine.call('config/read', { includeLayers: false }, { timeout: 3000 }).catch(() => null),
      ]);
      models = result.data || [];
      const config = configResult?.config;
      if (config) {
        modelDefaults = { model: config.model, effort: config.model_reasoning_effort, serviceTier: config.service_tier };
      }
      ready = true;
    } catch (error) {
      this.reportError(error);
    }
    return {
      ...this.sessionList(), models, modelDefaults,
      engine: ready ? 'ready' : 'offline', csrf,
    };
  }

  sessionList() {
    return {
      projects: [...this.config.projects.values()],
      threads: this.state.threads().map(thread => ({ ...thread, active: Boolean(this.runtime.get(thread.id)?.active) })),
    };
  }

  async skillList(id, thread) {
    const project = thread ? this.workingProject(thread) : this.project(id);
    this.verifyProject(project);
    await this.start();
    const result = await this.engine.call('skills/list', { cwds: [project.path] });
    return (result.data || []).flatMap(group => group.skills || []).filter(skill => skill.enabled !== false);
  }

  async create(body) {
    const project = this.project(body.projectId);
    const options = selection(body);
    const name = title(body.name, '新会话');
    const workspace = body.workspace ?? 'project';
    if (!['project', 'worktree'].includes(workspace)) throw fail(400, '工作区类型无效。');
    const baseBranch = workspace === 'worktree' ? body.baseBranch ?? null : null;
    if (baseBranch !== null && (typeof baseBranch !== 'string' || baseBranch.length > 256)) throw fail(400, '基准分支无效。');
    if (body.clientThreadId != null && body.clientThreadId !== body.creationId) throw fail(400, '会话界面编号无效。');
    if (body.creationId == null) return this.createNew(body, project, options, name);
    const createdOptions = body.clientThreadId == null ? options : { ...options, clientThreadId: String(body.clientThreadId).toLowerCase() };
    return this.createOnce(body.creationId, { projectId: project.id, workspace, baseBranch, ...createdOptions },
      id => this.createNew(body, project, createdOptions, name, id));
  }

  async createOnce(requestId, signature, create) {
    if (typeof requestId !== 'string' || !uuid.test(requestId)) throw fail(400, '会话创建编号无效。');
    const creationId = requestId.toLowerCase();
    if ((signature.clientThreadId || signature.forkOf) && this.state.threads().some(thread => thread.id === creationId)) {
      throw fail(409, '该界面会话编号已被使用。');
    }
    const spec = JSON.stringify(signature);
    const active = this.creating.get(creationId);
    if (active) {
      if (active.spec !== spec) throw fail(409, '该创建编号已用于其他会话设置。');
      return active.promise;
    }
    const previous = this.state.reserveThreadCreation(creationId, spec);
    if (previous) {
      if (previous.spec !== spec) throw fail(409, '该创建编号已用于其他会话设置。');
      if (previous.threadId) return this.state.thread(previous.threadId);
      throw fail(409, '该会话的创建结果尚未确认，请刷新会话列表后检查。');
    }
    const promise = create(creationId).finally(() => this.creating.delete(creationId));
    this.creating.set(creationId, { spec, promise });
    return promise;
  }

  async createNew(body, project, options, name, creationId) {
    let prepared;
    let attempted = false;
    let accepted = false;
    try {
      this.verifyProject(project);
      await this.start();
      prepared = await prepareWorkspace(this.config, project, body);
      if (this.closed) throw fail(503, '会话服务正在关闭。');
      attempted = true;
      const result = await this.engine.call('thread/start', this.nativeSettings({ ...project, path: prepared.data.workingDir }, options));
      accepted = true;
      const thread = this.register(result, project, { ...options, ...prepared.data, pinned: false }, name, creationId);
      if (body.name) await this.engine.call('thread/name/set', { threadId: thread.id, name }).catch(this.reportError);
      return thread;
    } catch (error) {
      // A transport failure may have created a native session that still uses this directory.
      if (!accepted && (!attempted || typeof error.code === 'number')) {
        await prepared?.cleanup().catch(cleanupError => this.reportError(cleanupError));
        if (creationId) {
          this.state.releaseThreadCreation(creationId);
          error.publicCode = 'thread_creation_retryable';
        }
      }
      throw error;
    }
  }

  nativeSettings(project, options) {
    return {
      cwd: project.path,
      runtimeWorkspaceRoots: [project.path],
      approvalPolicy: 'on-request',
      sandbox: options.sandbox,
      ...(options.model ? { model: options.model } : {}),
      ...(Object.hasOwn(options, 'serviceTier') ? { serviceTier: options.serviceTier } : {}),
    };
  }

  register(result, project, options, name, creationId) {
    const native = result.thread;
    const thread = this.state.saveCreatedThread({
      ...options,
      id: native.id, name, projectId: project.id, archived: false, preview: native.preview || '',
      model: options.model || result.model || native.model || null,
      effort: options.effort || result.reasoningEffort || null,
      createdAt: native.createdAt ?? now(), updatedAt: native.updatedAt ?? now(),
    }, creationId);
    const live = this.view(native.id);
    live.loaded = true;
    this.publish(native.id);
    return thread;
  }

  async activate(thread) {
    const live = this.view(thread.id);
    const project = this.workingProject(thread);
    await this.start();
    if (live.loaded) return;
    if (!live.loading) {
      live.loading = this.engine.call('thread/resume', {
        threadId: thread.id, excludeTurns: true, ...this.nativeSettings(project, thread),
      }).then(() => { live.loaded = true; }).finally(() => { live.loading = null; });
    }
    await live.loading;
  }

  async history(id, cursor) {
    this.state.thread(id);
    await this.start();
    const page = await this.engine.call('thread/turns/list', {
      threadId: id, limit: 12, itemsView: 'full', sortDirection: 'desc',
      ...(cursor ? { cursor } : {}),
    });
    return { turns: [...(page.data || [])].reverse().map(turn => this.publicTurn(turn)), nextCursor: page.nextCursor ?? null };
  }

  publicTurn(turn) {
    return this.files.publicTurn(turn, id => this.state.attachment(id));
  }

  update(id) {
    const thread = this.state.thread(id);
    const live = this.view(id);
    return {
      thread, streamId: this.streamId, activeTurn: live.active,
      liveTurns: [...live.turns.values()].map(turn => this.publicTurn(turn)),
      requests: [...this.requests.values()].filter(request => request.threadId === id).map(request => request.details),
      queue: this.state.queue(id).map(({ id: messageId, text, createdAt, state, error }) =>
        ({ id: messageId, text, createdAt, state, error })),
      diff: live.diff, goal: live.goal, tokenUsage: live.tokenUsage ?? null,
    };
  }

  async snapshot(id) {
    this.state.thread(id);
    const live = this.view(id);
    const page = await this.history(id);
    const goal = await this.engine.call('thread/goal/get', { threadId: id }).catch(error => {
      if (error.code !== -32601) this.reportError(error);
      return {};
    });
    live.goal = goal.goal ?? live.goal;
    return { ...this.update(id), ...page };
  }

  mutate(id, action, body) {
    const previous = this.mutations.get(id) || Promise.resolve();
    const promise = previous.catch(() => {}).then(() => this.performMutation(id, action, body));
    this.mutations.set(id, promise);
    return promise.finally(() => { if (this.mutations.get(id) === promise) this.mutations.delete(id); });
  }

  async performMutation(id, action, body) {
    const thread = this.state.thread(id);
    switch (action) {
      case 'message': return this.enqueue(thread, body);
      case 'interrupt': return this.interrupt(thread);
      case 'settings': return this.saveSettings(thread, body);
      case 'approval': return this.answer(thread, body);
      case 'rename': return this.rename(thread, body);
      case 'archive': return this.archive(thread, body);
      case 'pin': return this.pin(thread, body);
      case 'fork': return this.fork(thread, body);
      case 'queue/cancel': return this.editQueue(thread, body, false);
      case 'queue/retry': return this.editQueue(thread, body, true);
      case 'goal': return this.goal(thread, body);
      default: throw fail(404, '找不到该操作。');
    }
  }

  ensureWritable(thread) {
    if (thread.archived) throw fail(409, '请先恢复已归档的会话。');
  }

  enqueue(thread, body) {
    this.ensureWritable(thread);
    if (typeof body.id !== 'string' || !uuid.test(body.id)) throw fail(400, '消息编号无效。');
    const repeated = this.state.message(body.id);
    if (repeated) {
      if (repeated.threadId !== thread.id) throw fail(409, '该消息编号已被使用。');
      return { id: repeated.id, state: repeated.state };
    }
    const text = body.text ?? '';
    if (typeof text !== 'string' || text.length > 65_536) throw fail(400, '消息文字最多支持 65,536 个字符。');
    if (!text.trim() && !body.attachments?.length && !body.skills?.length) throw fail(400, '请输入消息或添加附件。');
    const delivery = body.delivery ?? 'queue';
    if (!['queue', 'steer'].includes(delivery)) throw fail(400, '发送方式无效。');
    const active = this.view(thread.id).active;
    if (delivery === 'steer' && !active) throw fail(409, '没有运行中的任务可追加指令。');
    if (this.state.queue(thread.id).length >= 60) throw fail(429, '队列已满，请取消或处理已有项。');
    const skills = body.skills ?? [];
    if (!Array.isArray(skills) || skills.length > 8 ||
        skills.some(name => typeof name !== 'string' || !name || name.length > 160)) throw fail(400, '技能选择无效。');
    const options = selection(body, thread);
    const attachments = this.files.accept(body.attachments);
    const message = { id: body.id, threadId: thread.id, text, options, skills, attachments, delivery, expectedTurnId: active, createdAt: now(), state: 'queued' };
    try {
      this.state.saveMessage(message);
    } catch (error) {
      this.files.remove(attachments);
      throw error;
    }
    this.state.saveThread({ ...thread, ...options });
    this.publish(thread.id);
    if (delivery === 'steer') return this.deliverSteering(thread, message);
    this.drain(thread.id);
    return { id: message.id, state: 'queued' };
  }

  async renderInput(thread, message) {
    const referenced = message.attachments.filter(item => !item.mime.startsWith('image/'));
    const text = message.text + referenced.map(item =>
      '\n\n用户上传的文件 ' + JSON.stringify(item.name) + ' 保存在 ' + item.path + '。请按任务需要读取。'
    ).join('');
    const items = text.trim() ? [{ type: 'text', text }] : [];
    for (const file of message.attachments) if (file.mime.startsWith('image/')) items.push({ type: 'localImage', path: file.path });
    if (message.skills.length) {
      const available = await this.skillList(thread.projectId, thread);
      for (const name of message.skills) {
        const selected = available.find(skill => skill.name === name);
        if (!selected?.path) throw fail(400, '当前项目中找不到技能 ' + name + '。');
        items.push({ type: 'text', text: '$' + selected.name });
        items.push({ type: 'skill', name: selected.name, path: selected.path });
      }
    }
    return items;
  }

  async deliverSteering(thread, message) {
    try {
      await this.activate(thread);
      const input = await this.renderInput(thread, message);
      if (this.state.message(message.id)?.state !== 'queued') return { id: message.id, state: 'failed' };
      await this.deliver(thread, message, () => this.engine.call('turn/steer', {
        threadId: thread.id, expectedTurnId: message.expectedTurnId, input, clientUserMessageId: message.id,
      }));
    } catch (error) {
      if (this.state.message(message.id)?.state === 'queued') this.state.changeMessage(message, 'failed', error.message);
      this.publish(thread.id);
    }
    return { id: message.id, state: this.state.message(message.id).state };
  }

  drain(id) {
    if (this.closed || this.draining.has(id) || this.view(id).active ||
        !this.state.pending(id) || this.state.hasUncertain(id) || this.state.thread(id).archived) return;
    const task = this.drainOne(id).catch(error => this.reportError(error)).finally(() => {
      this.draining.delete(id);
      if (!this.closed && this.engine.ready) this.drain(id);
    });
    this.draining.set(id, task);
  }

  async drainOne(id) {
    const thread = this.state.thread(id);
    if (thread.archived) return;
    const message = this.state.pending(id);
    try {
      if (message.delivery === 'steer') {
        this.state.changeMessage(message, 'failed', '追加指令原本针对的任务已经断开。');
        return;
      }
      await this.activate(thread);
      const input = await this.renderInput(thread, message);
      if (this.state.message(message.id)?.state !== 'queued') return;
      const live = this.view(id);
      if (live.active || this.state.thread(id).archived) return;
      const project = this.workingProject(thread);
      const options = message.options;
      const sandboxPolicy = options.sandbox === 'read-only' ? { type: 'readOnly' } : {
        type: 'workspaceWrite', writableRoots: [project.path], excludeSlashTmp: true, excludeTmpdirEnvVar: true,
      };
      const model = Object.hasOwn(options, 'model') ? options.model : thread.model;
      const collaborationMode = model ? {
        mode: options.mode, settings: { model, reasoning_effort: options.effort, developer_instructions: null },
      } : undefined;
      const result = await this.deliver(thread, message, () => this.engine.call('turn/start', {
        threadId: id, input, clientUserMessageId: message.id, sandboxPolicy,
        ...(model !== undefined ? { model } : {}),
        ...(collaborationMode ? { collaborationMode } : {}),
        ...(Object.hasOwn(options, 'effort') ? { effort: options.effort } : {}),
        ...(Object.hasOwn(options, 'serviceTier') ? { serviceTier: options.serviceTier } : {}),
      }));
      if (result?.turn && !live.turns.has(result.turn.id)) {
        this.setTurn(live, result.turn);
        if (result.turn.status === 'inProgress' && this.engine.ready) live.active = result.turn.id;
      }
    } catch (error) {
      if (this.state.message(message.id)?.state === 'queued') {
        this.state.changeMessage(message, 'failed', error.message);
      }
    } finally {
      this.publish(id);
    }
  }

  async deliver(thread, message, run) {
    this.state.changeMessage(message, 'sending');
    this.publish(thread.id);
    try {
      const result = await run();
      this.state.changeMessage(message, 'sent');
      const current = this.state.thread(thread.id);
      this.state.saveThread({ ...current, preview: message.text.trim().slice(0, 200), updatedAt: now() });
      return result;
    } catch (error) {
      this.state.changeMessage(message, appError(error) ? 'failed' : 'uncertain', error.message.slice(0, 1000));
      return null;
    } finally {
      this.publish(thread.id);
    }
  }

  async interrupt(thread) {
    if (!this.view(thread.id).active) throw fail(409, '当前没有运行中的任务。');
    await this.engine.call('turn/interrupt', { threadId: thread.id, turnId: this.view(thread.id).active });
    return { ok: true };
  }

  async answer(thread, body) {
    const request = this.requests.get(body.id);
    if (!request || request.threadId !== thread.id) throw fail(409, '该请求已结束或已经处理。');
    const result = approvalReply(request.message, body);
    await this.engine.respond(request.message.id, result);
    this.requests.delete(body.id);
    this.publish(thread.id);
    return { ok: true };
  }

  saveSettings(thread, body) {
    this.ensureWritable(thread);
    const updated = this.state.saveThread({ ...thread, ...selection(body, thread) });
    this.publish(thread.id);
    return { thread: updated };
  }

  async rename(thread, body) {
    const name = title(body.name);
    if (!name) throw fail(400, '请输入会话名称。');
    await this.start();
    await this.engine.call('thread/name/set', { threadId: thread.id, name });
    const updated = this.state.saveThread({ ...this.state.thread(thread.id), name });
    this.publish(thread.id);
    return { thread: updated };
  }

  pin(thread, body) {
    if (typeof body.pinned !== 'boolean') throw fail(400, '置顶选项无效。');
    const updated = this.state.saveThread({ ...thread, pinned: body.pinned });
    this.publish(thread.id);
    return { thread: updated };
  }

  async archive(thread, body) {
    if (typeof body.archived !== 'boolean') throw fail(400, '归档选项无效。');
    const id = thread.id;
    if (this.view(id).active || this.draining.has(id) || this.state.pending(id)) {
      throw fail(409, '请先停止正在执行的任务并清理队列。');
    }
    if (thread.archived !== body.archived) {
      await this.start();
      await this.engine.call(body.archived ? 'thread/archive' : 'thread/unarchive', { threadId: id });
      if (body.archived) this.view(id).loaded = false;
    }
    const updated = this.state.saveThread({ ...thread, archived: body.archived });
    this.publish(id);
    return { thread: updated };
  }

  async fork(thread, body) {
    if (body.turnId != null && (typeof body.turnId !== 'string' || body.turnId.length > 128)) throw fail(400, '分支位置无效。');
    const name = title(body.name, thread.name.slice(0, 146) + '（分支）');
    const create = async creationId => {
      let attempted = false;
      let accepted = false;
      try {
        const project = this.workingProject(thread);
        await this.start();
        attempted = true;
        const result = await this.engine.call('thread/fork', {
          threadId: thread.id, excludeTurns: true, ...this.nativeSettings(project, thread),
          ...(body.turnId ? { lastTurnId: body.turnId } : {}),
        });
        accepted = true;
        const created = this.register(result, project, {
          ...selection({}, thread), workingDir: project.path, workspace: thread.workspace || 'project',
          baseBranch: thread.baseBranch || null, branch: thread.branch || null, pinned: false,
          ...(creationId ? { clientThreadId: creationId } : {}),
        }, name, creationId);
        if (body.name) await this.engine.call('thread/name/set', { threadId: created.id, name }).catch(this.reportError);
        return created;
      } catch (error) {
        if (creationId && !accepted && (!attempted || typeof error.code === 'number')) this.state.releaseThreadCreation(creationId);
        throw error;
      }
    };
    const created = body.clientThreadId == null ? await create() : await this.createOnce(body.clientThreadId, {
      forkOf: thread.id, turnId: body.turnId ?? null,
    }, create);
    return { thread: created };
  }

  editQueue(thread, body, retry) {
    const message = typeof body.id === 'string' && this.state.message(body.id);
    if (!message || message.threadId !== thread.id) throw fail(404, '找不到这条队列消息。');
    if ((retry && !['failed', 'uncertain'].includes(message.state)) ||
        (!retry && !['queued', 'failed', 'uncertain'].includes(message.state))) {
      throw fail(409, '这条消息的状态已经变化。');
    }
    if (retry) this.ensureWritable(thread);
    this.state.changeMessage(retry ? { ...message, delivery: 'queue', expectedTurnId: null } : message,
      retry ? 'queued' : 'cancelled');
    this.publish(thread.id);
    this.drain(thread.id);
    return { ok: true };
  }

  async goal(thread, body) {
    this.ensureWritable(thread);
    if (body.clear !== true && typeof body.objective !== 'string' && !['paused', 'active'].includes(body.status)) {
      throw fail(400, '请输入任务目标或有效的目标状态。');
    }
    if (body.objective !== undefined && (typeof body.objective !== 'string' || !body.objective.trim() || body.objective.length > 4000)) {
      throw fail(400, '任务目标最多支持 4,000 个字符。');
    }
    if (body.status !== undefined && !['paused', 'active'].includes(body.status)) throw fail(400, '目标状态无效。');
    await this.activate(thread);
    const result = await this.engine.call(body.clear ? 'thread/goal/clear' : 'thread/goal/set', {
      threadId: thread.id,
      ...(body.clear ? {} : { objective: body.objective, status: body.status }),
    });
    this.view(thread.id).goal = body.clear ? null : result.goal;
    this.publish(thread.id);
    return { goal: this.view(thread.id).goal ?? null };
  }

  async close() {
    this.closed = true;
    await this.engine.close();
    await Promise.allSettled([...this.mutations.values(), ...this.draining.values(), ...[...this.creating.values()].map(item => item.promise)]);
    this.engine.off('notification', this.onNotification);
    this.engine.off('request', this.onRequest);
    this.engine.off('offline', this.onOffline);
  }
}

function boundedItem(item) {
  if (typeof item.aggregatedOutput === 'string') return { ...item, aggregatedOutput: tail(item.aggregatedOutput) };
  if (item.type === 'fileChange' && Array.isArray(item.changes)) {
    return { ...item, changes: item.changes.slice(0, 12).map(change =>
      ({ ...change, diff: typeof change.diff === 'string' ? tail(change.diff, 4096) : change.diff })) };
  }
  if (item.type !== 'userMessage' && typeof item.text === 'string') return { ...item, text: tail(item.text) };
  if (item.type === 'reasoning' && Array.isArray(item.summary)) {
    return { ...item, summary: item.summary.slice(0, 12).map(text => tail(text, 2048)), content: [] };
  }
  if (item.type === 'mcpToolCall' && (item.result || item.arguments)) {
    return { ...item, result: null, arguments: null };
  }
  return item;
}

function latestItems(items) {
  if (items.length <= maxLiveItems) return items.map(boundedItem);
  const first = items.find(item => item.type === 'userMessage');
  const end = items.slice(first ? 1 - maxLiveItems : -maxLiveItems);
  return (first && !end.includes(first) ? [first, ...end] : end).map(boundedItem);
}

function changeItem(live, turnId, itemId, update) {
  if (!live.turns.has(turnId)) live.turns.set(turnId, { id: turnId, status: 'inProgress', items: [] });
  const turn = live.turns.get(turnId);
  const index = turn.items.findIndex(item => item.id === itemId);
  const changed = update(turn.items[index]);
  if (index < 0) turn.items.push(changed);
  else turn.items[index] = changed;
  if (turn.items.length > maxLiveItems) {
    turn.items = latestItems(turn.items);
    turn.omittedItems = (turn.omittedItems || 0) + 1;
  }
}

function appendDelta(live, method, p) {
  const types = {
    'item/agentMessage/delta': ['agentMessage', 'text'],
    'item/plan/delta': ['plan', 'text'],
    'item/commandExecution/outputDelta': ['commandExecution', 'aggregatedOutput'],
  };
  const fields = types[method];
  if (method === 'item/reasoning/summaryTextDelta') {
    changeItem(live, p.turnId, p.itemId, item => {
      const summary = [...(item?.summary || [])];
      const index = Math.min(p.summaryIndex || 0, 11);
      summary[index] = tail((summary[index] || '') + p.delta, 2048);
      return { id: p.itemId, type: 'reasoning', ...item, summary };
    });
    return true;
  }
  if (!fields) return false;
  const [type, field] = fields;
  changeItem(live, p.turnId, p.itemId, item => ({
    id: p.itemId, type, ...item, [field]: tail((item?.[field] || '') + p.delta),
  }));
  return true;
}

module.exports = { RemoteSessions };
