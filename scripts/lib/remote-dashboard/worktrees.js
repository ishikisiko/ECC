'use strict';

const { execFile } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');
const { fail } = require('./state');

const execute = promisify(execFile);
const ownedId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

async function git(project, args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  const { stdout } = await execute('git', ['-C', project.path, ...args], {
    env, encoding: 'utf8', timeout: 30_000, maxBuffer: 512 * 1024,
  });
  return stdout.trim();
}

async function listBranches(project) {
  try {
    const root = await git(project, ['rev-parse', '--show-toplevel']);
    if (fs.realpathSync(root) !== project.path) return { available: false, current: null, defaultBranch: null, branches: [] };
    const [branchList, current, originDefault] = await Promise.all([
      git(project, ['for-each-ref', '--format=%(refname:strip=2)', 'refs/heads/']),
      git(project, ['branch', '--show-current']),
      git(project, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']).catch(error => {
        if (typeof error.code === 'number') return '';
        throw error;
      }),
    ]);
    const branches = branchList.split('\n').filter(Boolean);
    const remoteName = originDefault.startsWith('refs/remotes/origin/') ? originDefault.slice('refs/remotes/origin/'.length) : null;
    const defaultBranch = [remoteName, 'main', 'master', current, branches[0]].find(branch => branches.includes(branch)) || null;
    return { available: branches.length > 0, current: current || null, defaultBranch, branches };
  } catch (error) {
    if (typeof error.code === 'number') return { available: false, current: null, defaultBranch: null, branches: [] };
    throw fail(503, '无法读取 Git 分支，请检查 Git 和项目目录。');
  }
}

function worktreeRoot(config, project) {
  return path.join(fs.realpathSync(config.stateDir), 'worktrees', project.id);
}

function workingProject(config, project, thread) {
  const workingDir = thread.workingDir || project.path;
  if (thread.workspace === 'worktree') {
    const root = worktreeRoot(config, project);
    if (path.dirname(workingDir) !== root || !ownedId.test(path.basename(workingDir))) {
      throw fail(409, '会话工作树路径无效，请检查会话状态。');
    }
  } else if (workingDir !== project.path) {
    throw fail(409, '会话工作目录与项目配置不符。');
  }
  try {
    if (fs.realpathSync(workingDir) === workingDir && fs.statSync(workingDir).isDirectory()) {
      return { ...project, path: workingDir };
    }
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
  }
  throw fail(409, '会话工作目录已经变更或不可用，请检查工作树。');
}

async function prepareWorkspace(config, project, body) {
  const workspace = body.workspace ?? 'project';
  if (!['project', 'worktree'].includes(workspace)) throw fail(400, '工作区类型无效。');
  if (workspace === 'project') return {
    data: { workspace, workingDir: project.path, baseBranch: null, branch: null },
    cleanup: async () => {},
  };
  const branches = await listBranches(project);
  if (!branches.available) throw fail(409, '当前项目需要先建立 Git 仓库并提交代码，才能新建工作树。');
  const baseBranch = body.baseBranch ?? branches.defaultBranch ?? branches.current;
  if (typeof baseBranch !== 'string' || !branches.branches.includes(baseBranch)) {
    throw fail(400, '请选择当前项目中有效的本地基准分支。');
  }
  const commit = await git(project, ['rev-parse', '--verify', '--end-of-options', 'refs/heads/' + baseBranch + '^{commit}']);
  if (!/^[0-9a-f]{40,64}$/.test(commit)) throw fail(409, '基准分支没有可用的提交。');
  const root = worktreeRoot(config, project);
  for (const directory of [path.dirname(root), root]) {
    await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
    if (fs.realpathSync(directory) !== directory) throw fail(409, '工作树存储目录必须是独立的真实目录。');
  }
  const id = randomUUID();
  const workingDir = path.join(root, id);
  const branch = 'ecc/' + id;
  async function cleanup() {
    if (fs.existsSync(workingDir)) {
      if (fs.realpathSync(workingDir) !== workingDir) return;
      const worktree = { ...project, path: workingDir };
      if (await git(worktree, ['rev-parse', 'HEAD']) !== commit ||
          await git(worktree, ['status', '--porcelain', '--untracked-files=all', '--ignored=matching'])) return;
      await git(project, ['worktree', 'remove', workingDir]);
    }
    await git(project, ['update-ref', '-d', 'refs/heads/' + branch, commit]);
  }
  try {
    await git(project, ['worktree', 'add', '-b', branch, workingDir, commit]);
  } catch (error) {
    await cleanup().catch(() => {});
    throw fail(409, '无法创建 Git 工作树，请检查仓库状态和磁盘空间。');
  }
  return { data: { workspace, workingDir, baseBranch, branch }, cleanup };
}

module.exports = { listBranches, prepareWorkspace, workingProject };
