'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');

const run = promisify(execFile);
const nativeVersion = '0.1.12';
const scopes = [
  'orchestration:read', 'orchestration:operate', 'settings:write', 'providers:manage',
  'preview:operate', 'diagnostics:read', 'terminal:read', 'terminal:operate',
  'source-control:write', 'filesystem:read', 'filesystem:write', 'access:read',
  'relay:read',
];
const refreshAfter = 24 * 60 * 60 * 1000;

function createT3Runtime({ config, agentEnvironment, reportError }) {
  const { binary, port } = config.t3;
  const baseDir = path.join(config.stateDir, 't3-code');
  const isolatedEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !name.startsWith('T3CODE_') && name !== 'VITE_DEV_SERVER_URL'));
  const env = {
    ...isolatedEnv, ...agentEnvironment,
    CODEX_HOME: config.codexHome,
    T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: 'false',
  };
  const stop = new AbortController();
  let child;
  let starting;
  let current;
  let timer;
  let closeTask;

  async function cli(args, stage, inStateDir = true) {
    const argv = inStateDir ? [...args, '--base-dir', baseDir] : args;
    try {
      const { stdout } = await run(binary, argv, {
        cwd: baseDir, env, timeout: 25_000, maxBuffer: 256 * 1024, signal: stop.signal,
      });
      return stdout.trim();
    } catch (error) {
      if (stop.signal.aborted) throw error;
      // CLI output can contain native pairing credentials.
      throw new Error(`T3 Code ${stage}失败（${error.code || error.signal || '启动出错'}）。`);
    }
  }

  async function seedProjects() {
    const marker = path.join(baseDir, '.ecc-projects-initialized');
    try {
      await fs.access(marker);
      return;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    for (const project of config.projects.values()) {
      await cli(['project', 'add', '--title', project.name, project.path], '初始化项目');
    }
    await fs.writeFile(marker, '\n', { mode: 0o600 });
  }

  async function waitForOwnership(process) {
    const stateFile = path.join(baseDir, 'userdata', 'server-runtime.json');
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline && child === process) {
      const runtime = await fs.readFile(stateFile, 'utf8').then(JSON.parse, error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (runtime?.pid === process.pid && runtime.port === port &&
          runtime.origin === `http://127.0.0.1:${port}` && runtime.serverVersion === nativeVersion) return;
      await delay(100, undefined, { signal: stop.signal });
    }
    throw new Error('T3 Code 未在独立端口启动，请检查端口和运行目录。');
  }

  async function refresh(process) {
    const token = await cli(['auth', 'session', 'issue', '--token-only', '--ttl', '2d',
      '--label', 'ECC 远程工作区', ...scopes.flatMap(scope => ['--scope', scope])], '建立内部会话');
    if (!/^[A-Za-z0-9._~-]{64,2048}$/.test(token)) throw new Error('T3 Code 内部会话凭据格式无效。');
    if (child !== process || stop.signal.aborted) return;
    current = { port, token };
    schedule(() => refresh(process), refreshAfter, () => child === process);
  }

  function schedule(action, milliseconds, shouldRetry = () => true) {
    clearTimeout(timer);
    if (stop.signal.aborted) return;
    timer = setTimeout(() => {
      Promise.resolve(action()).catch(error => {
        if (stop.signal.aborted) return;
        reportError(error);
        if (shouldRetry()) schedule(action, 5000, shouldRetry);
      });
    }, milliseconds);
    timer.unref();
  }

  async function terminate(process) {
    if (!process?.pid || process.exitCode !== null || process.signalCode !== null) return;
    const exited = once(process, 'exit');
    process.kill('SIGTERM');
    const deadline = setTimeout(() => process.kill('SIGKILL'), 5000);
    deadline.unref();
    try {
      await exited;
    } finally {
      clearTimeout(deadline);
    }
  }

  async function launch() {
    await fs.mkdir(baseDir, { recursive: true, mode: 0o700 });
    if (!(await fs.lstat(baseDir)).isDirectory()) throw new Error('T3 Code 状态目录必须是独立目录。');
    if (await cli(['--version'], '版本检查', false) !== 't3 v' + nativeVersion) {
      throw new Error(`ECC 会话工作区需要 T3 Code ${nativeVersion}。`);
    }
    await fs.access(path.join(path.dirname(binary), 'client', 'index.html'));
    await seedProjects();
    stop.signal.throwIfAborted();
    const process = spawn(binary, [
      'serve', '--mode', 'web', '--host', '127.0.0.1', '--port', String(port),
      '--base-dir', baseDir, '--no-browser',
    ], { cwd: baseDir, env, stdio: 'ignore' });
    child = process;
    process.once('error', () => {});
    process.once('close', (code, signal) => {
      if (child !== process) return;
      child = undefined;
      current = undefined;
      if (stop.signal.aborted || starting) return;
      reportError(new Error(`T3 Code 已退出（${code ?? signal}），正在恢复。`));
      schedule(start, 2000);
    });
    try {
      await waitForOwnership(process);
      await refresh(process);
    } catch (error) {
      await terminate(process);
      throw error;
    }
  }

  function start() {
    if (stop.signal.aborted || current) return Promise.resolve();
    if (!starting) {
      starting = launch().catch(error => {
        if (stop.signal.aborted) return;
        reportError(error);
        schedule(start, 5000);
      }).finally(() => { starting = undefined; });
    }
    return starting;
  }

  function close() {
    if (!closeTask) closeTask = (async () => {
      stop.abort();
      clearTimeout(timer);
      current = undefined;
      await terminate(child);
      await starting;
    })();
    return closeTask;
  }

  return { start, close, endpoint: () => current };
}

module.exports = { createT3Runtime };
