import test from 'node:test';
import assert from 'node:assert/strict';

import { builtinCapabilityDescriptors } from '../dist/packages/orchestration/src/index.js';
import { ModelCapabilityHandler } from '../dist/apps/bot/src/capability-model.js';
import { ExplicitExecutor } from '../dist/apps/bot/src/explicit-executor.js';
import { createModelBackedDeps } from '../dist/apps/bot/src/deps.js';
import { createDefaultConfig } from '../dist/packages/config/src/index.js';

function invocation(capability, args, attachments = []) {
  return {
    plan: { planId: 'image-params-plan' },
    step: { id: 'image-params-step', capability, args },
    request: {
      text: String(args.prompt || ''),
      chat: { type: 'private' },
      user: { qq: 'image-params-user' },
      attachments,
    },
  };
}

test('image schemas expose provider-native fields and compression stays explicit', () => {
  const descriptors = builtinCapabilityDescriptors();
  const generate = descriptors.find((item) => item.id === 'image.generate');
  const edit = descriptors.find((item) => item.id === 'image.edit');
  const generateProperties = generate.inputSchema.properties;
  const editProperties = edit.inputSchema.properties;

  for (const name of [
    'aspectRatio', 'aspect_ratio', 'resolution', 'background', 'outputFormat', 'output_format',
    'outputCompression', 'output_compression', 'moderation', 'reasoningEffort', 'reasoning_effort',
  ]) assert.ok(generateProperties[name], 'image.generate schema missing ' + name);
  for (const name of ['mask', 'maskUrl', 'mask_url']) assert.ok(editProperties[name], 'image.edit schema missing ' + name);
  assert.match(generateProperties.outputCompression.description, /明确|不自动|压缩/);
  assert.match(generate.description, /CloudBase/);
  assert.match(generate.description, /OpenAI/);
  assert.match(generate.description, /fal/);
  assert.match(generate.description, /Gemini/);
});

test('image tool handler normalizes aliases, preserves false and zero, and discards model-supplied footnote', async () => {
  let captured;
  const handler = new ModelCapabilityHandler({
    engine: {
      async handleExplicit(kind, input, params) {
        captured = { kind, input, params };
        return { kind, handled: true, images: ['https://image.test/out.png'], decision: { reason: 'ok' } };
      },
    },
  }, 'image.generate');

  const result = await handler.execute(invocation('image.generate', {
    prompt: 'a glass house',
    width: 1536,
    height: 1024,
    aspect_ratio: '16:9',
    resolution: '2k',
    background: 'transparent',
    output_format: 'webp',
    output_compression: 0,
    moderation: 'low',
    reasoning_effort: 'high',
    seed: 0,
    footnote: '',
    use_search_tool: false,
  }));

  assert.equal(result.status, 'success');
  assert.equal(captured.params.size, '1536x1024');
  assert.equal(captured.params.aspectRatio, '16:9');
  assert.equal(captured.params.resolution, '2k');
  assert.equal(captured.params.background, 'transparent');
  assert.equal(captured.params.outputFormat, 'webp');
  assert.equal(captured.params.outputCompression, 0);
  assert.equal(captured.params.moderation, 'low');
  assert.equal(captured.params.reasoningEffort, 'high');
  assert.equal(captured.params.seed, 0);
  assert.equal(captured.params.footnote, undefined);
  assert.equal(captured.params.useSearchTool, false);
});

test('image edit handler forwards mask aliases and executor keeps the expanded parameter set', async () => {
  const image = 'data:image/png;base64,aGVsbG8=';
  let handlerParams;
  const handler = new ModelCapabilityHandler({
    engine: {
      async handleExplicit(kind, input, params) {
        handlerParams = { kind, input, params };
        return { kind, handled: true, images: ['https://image.test/out.png'], decision: { reason: 'ok' } };
      },
    },
  }, 'image.edit');

  await handler.execute(invocation('image.edit', {
    prompt: 'remove the sign',
    image_url: image,
    width: 1024,
    height: 768,
    aspectRatio: '4:3',
    outputFormat: 'png',
    outputCompression: 0,
    reasoningEffort: 'medium',
    mask_url: image,
  }, [{ ref: image }]));
  assert.equal(handlerParams.params.size, '1024x768');
  assert.equal(handlerParams.params.aspectRatio, '4:3');
  assert.equal(handlerParams.params.outputFormat, 'png');
  assert.equal(handlerParams.params.outputCompression, 0);
  assert.equal(handlerParams.params.reasoningEffort, 'medium');
  assert.equal(handlerParams.params.mask, image);

  const cfg = createDefaultConfig();
  cfg.llm.imageEnabled = true;
  cfg.llm.imageModel = 'image-model';
  let executorRequest;
  const executor = new ExplicitExecutor({
    deps: {
      async chat() { return { text: 'unused' }; },
      async generateImages(request) { executorRequest = request; return { images: ['https://image.test/out.png'] }; },
    },
    getConfig: () => cfg,
    registry: () => ({ shouldAttempt: () => true }),
  });
  await executor.handleExplicit('image.generate', { text: 'house' }, {
    prompt: 'house',
    aspectRatio: '1:1',
    resolution: '1k',
    background: 'opaque',
    outputFormat: 'png',
    outputCompression: 0,
    moderation: 'auto',
    reasoningEffort: 'low',
    seed: 0,
    footnote: '',
    useSearchTool: false,
  });
  for (const [key, value] of Object.entries({
    aspectRatio: '1:1', resolution: '1k', background: 'opaque', outputFormat: 'png',
    outputCompression: 0, moderation: 'auto', reasoningEffort: 'low', seed: 0,
    useSearchTool: false,
  })) assert.equal(executorRequest[key], value, key);
  assert.equal(executorRequest.footnote, undefined);
});

test('model backed deps converts direct edit width and height into size and forwards options', async () => {
  const cfg = createDefaultConfig();
  cfg.llm.apiKeys = [{
    name: 'image-node', baseUrl: 'https://provider.test/v1', key: 'key', enabled: true,
    models: [], modelsFetchedAt: '', kind: 'llm', concurrency: 0, dialect: 'openai',
  }];
  const image = 'data:image/png;base64,aGVsbG8=';
  let editRequest;
  const artifact = { kind: 'url', data: 'https://image.test/out.png' };
  const deps = createModelBackedDeps({
    client: {
      async editImage(_nodeIndex, request) { editRequest = request; return { images: [artifact], raw: {} }; },
      async generateImages() { return { images: [artifact], raw: {} }; },
    },
    getConfig: () => cfg,
    getRouting: () => ({
      chatNodeIndex: 0, imageNodeIndex: 0, editNodeIndex: 0,
      interrogateNodeIndex: 0, videoNodeIndex: 0, freeModeNodeIndex: 0,
    }),
  });

  await deps.editImage({
    model: 'image-model', prompt: 'remove the sign', images: [image],
    width: 1200, height: 800,
    aspectRatio: '3:2', resolution: '1k', background: 'transparent',
    outputFormat: 'webp', outputCompression: 0, moderation: 'low',
    reasoningEffort: 'medium', mask: image, seed: 0, footnote: '', useSearchTool: false,
  });

  assert.equal(editRequest.size, '1200x800');
  for (const [key, value] of Object.entries({
    aspectRatio: '3:2', resolution: '1k', background: 'transparent', outputFormat: 'webp',
    outputCompression: 0, moderation: 'low', reasoningEffort: 'medium', mask: image,
    seed: 0, useSearchTool: false,
  })) assert.equal(editRequest[key], value, key);
  assert.equal(editRequest.footnote, undefined);
});
