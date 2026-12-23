import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildModelRouteCatalog,
  resolveModelRouteTargets,
} from '../dist/packages/model/src/routing.js';
import { createCapabilityRegistry } from '../dist/packages/model/src/capability/registry.js';
import { createModelClient } from '../dist/packages/model/src/index.js';

function node(baseUrl, models, extra = {}) {
  return { baseUrl, models, enabled: true, dialect: 'openai', ...extra };
}

test('routing: auto/gpt-4o stays resolvable for chat and vision when no text capability group exists', async () => {
  const calls = [];
  const client = createModelClient({
    nodes: [
      node('https://chat-one.example/v1', ['gpt-4o']),
      node('https://chat-two.example/v1', ['gpt-4o']),
    ],
    transport: async (request) => {
      calls.push(request);
      return {
        status: 200,
        data: { choices: [{ message: { content: request.url.endsWith('/chat/completions') ? 'ok' : '' } }] },
      };
    },
  });

  const chat = await client.chat(0, {
    model: 'auto/gpt-4o',
    messages: [{ role: 'user', content: 'hello' }],
  });
  const vision = await client.vision(0, {
    model: 'auto/gpt-4o',
    prompt: 'describe this image',
    imageUrls: ['https://cdn.example/input.png'],
  });

  assert.equal(chat.text, 'ok');
  assert.equal(vision.text, 'ok');
  assert.deepEqual(calls.map((request) => ({
    url: request.url,
    model: request.body?.model,
  })), [
    { url: 'https://chat-one.example/v1/chat/completions', model: 'gpt-4o' },
    { url: 'https://chat-one.example/v1/chat/completions', model: 'gpt-4o' },
  ]);
});

test('routing: same declared model IDs group only eligible API nodes', () => {
  const catalog = buildModelRouteCatalog([
    node('https://one.example/v1', ['shared-chat', 'gpt-image-1']),
    node('https://two.example/v1', ['SHARED-CHAT', 'gpt-image-1']),
    node('https://disabled.example/v1', ['shared-chat'], { enabled: false }),
    node('ftp://invalid.example/v1', ['shared-chat']),
    node('https://comfy.example', ['shared-chat'], { kind: 'comfyui' }),
  ], createCapabilityRegistry());

  const shared = catalog.groups.find((group) => group.kind === 'same-model'
    && group.members.some((member) => member.model.toLowerCase() === 'shared-chat'));
  assert.ok(shared);
  assert.deepEqual(shared.members.map((member) => member.nodeIndex), [0, 1]);
  assert.deepEqual(shared.members.map((member) => member.model), ['shared-chat', 'SHARED-CHAT']);
  assert.match(shared.id, /^auto\/shared-chat(?:#\d+)?$/);
});

test('routing: explicit vendor namespaces share a group but retain each node spelling', () => {
  const catalog = buildModelRouteCatalog([
    node('https://openai.example/v1', ['gpt-4o']),
    node('https://gateway.example/v1', ['openai/gpt-4o']),
  ], createCapabilityRegistry());

  const group = catalog.groups.find((candidate) => candidate.kind === 'same-model'
    && candidate.members.some((member) => member.model === 'gpt-4o'));
  assert.ok(group);
  assert.deepEqual(group.members, [
    { nodeIndex: 0, model: 'gpt-4o' },
    { nodeIndex: 1, model: 'openai/gpt-4o' },
  ]);
  assert.deepEqual(resolveModelRouteTargets(catalog, 'auto/openai/gpt-4o'), group.members);
});

test('routing: media groups require positive capability and dialect support', () => {
  const registry = createCapabilityRegistry({
    overrides: [{ model: 'private-image', operations: ['image.generate', 'image.edit'] }],
  });
  const catalog = buildModelRouteCatalog([
    node('https://openai.example/v1', ['gpt-image-1', 'grok-imagine-video', 'gpt-4o', 'unknown-media']),
    node('https://gemini.example/v1', ['gpt-image-1', 'grok-imagine-video'], { dialect: 'gemini' }),
    node('https://custom.example/v1', ['private-image'], { dialect: 'custom' }),
  ], registry);

  const image = catalog.groups.find((group) => group.operation === 'image.generate');
  const edit = catalog.groups.find((group) => group.operation === 'image.edit');
  const video = catalog.groups.find((group) => group.operation === 'video.generate');
  assert.deepEqual(image?.members.map((member) => [member.nodeIndex, member.model]), [
    [0, 'gpt-image-1'],
    [2, 'private-image'],
  ]);
  assert.deepEqual(edit?.members.map((member) => [member.nodeIndex, member.model]), [
    [0, 'gpt-image-1'],
    [2, 'private-image'],
  ]);
  assert.deepEqual(video?.members.map((member) => [member.nodeIndex, member.model]), [[0, 'grok-imagine-video']]);
  assert.equal(image?.members.some((member) => member.model === 'unknown-media'), false);
});

test('routing: supplied dialect resolver is authoritative for capability membership', () => {
  const registry = createCapabilityRegistry({
    overrides: [{ model: 'private-video', operations: ['video.generate'] }],
  });
  const catalog = buildModelRouteCatalog([
    node('https://provider.example/v1', ['private-video']),
  ], registry, {
    dialectFor: () => ({ supports: (operation) => operation !== 'video.generate' }),
  });
  assert.equal(catalog.groups.some((group) => group.operation === 'video.generate'), false);
});

test('routing: group IDs avoid actual model IDs and raw models win resolution', () => {
  const registry = createCapabilityRegistry({
    overrides: [{ model: 'group/image', operations: ['chat'] }],
  });
  const catalog = buildModelRouteCatalog([
    node('https://one.example/v1', ['group/image', 'gpt-image-1']),
    node('https://two.example/v1', ['gpt-image-1']),
  ], registry);

  const imageGroup = catalog.groups.find((group) => group.operation === 'image.generate');
  assert.ok(imageGroup);
  assert.notEqual(imageGroup.id.toLowerCase(), 'group/image');
  const raw = resolveModelRouteTargets(catalog, 'group/image');
  assert.deepEqual(raw, [{ nodeIndex: 0, model: 'group/image' }]);
});

test('routing: resolve auto/model, capability group, and preferred primary deterministically', () => {
  const catalog = buildModelRouteCatalog([
    node('https://one.example/v1', ['gpt-image-1']),
    node('https://two.example/v1', ['gpt-image-1']),
    node('https://three.example/v1', ['grok-imagine-video']),
  ], createCapabilityRegistry());

  const sameModel = catalog.groups.find((group) => group.kind === 'same-model' && group.name === 'gpt-image-1');
  assert.ok(sameModel);
  const preferred = resolveModelRouteTargets(catalog, sameModel.id, { preferred: { nodeIndex: 1 } });
  assert.deepEqual(preferred.map((target) => target.nodeIndex), [1, 0]);

  const imageGroup = catalog.groups.find((group) => group.operation === 'image.generate');
  assert.ok(imageGroup);
  assert.deepEqual(resolveModelRouteTargets(catalog, imageGroup.id), [
    { nodeIndex: 0, model: 'gpt-image-1' },
    { nodeIndex: 1, model: 'gpt-image-1' },
  ]);
  assert.deepEqual(resolveModelRouteTargets(catalog, 'auto', { operation: 'video.generate' }), [{ nodeIndex: 2, model: 'grok-imagine-video' }]);
  assert.deepEqual(resolveModelRouteTargets(catalog, 'auto/gpt-image-1', { operation: 'image.generate' }), [{ nodeIndex: 0, model: 'gpt-image-1' }, { nodeIndex: 1, model: 'gpt-image-1' }]);
});
