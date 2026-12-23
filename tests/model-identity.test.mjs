import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalModelId } from '../dist/packages/model/src/index.js';

test('canonicalModelId trims and case-folds without changing the model shape', () => {
  assert.equal(canonicalModelId('  GPT-4o  '), 'gpt-4o');
  assert.equal(canonicalModelId('Claude-3.5-Sonnet-Latest'), 'claude-3.5-sonnet-latest');
  assert.equal(canonicalModelId(''), '');
  assert.equal(canonicalModelId('   '), '');
});

test('canonicalModelId removes only explicit vendor namespaces', () => {
  assert.equal(canonicalModelId('OpenAI/GPT-4o'), 'gpt-4o');
  assert.equal(canonicalModelId('anthropic/Claude-3-7-Sonnet-20250219'), 'claude-3-7-sonnet-20250219');
  assert.equal(canonicalModelId('google/Gemini-2.5-Flash'), 'gemini-2.5-flash');
});

test('canonicalModelId removes models/ only for recognizable Google model families', () => {
  assert.equal(canonicalModelId('models/Gemini-2.5-Pro'), 'gemini-2.5-pro');
  assert.equal(canonicalModelId('models/gemma-3-27b-it'), 'gemma-3-27b-it');
  assert.equal(canonicalModelId('models/imagen-3.0-generate-002'), 'imagen-3.0-generate-002');
  assert.equal(canonicalModelId('models/veo-3.0-generate-preview'), 'veo-3.0-generate-preview');
  assert.equal(canonicalModelId('models/gpt-4o'), 'models/gpt-4o');
  assert.equal(canonicalModelId('models/custom-tenant/gemini-prod'), 'models/custom-tenant/gemini-prod');
});

test('canonicalModelId preserves custom namespaces, fine-tunes, dates, releases, and latest suffixes', () => {
  assert.equal(canonicalModelId('tenant/OpenAI/GPT-4o'), 'tenant/openai/gpt-4o');
  assert.equal(canonicalModelId('custom-tenant/gpt-4o-ft-org-2026-12-19-latest'), 'custom-tenant/gpt-4o-ft-org-2026-12-19-latest');
  assert.equal(canonicalModelId('openai/gpt-4o-ft-org-2026-12-19-latest'), 'gpt-4o-ft-org-2026-12-19-latest');
  assert.notEqual(canonicalModelId('gpt-4o-2024-05-13'), canonicalModelId('gpt-4o'));
  assert.notEqual(canonicalModelId('gemini-2.5-pro-preview-05-06'), canonicalModelId('gemini-2.5-pro'));
});
