import test from 'node:test';
import assert from 'node:assert/strict';
import { builtinCapabilityDescriptors } from '../dist/packages/orchestration/src/index.js';
import { cloudbaseDialect } from '../dist/packages/model/src/dialects/cloudbase.js';
import { cloudbaseRelayImageDialect } from '../dist/packages/model/src/dialects/cloudbase.js';
import { openAiDialect } from '../dist/packages/model/src/dialects/openai.js';
import { ModelCapabilityHandler } from '../dist/apps/bot/src/capability-model.js';
import { ExplicitExecutor } from '../dist/apps/bot/src/explicit-executor.js';
import { createModelBackedDeps } from '../dist/apps/bot/src/deps.js';
import { createDefaultConfig } from '../dist/packages/config/src/index.js';

const NODE = { baseUrl: 'https://api.example.com/v1', apiKey: 'test-key' };

test('image.generate exposes CloudBase pixel ranges and optional controls to the model', () => {
  const descriptor = builtinCapabilityDescriptors().find((item) => item.id === 'image.generate');
  const properties = descriptor.inputSchema.properties;
  const editProperties = builtinCapabilityDescriptors().find((item) => item.id === 'image.edit').inputSchema.properties;
  assert.equal(properties.width.minimum, 256);
  assert.equal(properties.width.maximum, 8192);
  assert.equal(properties.height.minimum, 256);
  assert.equal(properties.height.maximum, 8192);
  assert.deepEqual(properties.generate_max_pixels.enum, [1048576, 2359296, 4194304]);
  for (const name of ['seed', 'use_search_tool']) assert.ok(properties[name], name);
  assert.equal(properties.footnote, undefined, 'watermark setting is hidden from the model');
  assert.equal(properties.resize_max_pixels, undefined);
  assert.ok(editProperties.resize_max_pixels);
  assert.match(descriptor.description, /面积上限 4096×4096/);
  assert.match(properties.width.description, /3840×2160/);
});

test('image tool forwards model-selected CloudBase parameters into the explicit engine', async () => {
  let captured;
  const handler = new ModelCapabilityHandler({
    engine: {
      async handleExplicit(kind, input, params) {
        captured = { kind, input, params };
        return { kind, handled: true, images: ['https://img.example/result.png'], decision: { reason: 'ok' } };
      },
    },
    sessions: { clear() {} },
  }, 'image.generate');

  const result = await handler.execute({
    plan: { planId: 'image-plan' },
    step: { id: 'image-step', capability: 'image.generate', args: {
      prompt: 'a lantern in a snowy street', width: 3840, height: 2160,
      seed: 73,
      footnote: 'Demo', use_search_tool: true,
    } },
    request: { text: '画一张雪夜灯笼', chat: { type: 'private' }, user: { qq: 'u1' }, attachments: [] },
  });

  assert.equal(result.status, 'success');
  assert.equal(captured.kind, 'image.generate');
  assert.equal(captured.params.size, '3840x2160');
  assert.equal(captured.params.generateMaxPixels, undefined);
  assert.equal(captured.params.resizeMaxPixels, undefined);
  assert.equal(captured.params.seed, 73);
  assert.equal(captured.params.footnote, undefined, 'model-supplied watermark text is discarded');
  assert.equal(captured.params.useSearchTool, true);
  await handler.execute({
    plan: { planId: 'image-tier-plan' },
    step: { id: 'image-tier-step', capability: 'image.generate', args: { prompt: 'a quiet garden', generate_max_pixels: 4194304 } },
    request: { text: '画一个花园', chat: { type: 'private' }, user: { qq: 'u1' }, attachments: [] },
  });
  assert.equal(captured.params.size, undefined);
  assert.equal(captured.params.generateMaxPixels, 4194304);
});

