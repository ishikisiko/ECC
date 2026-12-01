'use strict';

const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');

const MAX_LINE_BYTES = 16 * 1024 * 1024;
const MAX_PENDING_CALLS = 256;
const DEFAULT_TIMEOUT_MS = 60000;

function offline(message = 'Codex 会话服务已断开') {
  return Object.assign(new Error(message), { code: 'EOFFLINE', status: 503 });
}

class CodexConnection extends EventEmitter {
  constructor({ command = 'codex', env = process.env, cwd = process.cwd() } = {}) {
    super();
    this.command = Array.isArray(command) ? [...command] : [command];
    this.env = { ...env };
    this.cwd = cwd;
    this.ready = false;
    this.pending = new Map();
    this.nextId = 1;
    this.child = null;
    this.starting = null;
  }

  async start() {
    if (this.ready) return;
    if (this.starting) return this.starting;
    const starting = this.initialize();
    this.starting = starting;
    try {
      await starting;
    } finally {
      if (this.starting === starting) this.starting = null;
    }
  }

  async initialize() {
    const child = spawn(this.command[0], [...this.command.slice(1), 'app-server', '--listen', 'stdio://'], {
      cwd: this.cwd,
      env: this.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;
    let buffer = Buffer.alloc(0);
    child.stderr.on('data', () => {});
    child.on('error', () => this.fail(child, offline('无法启动 Codex 会话服务')));
    child.stdin.on('error', () => this.fail(child, offline()));
    child.stdout.on('error', () => this.fail(child, offline()));
    child.once('exit', () => this.fail(child, offline()));
    child.stdout.on('data', data => {
      if (this.child !== child) return;
      buffer = Buffer.concat([buffer, data]);
      let end;
      while ((end = buffer.indexOf(10)) !== -1) {
        if (end > MAX_LINE_BYTES) return this.protocolFailure(child);
        const line = buffer.subarray(0, end).toString('utf8').trim();
        buffer = buffer.subarray(end + 1);
        if (line && !this.receive(child, line)) return;
      }
      if (buffer.length > MAX_LINE_BYTES) this.protocolFailure(child);
    });
    try {
      const result = await this.request('initialize', {
        clientInfo: { name: 'ecc_remote_dashboard', title: 'ECC 远程会话', version: '1.0.0' },
        capabilities: { experimentalApi: true, mcpServerOpenaiFormElicitation: true, requiredHumanApproval: true },
      }, 15000, child);
      this.write({ method: 'initialized' }, child);
      this.ready = true;
      return result;
    } catch (error) {
      this.fail(child, error);
      throw error;
    }
  }

  protocolFailure(child) {
    const error = Object.assign(new Error('Codex 返回了无效或过大的协议消息'), { code: 'EPROTOCOL', status: 502 });
    this.fail(child, error);
  }

  receive(child, line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      this.protocolFailure(child);
      return false;
    }
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      this.protocolFailure(child);
      return false;
    }
    if (typeof message.method === 'string') {
      this.emit(Object.hasOwn(message, 'id') ? 'request' : 'notification', message);
      return true;
    }
    const pending = this.pending.get(message.id);
    if (!pending) return true; // A timed-out call may still receive its reply.
    clearTimeout(pending.timer);
    this.pending.delete(message.id);
    if (message.error) {
      const error = Object.assign(new Error(message.error.message || 'Codex 请求失败'), {
        code: message.error.code,
        data: message.error.data,
        status: 502,
      });
      pending.reject(error);
    } else if (Object.hasOwn(message, 'result')) {
      pending.resolve(message.result);
    } else {
      const error = Object.assign(new Error('Codex 响应缺少结果'), { code: 'EPROTOCOL', status: 502 });
      pending.reject(error);
      this.fail(child, error);
      return false;
    }
    return true;
  }

  async call(method, params = {}, { timeout = DEFAULT_TIMEOUT_MS } = {}) {
    if (!this.ready || !this.child) throw offline();
    if (typeof method !== 'string' || !method) throw new TypeError('RPC method is required');
    return this.request(method, params, timeout, this.child);
  }

  request(method, params, timeout, child) {
    if (!Number.isFinite(timeout) || timeout <= 0) return Promise.reject(new TypeError('RPC timeout must be positive'));
    if (this.pending.size >= MAX_PENDING_CALLS) {
      return Promise.reject(Object.assign(new Error('Codex 请求过多，请稍后重试'), { code: 'EBUSY', status: 429 }));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Object.assign(new Error('Codex 请求超时，操作结果尚未确认'), { code: 'ETIMEDOUT', status: 504 }));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.write({ id, method, params }, child);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  write(message, child = this.child) {
    if (!child || child !== this.child || child.stdin.destroyed || child.stdin.writableEnded) throw offline();
    const encoded = JSON.stringify(message) + '\n';
    if (Buffer.byteLength(encoded) > MAX_LINE_BYTES) {
      throw Object.assign(new Error('Codex 请求内容过大'), { code: 'ETOOBIG', status: 413 });
    }
    if (child.stdin.writableLength > MAX_LINE_BYTES) {
      throw Object.assign(new Error('Codex 输入繁忙，请稍后重试'), { code: 'EBUSY', status: 429 });
    }
    child.stdin.write(encoded);
  }

  respond(id, result) {
    if (!this.ready) throw offline();
    this.write({ id, result });
  }

  reject(id, error) {
    if (!this.ready) throw offline();
    this.write({ id, error: { code: error.code ?? -32601, message: error.message || 'Unsupported request' } });
  }

  fail(child, error) {
    if (this.child !== child) return;
    this.child = null;
    this.ready = false;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    child.kill('SIGTERM');
    const timer = setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }, 1500);
    timer.unref();
    child.once('exit', () => clearTimeout(timer));
    this.emit('offline', error);
  }

  async close() {
    const child = this.child;
    if (!child) return;
    this.fail(child, offline('Codex 会话服务已关闭'));
    if (child.exitCode !== null || child.signalCode !== null) return;
    await new Promise(resolve => {
      const timer = setTimeout(resolve, 2000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
  }
}

module.exports = { CodexConnection };
