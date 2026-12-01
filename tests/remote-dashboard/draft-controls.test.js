'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const source = fs.readFileSync(path.join(__dirname, '../../scripts/lib/remote-dashboard/web/draft-controls.js'), 'utf8');
const moduleReady = import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));

test('draft titles normalize first-message text and preserve Unicode character boundaries', async () => {
  const { deriveDraftTitle } = await moduleReady;
  assert.equal(deriveDraftTitle('  实现\n\n新的    物品  '), '实现 新的 物品');
  assert.equal(deriveDraftTitle('e\u0301'), 'é');
  const title = deriveDraftTitle('😀'.repeat(200));
  assert.ok(title.length <= 150);
  assert.ok(title.endsWith('…'));
  assert.equal(title.includes('\ufffd'), false);
  assert.match(title, /^(?:😀)+…$/u);
});

test('attachment-only drafts derive a title without requiring a separate creation name', async () => {
  const { deriveDraftTitle } = await moduleReady;
  assert.equal(deriveDraftTitle('', [{ mime: 'image/png', name: 'image.png' }]), '已附图片');
  assert.equal(deriveDraftTitle('', [{ type: 'image' }, { type: 'image' }]), '已附图片');
  assert.equal(deriveDraftTitle('', [{ name: '  实施\n计划.md  ' }]), '文件 实施 计划.md');
  assert.equal(deriveDraftTitle(''), '新会话');
});

test('worktree defaults prefer a valid explicit branch then the repository default', async () => {
  const { resolveDraftBaseBranch } = await moduleReady;
  const refs = { branches: ['main', 'feature'], current: 'feature', defaultBranch: 'main' };
  assert.equal(resolveDraftBaseBranch(refs, 'feature'), 'feature');
  assert.equal(resolveDraftBaseBranch(refs, 'removed'), 'main');
  assert.equal(resolveDraftBaseBranch({ ...refs, defaultBranch: 'removed' }), 'feature');
  assert.equal(resolveDraftBaseBranch({ branches: ['only'] }), 'only');
  assert.equal(resolveDraftBaseBranch({ branches: [] }), null);
});
