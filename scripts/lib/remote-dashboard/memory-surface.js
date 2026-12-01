'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  DEFAULT_RECALL_SCOPES,
  MAX_BODY_BYTES,
  MEMORY_KINDS,
  MEMORY_SCOPES,
  initializeVault,
  saveMemory,
  searchMemories,
  readMemoryById,
  doctorMemoryVault,
  resolveVaultRoots,
  serializeMemoryDocument
} = require('../memory-vault');
const { assertWithinTrustedRoot } = require('../path-safety');
const { send, jsonBody } = require('./http');
const { fail } = require('./state');

const assetDir = path.join(__dirname, 'web');
const csp = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";
const writeKeys = new Set(['projectId', 'scope', 'title', 'body', 'kind', 'sourceHarness', 'targetHarnesses', 'tags', 'links']);
const kindNames = { context: '背景', decision: '决定', fact: '事实', handoff: '交接', lesson: '经验', note: '笔记', preference: '偏好', runbook: '操作说明' };
const scopeNames = { project: '项目私有', team: '团队共享', user: '用户个人' };

function scopesFrom(input) {
  const scopes = input === undefined ? [...DEFAULT_RECALL_SCOPES] : Array.isArray(input) ? input : [input];
  if (!scopes.length || scopes.length > 3 || scopes.some(scope => !MEMORY_SCOPES.includes(scope)) || new Set(scopes).size !== scopes.length) {
    throw fail(400, '请选择有效的记忆范围。');
  }
  return scopes;
}

function nativeCall(action) {
  try {
    return action();
  } catch (error) {
    if (error.status) throw error;
    if (error.message.includes('was not found')) throw fail(404, '找不到这条记忆，请核对项目与范围。');
    throw fail(400, error.message);
  }
}

