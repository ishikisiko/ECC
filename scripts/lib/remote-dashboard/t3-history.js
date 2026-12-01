'use strict';

const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { fail } = require('./state');

const threadPageSize = 40;
const messagePageSize = 80;
const maximumTextLength = 65536;
const maximumPageTextBytes = 768 * 1024;
const validId = value => typeof value === 'string' && /^[^\u0000-\u0020\u007f/\\]{1,512}$/u.test(value);
const visibleThread = `t.deleted_at IS NULL
  AND json_valid(t.payload_json)
  AND COALESCE(json_extract(t.payload_json, '$.lineage.relationshipToParent'), '') <> 'subagent'
  AND COALESCE(json_extract(t.payload_json, '$.lineage.sideChat'), 0) = 0
  AND COALESCE(json_extract(t.payload_json, '$.lineage.workflowStep'), 0) = 0`;
const threadColumns = `t.thread_id AS id, substr(t.title, 1, 512) AS title,
  substr(COALESCE(p.title, t.project_id), 1, 512) AS project,
  t.created_at AS createdAt, t.updated_at AS updatedAt,
  t.archived_at IS NOT NULL AS archived`;

function decodeCursor(cursor, kind, threadId) {
  if (cursor === undefined || cursor === null) return null;
  if (typeof cursor !== 'string' || cursor.length > 8192 || !/^[A-Za-z0-9_-]+$/.test(cursor)) {
    throw fail(400, '历史分页位置无效。');
  }
  try {
    const bytes = Buffer.from(cursor, 'base64url');
    const value = JSON.parse(bytes.toString('utf8'));
    if (bytes.toString('base64url') !== cursor || value.kind !== kind ||
        value.threadId !== threadId || !validId(value.id) || typeof value.at !== 'string' ||
        value.at.length > 40 || !Number.isFinite(Date.parse(value.at))) throw new Error();
    return value;
  } catch {
    throw fail(400, '历史分页位置无效。');
  }
}

function nextCursor(rows, size, kind, threadId, timestamp) {
  if (rows.length <= size) return null;
  return encodeCursor(rows[size - 1], kind, threadId, timestamp);
}

function encodeCursor(row, kind, threadId, timestamp) {
  return Buffer.from(JSON.stringify({ kind, threadId, id: row.id, at: row[timestamp] })).toString('base64url');
}

function descriptorMatches(port, version) {
  return new Promise(resolve => {
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request.destroy();
      resolve(result);
    };
    const request = http.get({ hostname: '127.0.0.1', port,
      path: '/.well-known/t3/environment', agent: false,
      headers: { accept: 'application/json' },
    }, response => {
      if (response.statusCode !== 200) return finish(false);
      let size = 0;
      const chunks = [];
      response.on('data', chunk => {
        size += chunk.length;
        if (size > 64 * 1024) return finish(false);
        chunks.push(chunk);
      });
      response.on('error', () => finish(false));
      response.on('end', () => {
        try {
          const descriptor = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          finish(descriptor.serverVersion === version && descriptor.orchestrationProtocolVersion === 2);
        } catch {
          finish(false);
        }
      });
    });
    request.on('error', () => finish(false));
    const timer = setTimeout(() => finish(false), 600);
    timer.unref();
  });
}

