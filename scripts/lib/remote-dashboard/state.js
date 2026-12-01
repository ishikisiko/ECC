'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const identifier = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,119}$/;
const effortValues = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const fail = (status, message) => Object.assign(new Error(message), { status });

function absolute(value, label) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) throw new Error(label + ' 必须是绝对路径。');
  return path.resolve(value);
}

function readConfig(config) {
  const port = config.port ?? 3456;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('监听端口无效。');
  let publicOrigin = null;
  if (config.publicOrigin) {
    const url = new URL(config.publicOrigin);
    if (url.protocol !== 'https:' || url.origin !== config.publicOrigin) throw new Error('publicOrigin 必须是完整的 HTTPS 站点来源。');
    publicOrigin = url.origin;
  }
  const stateDir = absolute(config.stateDir, 'stateDir');
  const codexHome = absolute(config.codexHome, 'codexHome');
  const key = fs.readFileSync(absolute(config.accessKeyFile, 'accessKeyFile'), 'utf8').trim();
  if (key.length < 32 || key.length > 256) throw new Error('登录密钥长度必须在 32 到 256 个字符之间。');
  const projects = new Map();
  if (!Array.isArray(config.projects) || !config.projects.length) throw new Error('至少需要配置一个项目。');
  for (const { id, name, path: projectPath } of config.projects) {
    if (typeof id !== 'string' || !identifier.test(id) || projects.has(id) || typeof name !== 'string' || !name.trim()) {
      throw new Error('项目必须有唯一 id 和可显示的名称。');
    }
    const canonical = fs.realpathSync(absolute(projectPath, '项目路径'));
    if (!fs.statSync(canonical).isDirectory()) throw new Error('项目路径必须指向目录。');
    projects.set(id, { id, name, path: canonical });
  }
  for (const dir of [stateDir, codexHome]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return {
    port, publicOrigin, stateDir, codexHome, key, projects,
    codexCommand: config.codexCommand || 'codex',
    sessionClientDir: config.sessionClientDir ? absolute(config.sessionClientDir, 'sessionClientDir') : null,
    control: config.control,
    memoryHome: config.memoryHome ? absolute(config.memoryHome, 'memoryHome') : null,
  };
}

function selection(input, current = {}) {
  const model = Object.hasOwn(input, 'model') ? input.model ?? null : current.model ?? null;
  const effort = Object.hasOwn(input, 'effort') ? input.effort ?? null : current.effort ?? null;
  const hasServiceTier = Object.hasOwn(input, 'serviceTier') || Object.hasOwn(current, 'serviceTier');
  const requestedTier = Object.hasOwn(input, 'serviceTier') ? input.serviceTier ?? null : current.serviceTier ?? null;
  const serviceTier = requestedTier === 'fast' ? 'priority' : requestedTier;
  const sandbox = input.sandbox ?? current.sandbox ?? 'workspace-write';
  const mode = input.mode ?? current.mode ?? 'default';
  if (model !== null && (typeof model !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,119}$/.test(model))) {
    throw fail(400, '模型名称无效。');
  }
  if (effort !== null && !effortValues.has(effort)) throw fail(400, '推理强度无效。');
  if (serviceTier !== null && !['default', 'priority', 'ultrafast'].includes(serviceTier)) throw fail(400, '服务速度无效。');
  if (!['workspace-write', 'read-only'].includes(sandbox)) throw fail(400, '工作区权限无效。');
  if (!['default', 'plan'].includes(mode)) throw fail(400, '会话模式无效。');
  return { model, effort, sandbox, mode, ...(hasServiceTier ? { serviceTier } : {}) };
}