test('explicit CloudBase 4K request supplies missing size and keeps compression off by default', async () => {
  const cfg = createDefaultConfig();
  cfg.llm.imageNodeIndex = 0;
  cfg.llm.imageModel = 'cloudbase/hy-image-v3.5-preview';
  cfg.llm.apiKeys = [{ name: 'CloudBase', baseUrl: 'https://api.example.com/v1', key: 'test-key', kind: 'llm', dialect: 'cloudbase' }];
  let captured;
  const handler = new ModelCapabilityHandler({
    engine: {
      async handleExplicit(kind, input, params) {
        captured = { kind, input, params };
        return { kind, handled: true, images: ['https://img.example/result.png'], decision: { reason: 'ok' } };
      },
    },
    sessions: { clear() {} },
  }, 'image.generate', () => cfg);

  const result = await handler.execute({
    plan: { planId: 'image-4k-plan' },
    step: { id: 'image-4k-step', capability: 'image.generate', args: { prompt: 'anime desktop wallpaper', generate_max_pixels: 4194304 } },
    request: { text: '生成一张 4K 横版动漫桌面壁纸', chat: { type: 'private' }, user: { qq: 'u1' }, attachments: [] },
  });

  assert.equal(result.status, 'success');
  assert.equal(captured.params.size, '3840x2160');
  assert.equal(captured.params.width, 3840);
  assert.equal(captured.params.height, 2160);
  assert.equal(captured.params.generateMaxPixels, undefined);
  assert.equal(createDefaultConfig().bot.imageCompression.enabled, false);
});

test('explicit image execution preserves CloudBase settings at the provider boundary', async () => {
  const cfg = createDefaultConfig();
  cfg.llm.imageEnabled = true;
  cfg.llm.imageModel = 'hy-image-v3.5-preview';
  let forwarded;
  const executor = new ExplicitExecutor({
    deps: {
      async chat() { return { text: 'unused' }; },
      async generateImages(req) { forwarded = req; return { images: ['https://img.example/result.png'] }; },
    },
    getConfig: () => cfg,
    registry: () => ({ shouldAttempt: () => true }),
  });

  await executor.handleExplicit('image.generate', { text: '雪夜灯笼' }, {
    prompt: 'a lantern in a snowy street', size: '3840x2160', width: 3840, height: 2160,
    seed: 73,
    footnote: 'Demo', useSearchTool: true,
  });
  assert.equal(forwarded.width, 3840);
  assert.equal(forwarded.height, 2160);
  assert.equal(forwarded.generateMaxPixels, undefined);
  assert.equal(forwarded.resizeMaxPixels, undefined);
  assert.equal(forwarded.seed, 73);
  assert.equal(forwarded.footnote, undefined, 'explicit Bot execution does not forward model-supplied watermark text');
  assert.equal(forwarded.useSearchTool, true);
  await executor.handleExplicit('image.generate', { text: '花园' }, {
    prompt: 'a quiet garden', generateMaxPixels: 4194304,
  });
  assert.equal(forwarded.size, undefined);
  assert.equal(forwarded.generateMaxPixels, 4194304);
});

test('model-backed dependencies pass dimensions and CloudBase options into ModelClient', async () => {
  const cfg = createDefaultConfig();
  cfg.llm.apiKeys = [{
    name: 'test-cloudbase', baseUrl: 'https://api.example.com/v1', key: 'test-key',
    enabled: true, models: [], modelsFetchedAt: '', kind: 'llm', concurrency: 1,
    dialect: 'cloudbase',
  }];
  let generateRequest;
  let editRequest;
  const artifact = { kind: 'url', data: 'https://img.example/result.png' };
  const deps = createModelBackedDeps({
    client: {
      async generateImages(_nodeIndex, req) { generateRequest = req; return { images: [artifact], raw: {} }; },
      async editImage(_nodeIndex, req) { editRequest = req; return { images: [artifact], raw: {} }; },
    },
    getConfig: () => cfg,
    getRouting: () => ({
      chatNodeIndex: 0, imageNodeIndex: 0, editNodeIndex: 0,
      interrogateNodeIndex: 0, videoNodeIndex: 0, freeModeNodeIndex: 0,
    }),
  });

  await deps.generateImages({
    model: 'hy-image-v3.5-preview', prompt: 'a lantern', width: 3840, height: 2160,
    seed: 73, resizeMaxPixels: 1572864, footnote: 'Demo', useSearchTool: true,
  });
  assert.equal(generateRequest.size, '3840x2160');
  assert.equal(generateRequest.seed, 73);
  assert.equal(generateRequest.resizeMaxPixels, 1572864);
  assert.equal(generateRequest.footnote, undefined);
  assert.equal(generateRequest.useSearchTool, true);

  await deps.editImage({
    model: 'hy-image-v3.5-preview', prompt: 'make it dusk', images: ['https://img.example/input.png'],
    size: '3840x2160', seed: 73, resizeMaxPixels: 1572864,
    footnote: 'Demo', useSearchTool: false,
  });
  assert.equal(editRequest.size, '3840x2160');
  assert.equal(editRequest.seed, 73);
  assert.equal(editRequest.resizeMaxPixels, 1572864);
  assert.equal(editRequest.footnote, undefined);
  assert.equal(editRequest.useSearchTool, false);
});