function createT3History({ baseDir, port, reportError = () => {} }) {
  if (typeof baseDir !== 'string' || !path.isAbsolute(baseDir) ||
      !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('T3 Code 历史读取需要绝对状态目录和有效本机端口。');
  }
  const dataDir = path.join(baseDir, 'userdata');

  async function ownedRuntime() {
    try {
      const text = await fs.readFile(path.join(dataDir, 'server-runtime.json'), 'utf8');
      if (text.length > 16 * 1024) return null;
      const runtime = JSON.parse(text);
      if (runtime.version !== 1 || runtime.serviceManaged !== true ||
          !Number.isInteger(runtime.pid) || runtime.pid < 1 || runtime.port !== port ||
          runtime.origin !== `http://127.0.0.1:${port}` ||
          typeof runtime.serverVersion !== 'string' || runtime.serverVersion.length > 64 ||
          !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(runtime.serverVersion)) return null;
      process.kill(runtime.pid, 0);
      const cgroup = await fs.readFile(`/proc/${runtime.pid}/cgroup`, 'utf8');
      if (!cgroup.split('\n').some(line => line.endsWith('/t3code.service'))) return null;
      return runtime;
    } catch {
      return null;
    }
  }

  async function available() {
    const runtime = await ownedRuntime();
    return Boolean(runtime && await descriptorMatches(port, runtime.serverVersion));
  }

  async function query(callback) {
    if (!await available()) return null;
    let db;
    try {
      db = new DatabaseSync(path.join(dataDir, 'statev2.sqlite'), { readOnly: true });
      db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=100; BEGIN;');
      return callback(db);
    } catch (error) {
      if (error.status) throw error;
      reportError(new Error('暂时无法读取 T3 Code 会话历史。'));
      return null;
    } finally {
      db?.close();
    }
  }

  async function list({ cursor } = {}) {
    const position = decodeCursor(cursor, 'threads');
    return query(db => {
      const before = position ? 'AND (t.updated_at, t.thread_id) < (?, ?)' : '';
      const parameters = position ? [position.at, position.id] : [];
      const rows = db.prepare(`SELECT ${threadColumns}
        FROM orchestration_v2_projection_threads t
        LEFT JOIN projection_projects p ON p.project_id = t.project_id
        WHERE ${visibleThread} ${before}
        ORDER BY t.updated_at DESC, t.thread_id DESC LIMIT ?
      `).all(...parameters, threadPageSize + 1);
      return {
        threads: rows.slice(0, threadPageSize).map(row => ({ ...row, archived: Boolean(row.archived) })),
        nextCursor: nextCursor(rows, threadPageSize, 'threads', undefined, 'updatedAt'),
      };
    });
  }

  async function read(id, { cursor } = {}) {
    if (!validId(id)) throw fail(400, 'T3 Code 会话标识无效。');
    const position = decodeCursor(cursor, 'messages', id);
    return query(db => {
      const thread = db.prepare(`SELECT ${threadColumns}
        FROM orchestration_v2_projection_threads t
        LEFT JOIN projection_projects p ON p.project_id = t.project_id
        WHERE t.thread_id = ? AND ${visibleThread}
      `).get(id);
      if (!thread) throw fail(404, '找不到该 T3 Code 会话。');
      const before = position ? 'AND (created_at, message_id) < (?, ?)' : '';
      const parameters = position ? [id, position.at, position.id] : [id];
      const statement = db.prepare(`SELECT message_id AS id, role, created_at AS createdAt,
          substr(json_extract(payload_json, '$.text'), 1, ?) AS text,
          length(json_extract(payload_json, '$.text')) > ? AS truncated
        FROM orchestration_v2_projection_messages
        WHERE thread_id = ? ${before}
        ORDER BY created_at DESC, message_id DESC LIMIT ?
      `);
      const messages = [];
      let textBytes = 0;
      let cursor = null;
      for (const row of statement.iterate(maximumTextLength, maximumTextLength, ...parameters, messagePageSize + 1)) {
        const text = (row.text || '') + (row.truncated ? '…' : '');
        const bytes = Buffer.byteLength(text, 'utf8');
        if (messages.length === messagePageSize || textBytes + bytes > maximumPageTextBytes) {
          cursor = encodeCursor(messages.at(-1), 'messages', id, 'createdAt');
          break;
        }
        messages.push({ id: row.id, role: row.role, text, createdAt: row.createdAt });
        textBytes += bytes;
      }
      return {
        thread: { ...thread, archived: Boolean(thread.archived) },
        messages: messages.reverse(),
        nextCursor: cursor,
      };
    });
  }

  return { available, list, read };
}

module.exports = { createT3History };
