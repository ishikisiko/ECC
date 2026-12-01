'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const source = fs.readFileSync(path.join(__dirname, '../../scripts/lib/remote-dashboard/web/model-picker.js'), 'utf8');
const moduleReady = import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
const models = [
  { id: 'first', model: 'first', displayName: 'First', defaultReasoningEffort: 'low', supportedReasoningEfforts: [{ reasoningEffort: 'low' }] },
  { id: 'default', model: 'default', displayName: 'Default', isDefault: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'medium' }, { reasoningEffort: 'high' }] },
];

test('new drafts use catalog defaults and preserve only reasoning levels supported by the selected model', async () => {
  const { normalizeModelSelection } = await moduleReady;
  assert.deepEqual(normalizeModelSelection(models), { model: 'default', effort: 'medium', serviceTier: 'default' });
  assert.deepEqual(normalizeModelSelection(models, { model: 'first', effort: 'high' }), { model: 'first', effort: 'low', serviceTier: 'default' });
  assert.deepEqual(normalizeModelSelection(models, { model: 'default', effort: 'high' }), { model: 'default', effort: 'high', serviceTier: 'default' });
  assert.deepEqual(normalizeModelSelection(models, { model: 'removed', effort: 'high' }), { model: 'default', effort: 'medium', serviceTier: 'default' });
  assert.deepEqual(normalizeModelSelection([]), { model: null, effort: null, serviceTier: null });
});

test('catalog adapter preserves backend order, deduplicates model slugs and supports string reasoning metadata', async () => {
  const { normalizeModelSelection, modelCatalog } = await moduleReady;
  const unusual = [models[0], models[0], { id: 'simple', displayName: 'Simple', supportedReasoningEfforts: ['low', 'high'] }];
  assert.deepEqual(modelCatalog(unusual).map(model => model.model), ['first', 'simple']);
  assert.deepEqual(normalizeModelSelection(unusual, { model: 'simple', effort: 'high' }), { model: 'simple', effort: 'high', serviceTier: 'default' });
  assert.deepEqual(normalizeModelSelection(unusual, { model: 'simple', effort: 'ultra' }), { model: 'simple', effort: 'low', serviceTier: 'default' });
});

test('T3 model ranking prioritizes exact names, handles word order and includes favorite rank without losing stable order', async () => {
  const { rankModels } = await moduleReady;
  const choices = [
    { model: 'gpt-6-sol', displayName: 'GPT-6 Sol' },
    { model: 'gpt-6-astra', displayName: 'GPT-6 Astra' },
    { model: 'gpt-6-sol-fast', displayName: 'GPT-6 Sol Fast' },
  ];
  assert.deepEqual(rankModels(choices, 'sol gpt').map(item => item.model), ['gpt-6-sol', 'gpt-6-sol-fast']);
  assert.equal(rankModels(choices, 'gpt-6 sol', new Set(['gpt-6-sol-fast']))[0].model, 'gpt-6-sol');
  assert.equal(rankModels(choices, 'gpt', new Set(['gpt-6-astra']))[0].model, 'gpt-6-astra');
  assert.deepEqual(rankModels(choices, 'unrelated'), []);
  assert.deepEqual(rankModels(choices, '').map(item => item.model), choices.map(item => item.model));
});

test('service tiers use only model-advertised choices and translate the legacy Fast spelling', async () => {
  const { normalizeModelSelection, modelCatalog } = await moduleReady;
  const capable = [{ ...models[1], serviceTiers: [{ id: 'priority', name: 'Fast' }, { id: 'ultrafast', name: 'Ultrafast' }], defaultServiceTier: 'priority' }];
  assert.equal(normalizeModelSelection(capable).serviceTier, 'priority');
  assert.equal(normalizeModelSelection(capable, { model: 'default', serviceTier: 'ultrafast' }).serviceTier, 'ultrafast');
  assert.equal(normalizeModelSelection(capable, { model: 'default', serviceTier: 'fast' }).serviceTier, 'priority');
  assert.equal(normalizeModelSelection(models, { model: 'default', serviceTier: 'ultrafast' }).serviceTier, 'default');
  const legacy = [{ ...models[0], additionalSpeedTiers: ['fast'], defaultServiceTier: 'fast' }];
  assert.deepEqual(modelCatalog(legacy)[0].tiers.map(tier => tier.id), ['default', 'priority']);
  assert.equal(normalizeModelSelection(legacy).serviceTier, 'priority');
});