function createMemorySurface({ projects, config = {}, renderNav = () => '' } = {}) {
  const configured = projects instanceof Map ? projects : new Map((projects || []).map(project => [project.id, project]));
  const home = fs.realpathSync(config.memoryHome || os.homedir());
  const publicProjects = [...configured.values()].map(({ id, name }) => ({ id, name }));

  function rootsFor(projectId) {
    const project = configured.get(projectId);
    if (!project) throw fail(404, '找不到该项目。');
    let canonical;
    try {
      canonical = fs.realpathSync(project.path);
    } catch {
      throw fail(409, '项目目录当前不可用。');
    }
    if (canonical !== project.path || !fs.statSync(canonical).isDirectory()) throw fail(409, '项目目录已发生变化，请核对配置。');
    nativeCall(() => assertWithinTrustedRoot(path.join(canonical, '.ecc', 'memory'), canonical, '访问项目记忆目录'));
    // The fixed override keeps nested configured projects within their own roots.
    return nativeCall(() => resolveVaultRoots({ cwd: canonical, homeDir: home, env: { ECC_MEMORY_PROJECT_ROOT: path.join(canonical, '.ecc', 'memory') } }));
  }

  function selectedScopes(url) {
    const values = url.searchParams.getAll('scope');
    return scopesFrom(values.length ? values : undefined);
  }

  function publicRoots(roots) {
    return Object.fromEntries(MEMORY_SCOPES.map(scope => [scope, { path: roots[scope], exists: fs.existsSync(roots[scope]) }]));
  }

  function metadata(url, csrf) {
    const projectId = url.searchParams.get('projectId') || publicProjects[0]?.id;
    const roots = rootsFor(projectId);
    return {
      csrf,
      projectId,
      projects: publicProjects,
      kinds: MEMORY_KINDS.map(id => ({ id, name: kindNames[id] })),
      scopes: MEMORY_SCOPES.map(id => ({ id, name: scopeNames[id] })),
      roots: publicRoots(roots),
      maxBodyBytes: MAX_BODY_BYTES
    };
  }

  function search(url) {
    const roots = rootsFor(url.searchParams.get('projectId'));
    const kinds = url.searchParams.getAll('kind');
    const targetHarness = url.searchParams.get('targetHarness') || undefined;
    return nativeCall(() =>
      searchMemories(url.searchParams.get('q') || '', {
        roots,
        scopes: selectedScopes(url),
        kinds: kinds.length ? kinds : undefined,
        targetHarness,
        limit: url.searchParams.get('limit') || 40
      })
    );
  }

  function read(url) {
    const roots = rootsFor(url.searchParams.get('projectId'));
    const result = nativeCall(() =>
      readMemoryById(url.searchParams.get('id'), {
        roots,
        scopes: selectedScopes(url),
        targetHarness: url.searchParams.get('targetHarness') || undefined
      })
    );
    const sourcePath = path.join(roots[result.memory.scope], result.path.slice(result.path.indexOf(':') + 1));
    return { ...result, sourcePath, document: serializeMemoryDocument(result.memory) };
  }

  function save(body, handoff) {
    if (Object.keys(body).some(key => !writeKeys.has(key))) throw fail(400, '请求包含未支持的记忆字段。');
    const roots = rootsFor(body.projectId);
    const scope = scopesFrom(body.scope || 'project')[0];
    if (typeof body.scope !== 'string' && body.scope !== undefined) throw fail(400, '保存时请选择一个范围。');
    if (handoff && (!body.sourceHarness || !Array.isArray(body.targetHarnesses) || !body.targetHarnesses.length)) {
      throw fail(400, '交接需要填写来源工具和接收工具。');
    }
    const result = nativeCall(() =>
      saveMemory(
        {
          title: body.title,
          body: body.body,
          scope,
          kind: handoff ? 'handoff' : body.kind || 'note',
          sourceHarness: body.sourceHarness || 'unknown',
          targetHarnesses: body.targetHarnesses || ['all'],
          tags: body.tags || [],
          links: body.links || []
        },
        { roots }
      )
    );
    return { ...result, sourcePath: result.path };
  }

  async function handle(req, res, url, { csrf } = {}) {
    if (req.method === 'GET' && url.pathname === '/memory') {
      const html = fs.readFileSync(path.join(assetDir, 'memory-index.html'), 'utf8').replace('<!-- ECC_WORKBENCH_NAV -->', renderNav('memory'));
      return send(res, 200, html, 'text/html; charset=utf-8', { 'Content-Security-Policy': csp });
    }
    const asset = new Map([
      ['/memory/app.js', ['memory-app.js', 'text/javascript; charset=utf-8']],
      ['/memory/style.css', ['memory-style.css', 'text/css; charset=utf-8']]
    ]).get(url.pathname);
    if (req.method === 'GET' && asset) return send(res, 200, fs.readFileSync(path.join(assetDir, asset[0])), asset[1]);
    if (req.method === 'GET' && url.pathname === '/api/memory/bootstrap') return send(res, 200, metadata(url, csrf));
    if (req.method === 'GET' && url.pathname === '/api/memory/search') return send(res, 200, search(url));
    if (req.method === 'GET' && url.pathname === '/api/memory/read') return send(res, 200, read(url));
    if (req.method !== 'POST') throw fail(404, '找不到该记忆操作。');
    const body = await jsonBody(req, 96 * 1024);
    const action = url.pathname.slice('/api/memory/'.length);
    if (action === 'save' || action === 'handoff') return send(res, 201, save(body, action === 'handoff'));
    if (action === 'init' || action === 'doctor') {
      if (Object.keys(body).some(key => !['projectId', 'scope', 'scopes'].includes(key))) throw fail(400, '请求包含未支持的记忆字段。');
      const options = { roots: rootsFor(body.projectId), scopes: scopesFrom(body.scopes || body.scope) };
      const result = nativeCall(() => (action === 'init' ? initializeVault(options) : doctorMemoryVault(options)));
      return send(res, 200, result);
    }
    throw fail(404, '找不到该记忆操作。');
  }

  return {
    matches: pathname => pathname === '/memory' || pathname.startsWith('/memory/') || pathname.startsWith('/api/memory/'),
    handle,
    close: async () => {}
  };
}

module.exports = { createMemorySurface };
