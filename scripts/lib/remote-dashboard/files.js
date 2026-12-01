'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { fail } = require('./state');

const MiB = 1024 * 1024;
const imageFormats = [
  ['image/png', '.png', bytes => bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))],
  ['image/jpeg', '.jpg', bytes => bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))],
  ['image/webp', '.webp', bytes => bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'],
  ['image/gif', '.gif', bytes => /^(GIF87a|GIF89a)$/.test(bytes.toString('ascii', 0, 6))],
];

function createFiles(stateDir) {
  const directory = path.join(stateDir, 'attachments');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });

  function accept(items) {
    if (items == null) return [];
    if (!Array.isArray(items) || items.length > 4) throw fail(400, '每条消息最多可附带 4 个文件。');
    let total = 0;
    const prepared = items.map(file => {
      if (!file || typeof file.name !== 'string' || !file.name.trim() || file.name.length > 200 ||
          /[\u0000-\u001f\u007f/\\]/u.test(file.name) || typeof file.data !== 'string' ||
          !/^[A-Za-z0-9+/]*={0,2}$/.test(file.data)) throw fail(400, '附件格式无效。');
      const bytes = Buffer.from(file.data, 'base64');
      if (bytes.toString('base64') !== file.data) throw fail(400, '附件编码无效。');
      total += bytes.length;
      if (bytes.length > 5 * MiB || total > 10 * MiB) throw fail(413, '单个附件最多 5 MiB，合计最多 10 MiB。');
      const format = imageFormats.find(candidate => candidate[2](bytes));
      if (!format && typeof file.mime === 'string' && file.mime.startsWith('image/') &&
          file.mime !== 'image/svg+xml') throw fail(400, '图片需使用 PNG、JPEG、WebP 或 GIF。');
      const id = randomUUID();
      const ext = format?.[1] || (/^\.[a-z0-9]{1,10}$/i.test(path.extname(file.name)) ? path.extname(file.name) : '.bin');
      return { bytes, file: { id, name: file.name, path: path.join(directory, id + ext), mime: format?.[0] || 'application/octet-stream' } };
    });
    const saved = [];
    try {
      for (const { bytes, file } of prepared) {
        fs.writeFileSync(file.path, bytes, { flag: 'wx', mode: 0o600 });
        saved.push(file);
      }
      return saved;
    } catch (error) {
      remove(saved);
      throw error;
    }
  }

  function remove(files) {
    for (const file of files) fs.rmSync(file.path, { force: true });
  }

  function publicTurn(turn, getAttachment) {
    return {
      ...turn,
      items: (turn.items || []).map(item => {
        if (item.type !== 'userMessage') return item;
        const content = (item.content || []).flatMap(input => {
          if (input.type === 'text' && typeof input.text === 'string') {
            const attachments = [];
            const text = input.text.replace(/\n\n用户上传的文件 "(?:[^"\\]|\\.)*" 保存在 ([^\n]+?)。请按任务需要读取。/g, (line, filename) => {
              const file = resolveUploaded(filename, getAttachment);
              if (!file) return line;
              attachments.push(toPublicAttachment(file, 'attachment'));
              return '';
            });
            return [...(text.trim() ? [{ ...input, text }] : []), ...attachments];
          }
          if (input.type !== 'localImage') return [input];
          const file = resolveUploaded(input.path, getAttachment);
          return [file ? toPublicAttachment(file, 'localImage') : { type: 'localImage' }];
        });
        return { ...item, content };
      }),
    };
  }

  return { accept, remove, publicTurn };
}

function resolveUploaded(filename, getAttachment) {
  if (typeof filename !== 'string') return null;
  const id = path.basename(filename).split('.')[0];
  const file = id && getAttachment(id);
  return file?.path === filename ? file : null;
}

function toPublicAttachment(file, type) {
  const attachmentUrl = '/api/remote/attachment/' + file.id;
  return {
    type, attachmentUrl, attachmentName: file.name,
    ...(type === 'localImage' ? { path: attachmentUrl } : {}),
  };
}

function privateName(name) {
  const lower = name.toLowerCase();
  return lower === '.git' || lower === '.env' || lower.startsWith('.env.') ||
    ['.ssh', '.gnupg', '.aws', '.t3', 'auth.json', '.npmrc', '.netrc'].includes(lower);
}

function workspacePath(project, input) {
  if (typeof input !== 'string' || input.length > 1024 || path.isAbsolute(input) || input.includes('\\') ||
      input.includes('\0') || input.split('/').some(part => part === '..' || privateName(part))) {
    throw fail(400, '项目内路径无效。');
  }
  const requested = path.resolve(project.path, input);
  try {
    const canonical = fs.realpathSync(requested);
    if (canonical !== requested || !within(project.path, canonical)) throw fail(404, '找不到该项目文件。');
    return canonical;
  } catch (error) {
    if (error.status) throw error;
    throw fail(404, '找不到该项目文件。');
  }
}

function within(root, target) {
  const relative = path.relative(root, target);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
}

function listFiles(project, input) {
  const directory = workspacePath(project, input);
  if (!fs.statSync(directory).isDirectory()) throw fail(400, '这里不是目录。');
  const entries = fs.readdirSync(directory, { withFileTypes: true })
    .filter(entry => !privateName(entry.name) && (entry.isDirectory() || entry.isFile()))
    .map(entry => ({ name: entry.name, path: path.relative(project.path, path.join(directory, entry.name)), kind: entry.isDirectory() ? 'directory' : 'file' }))
    .sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
  return { path: path.relative(project.path, directory), entries: entries.slice(0, 1000), truncated: entries.length > 1000 };
}

function fileText(project, input) {
  const filename = workspacePath(project, input);
  if (!fs.statSync(filename).isFile()) throw fail(400, '这里只能预览普通文件。');
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    if (!fs.fstatSync(fd).isFile()) throw fail(400, '这里只能预览普通文件。');
    if (process.platform === 'linux' && fs.realpathSync('/proc/self/fd/' + fd) !== filename) {
      throw fail(404, '找不到该项目文件。');
    }
    const buffer = Buffer.alloc(256 * 1024 + 1);
    const length = fs.readSync(fd, buffer, 0, buffer.length, 0);
    const bytes = buffer.subarray(0, Math.min(length, buffer.length - 1));
    if (bytes.includes(0)) throw fail(415, '此文件无法作为文本预览。');
    return { path: input, text: bytes.toString('utf8'), truncated: length === buffer.length };
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = { createFiles, listFiles, fileText, within };