class RemoteState {
  constructor(stateDir) {
    this.db = new DatabaseSync(path.join(stateDir, 'remote.sqlite'));
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS thread (
        id TEXT PRIMARY KEY, archived INTEGER NOT NULL, updated INTEGER NOT NULL, data TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS message (
        sequence INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, thread_id TEXT NOT NULL
          REFERENCES thread(id), state TEXT NOT NULL, data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS message_queue ON message(thread_id, state, sequence);
      CREATE TABLE IF NOT EXISTS attachment (
        id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES thread(id), data TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS browser_session (
        id TEXT PRIMARY KEY, issuer TEXT NOT NULL, origin TEXT NOT NULL,
        csrf TEXT NOT NULL, expires INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS thread_creation (
        id TEXT PRIMARY KEY, spec TEXT NOT NULL,
        thread_id TEXT REFERENCES thread(id)
      );
    `);
    this.db.prepare("UPDATE message SET state='uncertain' WHERE state='sending'").run();
  }

  browserSession(id, origin, now) {
    return this.db.prepare('SELECT csrf, expires FROM browser_session WHERE id=? AND origin=? AND expires>?').get(id, origin, now);
  }

  pruneBrowserSessions(issuer, now) {
    this.db.prepare('DELETE FROM browser_session WHERE expires<=? OR issuer<>?').run(now, issuer);
  }

  saveBrowserSession(session, previousId, now) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.pruneBrowserSessions(session.issuer, now);
      if (previousId) this.deleteBrowserSession(previousId);
      if (this.db.prepare('SELECT count(*) AS count FROM browser_session').get().count >= 256) {
        throw fail(429, '活动登录数过多，请先退出不用的设备。');
      }
      this.db.prepare('INSERT INTO browser_session (id, issuer, origin, csrf, expires) VALUES (?, ?, ?, ?, ?)').run(
        session.id, session.issuer, session.origin, session.csrf, session.expires,
      );
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  deleteBrowserSession(id) {
    this.db.prepare('DELETE FROM browser_session WHERE id=?').run(id);
  }

  thread(id) {
    const row = this.db.prepare('SELECT data FROM thread WHERE id=?').get(id);
    if (!row) throw fail(404, '找不到该会话。');
    return JSON.parse(row.data);
  }

  threads() {
    return this.db.prepare('SELECT data FROM thread ORDER BY archived, updated DESC').all().map(row => JSON.parse(row.data));
  }

  saveThread(thread) {
    this.db.prepare(`
      INSERT INTO thread (id, archived, updated, data) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET archived=excluded.archived, updated=excluded.updated, data=excluded.data
    `).run(thread.id, +thread.archived, thread.updatedAt, JSON.stringify(thread));
    return thread;
  }

  reserveThreadCreation(id, spec) {
    const inserted = this.db.prepare('INSERT OR IGNORE INTO thread_creation (id, spec) VALUES (?, ?)').run(id, spec);
    return inserted.changes ? null : this.db.prepare('SELECT spec, thread_id AS threadId FROM thread_creation WHERE id=?').get(id);
  }

  releaseThreadCreation(id) {
    this.db.prepare('DELETE FROM thread_creation WHERE id=? AND thread_id IS NULL').run(id);
  }

  saveCreatedThread(thread, creationId) {
    if (!creationId) return this.saveThread(thread);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.saveThread(thread);
      const linked = this.db.prepare('UPDATE thread_creation SET thread_id=? WHERE id=? AND thread_id IS NULL').run(thread.id, creationId);
      if (!linked.changes) throw fail(409, '会话创建记录已经变更，请刷新后重试。');
      this.db.exec('COMMIT');
      return thread;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  message(id) {
    return decodeMessage(this.db.prepare('SELECT state, data FROM message WHERE id=?').get(id));
  }

  saveMessage(message) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('INSERT INTO message (id, thread_id, state, data) VALUES (?, ?, ?, ?)').run(
        message.id, message.threadId, message.state, JSON.stringify(message));
      const insert = this.db.prepare('INSERT INTO attachment (id, thread_id, data) VALUES (?, ?, ?)');
      for (const file of message.attachments) insert.run(file.id, message.threadId, JSON.stringify(file));
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  changeMessage(message, state, error) {
    const updated = { ...message, state, error };
    this.db.prepare('UPDATE message SET state=?,data=? WHERE id=?').run(state, JSON.stringify(updated), message.id);
    return updated;
  }

  queue(threadId) {
    return this.db.prepare(`
      SELECT state, data FROM message WHERE thread_id=? AND state IN ('queued','sending','failed','uncertain')
      ORDER BY sequence LIMIT 60
    `).all(threadId).map(decodeMessage);
  }

  hasUncertain(threadId) {
    return Boolean(this.db.prepare("SELECT 1 FROM message WHERE thread_id=? AND state='uncertain' LIMIT 1").get(threadId));
  }

  pending(threadId) {
    return decodeMessage(this.db.prepare(
      "SELECT state, data FROM message WHERE thread_id=? AND state='queued' ORDER BY sequence LIMIT 1"
    ).get(threadId));
  }

  pendingThreads() {
    return this.db.prepare("SELECT DISTINCT thread_id AS id FROM message WHERE state='queued'").all().map(row => row.id);
  }

  attachment(id) {
    const row = this.db.prepare('SELECT thread_id, data FROM attachment WHERE id=?').get(id);
    return row ? { threadId: row.thread_id, ...JSON.parse(row.data) } : null;
  }

  close() {
    this.db.close();
  }
}

function decodeMessage(row) {
  return row ? { ...JSON.parse(row.data), state: row.state } : null;
}

module.exports = { RemoteState, readConfig, selection, fail, identifier };