test('CloudBase maps optional image settings and does not invent resolution defaults', () => {
  const plan = cloudbaseDialect.buildImageGeneration(NODE, {
    model: 'hy-image-v3.5-preview', prompt: 'test', size: '3840x2160',
    resizeMaxPixels: 1572864, seed: 73,
    footnote: 'Demo', useSearchTool: true,
  });
  assert.equal(plan.body.size, '3840x2160');
  assert.equal('generate_max_pixels' in plan.body, false);
  assert.equal(plan.body.resize_max_pixels, 1572864);
  assert.equal(plan.body.seed, 73);
  assert.equal(plan.body.footnote, ' ', 'CloudBase footnote stays fixed even if a caller supplies a value');
  assert.deepEqual(plan.body.use_search_tool, { value: true });

  const tier = cloudbaseDialect.buildImageGeneration(NODE, {
    model: 'hy-image-v3.5-preview', prompt: 'test', generateMaxPixels: 4194304,
  });
  assert.equal(tier.body.generate_max_pixels, 4194304);
  assert.equal('size' in tier.body, false);

  const defaults = cloudbaseDialect.buildImageGeneration(NODE, { model: 'hy-image-v3.5-preview', prompt: 'test' });
  for (const key of ['size', 'generate_max_pixels', 'resize_max_pixels', 'seed', 'use_search_tool']) {
    assert.equal(key in defaults.body, false, key + ' is left to the upstream default when omitted');
  }
  assert.equal(defaults.body.footnote, ' ');
});

test('CloudBase relay改图保留同一接口的 prompt、引用图片与固定空格水印控制', () => {
  const plan = cloudbaseRelayImageDialect.buildImageEdit(
    { ...NODE, inferenceBaseUrl: NODE.baseUrl },
    {
      model: 'cloudbase/hy-image-v3.5-preview', prompt: '把服装换成水手服',
      images: ['https://img.example/input.png'], size: '1536x1024',
    },
  );
  assert.equal(plan.url, 'https://api.example.com/v1/chat/completions');
  assert.equal(plan.body.model, 'cloudbase/hy-image-v3.5-preview');
  const content = plan.body.messages.at(-1).content;
  assert.match(content[0].text, /把服装换成水手服/);
  assert.match(content[0].text, /<mio-image-options>/);
  assert.deepEqual(content[1], { type: 'image_url', image_url: { url: 'https://img.example/input.png' } });
  assert.equal('footnote' in plan.body, false, 'relay uses the fixed whitespace control internally');
});

test('CloudBase enforces documented dimensions while other API dialects filter CloudBase-only fields', () => {
  assert.throws(() => cloudbaseDialect.buildImageGeneration(NODE, {
    model: 'hy-image-v3.5-preview', prompt: 'test', size: '8192x8192',
  }), (error) => error.code === 'invalid_size');
  assert.throws(() => cloudbaseDialect.buildImageGeneration(NODE, {
    model: 'hy-image-v3.5-preview', prompt: 'test', size: '3840x2160', generateMaxPixels: 4194304,
  }), (error) => error.code === 'conflicting_size_and_pixel_budget');

  const openAi = openAiDialect.buildImageGeneration(NODE, {
    model: 'gpt-image-2', prompt: 'test', size: '1024x1024',
    generateMaxPixels: 4194304, resizeMaxPixels: 1572864, seed: 73,
    footnote: 'Demo', useSearchTool: true,
  });
  for (const key of ['generate_max_pixels', 'resize_max_pixels', 'seed', 'footnote', 'use_search_tool']) {
    assert.equal(key in openAi.body, false, key + ' must not leak into OpenAI image requests');
  }
});
