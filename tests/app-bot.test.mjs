import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createBotApp,
  createModelBackedDeps,
  artifactToString,
  toModelNodes,
  toBotRouting,
} from '../dist/apps/bot/src/main.js';
import { createDefaultConfig } from '../dist/packages/config/src/index.js';

function makeClient() {
  const calls = [];
  return {
    calls,
    can: (model, op) => {
      if (op === 'vision') return /gpt-4o/.test(model);
      if (op === 'image.generate' || op === 'image.edit') return /image|dall|flux/.test(model);
      if (op === 'interrogate') return /gpt-4o/.test(model);
      return true;
    },
    chat: async (idx, req) => { calls.push(['chat', idx, req]); return { text: 'CHAT', raw: {} }; },
    vision: async (idx, req) => { calls.push(['vision', idx, req]); return { text: 'VISION', raw: {} }; },
    generateImages: async (idx, req) => { calls.push(['generate', idx, req]); return { images: [{ kind: 'base64', data: 'AAAA', mimeType: 'image/png', index: 0 }], raw: {} }; },
    editImage: async (idx, req) => { calls.push(['edit', idx, req]); return { images: [{ kind: 'url', data: 'http://x/a.png', index: 0 }], raw: {} }; },
    interrogate: async (idx, req) => { calls.push(['interrogate', idx, req]); return { text: 'DESC', raw: {} }; },
  };
}

test('config-bridge: toModelNodes maps apiKeys -> ModelNode with default openai dialect', () => {
  const cfg = createDefaultConfig();
  cfg.llm.apiKeys = [{ name: 'n1', baseUrl: 'http://a', key: 'sk-1', enabled: true, models: ['gpt-4o-mini'], modelsFetchedAt: '' }];
  const nodes = toModelNodes(cfg);
  assert.equal(nodes.length, 1);
  assert.equal(nodes[0].dialect, 'openai');
  assert.equal(nodes[0].baseUrl, 'http://a');
  assert.equal(nodes[0].apiKey, 'sk-1');
  assert.deepEqual(nodes[0].models, ['gpt-4o-mini']);
});

test('config-bridge: inferDialect honors explicit dialect / provider, falls back to openai', () => {
  const cfg = createDefaultConfig();
  cfg.llm.apiKeys = [
    { name: 'a', baseUrl: 'http://a', key: '', enabled: true, models: [], modelsFetchedAt: '', dialect: 'anthropic' },
    { name: 'b', baseUrl: 'http://b', key: '', enabled: true, models: [], modelsFetchedAt: '', provider: 'gemini' },
    { name: 'c', baseUrl: 'http://c', key: '', enabled: true, models: [], modelsFetchedAt: '', provider: 'some-proxy' },
  ];
  const nodes = toModelNodes(cfg);
  assert.equal(nodes[0].dialect, 'anthropic');
  assert.equal(nodes[1].dialect, 'gemini');
  assert.equal(nodes[2].dialect, 'openai');
});

test('config-bridge: routing node indexes pulled from AppConfig', () => {
  const cfg = createDefaultConfig();
  cfg.llm.chatNodeIndex = 2;
  cfg.llm.imageModel = 'gpt-image-2';
  const r = toBotRouting(cfg);
  assert.equal(r.chatNodeIndex, 2);
  assert.equal(typeof r.imageNodeIndex, 'number');
});

test('deps: chat without images -> client.chat with user message', async () => {
  const client = makeClient();
  const deps = createModelBackedDeps({ client, getRouting: () => ({ chatNodeIndex: 2, imageNodeIndex: 0, editNodeIndex: 0, interrogateNodeIndex: 0, freeModeNodeIndex: 0 }) });
  const r = await deps.chat({ model: 'gpt-4o-mini', text: '你好' });
  assert.equal(r.text, 'CHAT');
  assert.deepEqual(client.calls[0], ['chat', 2, { model: 'gpt-4o-mini', messages: [{ role: 'user', content: '你好' }], maxTokens: 2000 }]);
});

test('deps: chat with images on vision-capable model -> client.vision', async () => {
  const client = makeClient();
  const deps = createModelBackedDeps({ client, getRouting: () => ({ chatNodeIndex: 1, imageNodeIndex: 0, editNodeIndex: 0, interrogateNodeIndex: 0, freeModeNodeIndex: 0 }) });
  const r = await deps.chat({ model: 'gpt-4o', text: '这是什么', images: ['http://x/i.png'] });
  assert.equal(r.text, 'VISION');
  assert.equal(client.calls[0][0], 'vision');
  assert.equal(client.calls[0][1], 1);
  assert.deepEqual(client.calls[0][2].imageUrls, ['http://x/i.png']);
});

test('deps: generate/edit convert artifacts to strings; interrogate maps images->imageUrls', async () => {
  const client = makeClient();
  const deps = createModelBackedDeps({ client, getRouting: () => ({ chatNodeIndex: 0, imageNodeIndex: 5, editNodeIndex: 6, interrogateNodeIndex: 7, freeModeNodeIndex: 0 }) });

  const gen = await deps.generateImages({ model: 'gpt-image-2', prompt: 'cat', size: '1024x1024', count: 2 });
  assert.deepEqual(gen.images, ['data:image/png;base64,AAAA']);
  assert.equal(client.calls[0][1], 5);

  const edit = await deps.editImage({ model: 'gpt-image-2', prompt: 'bg', images: ['data:image/png;base64,XX'] });
  assert.deepEqual(edit.images, ['http://x/a.png']);
  assert.equal(client.calls[1][1], 6);

  const desc = await deps.interrogate({ model: 'gpt-4o', images: ['http://x/i.png'], prompt: 'p' });
  assert.equal(desc.text, 'DESC');
  assert.deepEqual(client.calls[2][2], { model: 'gpt-4o', imageUrls: ['http://x/i.png'], prompt: 'p' });
});

test('artifactToString: base64 -> data URL, url -> passthrough', () => {
  assert.equal(artifactToString({ kind: 'base64', data: 'QQ', mimeType: 'image/jpeg', index: 0 }), 'data:image/jpeg;base64,QQ');
  assert.equal(artifactToString({ kind: 'base64', data: 'QQ', index: 0 }), 'data:image/png;base64,QQ');
  assert.equal(artifactToString({ kind: 'url', data: 'http://x/a.png', index: 0 }), 'http://x/a.png');
});

test('deps: interrogate 无用户要求时回退 llm.interrogatePromptTemplate（注册表 image.interrogate 条目）', async () => {
  const client = makeClient();
  const cfg = createDefaultConfig();
  cfg.llm.interrogatePromptTemplate = '自定义反推提示词';
  const deps = createModelBackedDeps({
    client,
    getConfig: () => cfg,
    getRouting: () => ({ chatNodeIndex: 0, imageNodeIndex: 0, editNodeIndex: 0, interrogateNodeIndex: 7, freeModeNodeIndex: 0 }),
  });

  // 用户只发图没给反推要求 → 用配置的默认反推提示词，而不是 ModelClient 内置兜底
  await deps.interrogate({ model: 'gpt-4o', images: ['http://x/i.png'], prompt: undefined });
  assert.equal(client.calls[0][2].prompt, '自定义反推提示词');

  // 配置也为空时才落到 ModelClient 内置兜底（prompt 为 undefined 透传）
  cfg.llm.interrogatePromptTemplate = '';
  await deps.interrogate({ model: 'gpt-4o', images: ['http://x/i.png'], prompt: undefined });
  assert.equal(client.calls[1][2].prompt, undefined);

  // 用户显式给出反推要求时永远优先用户文本
  await deps.interrogate({ model: 'gpt-4o', images: ['http://x/i.png'], prompt: '用英文描述这张图' });
  assert.equal(client.calls[2][2].prompt, '用英文描述这张图');
});

test('createBotApp: end-to-end 画一只猫 -> image.generate via injected client', async () => {
  const client = makeClient();
  const app = createBotApp({ getConfig: () => createDefaultConfig(), client });
  const r = await app.engine.handleExplicit('image.generate', { text: '画一只猫', chatType: 'private', sessionId: 'private:1' }, { prompt: '画一只猫' });
  assert.equal(r.kind, 'image.generate');
  assert.deepEqual(r.images, ['data:image/png;base64,AAAA']);
  assert.equal(client.calls[0][0], 'generate');
});

test('createBotApp: chat fallback when image model lacks capability (gated to chat)', async () => {
  const client = makeClient();
  const cfg = createDefaultConfig();
  cfg.llm.imageModel = 'deepseek-chat'; // 纯文本模型
  cfg.llm.editModel = 'deepseek-chat';
  const app = createBotApp({ getConfig: () => cfg, client });
  const r = await app.engine.handleExplicit('image.generate', { text: '画一只猫', chatType: 'private', sessionId: 'private:1' }, { prompt: '画一只猫' });
  assert.equal(r.kind, 'chat');
  assert.equal(client.calls.some((c) => c[0] === 'generate'), false);
});

test('createBotApp: persona changes take effect on the next text and vision chat', async () => {
  const client = makeClient();
  const cfg = createDefaultConfig();
  cfg.bot.persona.enabled = true;
  cfg.bot.persona.name = '小米';
  cfg.bot.persona.systemPrompt = '回答简洁';
  const app = createBotApp({ getConfig: () => cfg, client });

  await app.engine.handleExplicit('chat', { text: '你好', chatType: 'private', sessionId: 'private:persona-text' }, { prompt: '你好' });
  assert.equal(client.calls[0][2].messages[0].content, '你的名字是小米。\n回答简洁');

  cfg.bot.persona.name = '小麦';
  cfg.bot.persona.systemPrompt = '回答详细';
  await app.engine.handleExplicit('chat', { text: '这张图是什么', images: ['https://example.com/image.png'], chatType: 'private', sessionId: 'private:persona-vision' }, { prompt: '这张图是什么' });
  assert.equal(client.calls[1][0], 'vision');
  assert.match(client.calls[1][2].prompt, /你的名字是小麦。\n回答详细/);

  cfg.bot.groupOverrides['3000'] = { persona: { name: '小群', systemPrompt: '群内回答要活泼' } };
  await app.engine.handleExplicit('chat', { text: '你好群友', chatType: 'group', groupId: '3000', sessionId: 'group:3000:1' }, { prompt: '你好群友' });
  assert.equal(client.calls[2][2].messages[0].content, '你的名字是小群。\n群内回答要活泼');
});

test('createBotApp: ComfyUI image node is routed through ComfyUI even with injected model client', async () => {
  const client = makeClient();
  const cfg = createDefaultConfig();
  cfg.llm.imageEnabled = true;
  cfg.llm.imageNodeIndex = 0;
  cfg.llm.imageModel = 'z-image-turbo';
  cfg.llm.capabilityOverrides = [{ model: 'z-image-turbo', operations: ['image.generate'] }];
  cfg.comfyuiTransform.enabled = false;
  cfg.llm.apiKeys = [{
    name: 'Comfy', provider: '', kind: 'comfyui', baseUrl: 'http://comfy.test', key: '', enabled: true,
    models: ['z-image-turbo'], modelsFetchedAt: '', concurrency: 0,
    comfyui: {
      pollTimeoutMs: 1000, pollIntervalMs: 1, maxBatchSize: 1,
      profiles: [{
        id: 'z-image-turbo', name: 'Z-Image Turbo',
        workflow: { '1': { class_type: 'SaveImage', inputs: { text: '' } } },
        parameterMap: { prompt: '1.inputs.text' },
        defaults: { prompt: '' }, constraints: {},
        outputNodeId: '1',
      }],
    },
  }];

  const realFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, init) => {
    requests.push([String(url), init]);
    if (String(url).endsWith('/prompt')) {
      return new Response(JSON.stringify({ prompt_id: 'p1' }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (String(url).includes('/history/p1')) {
      return new Response(JSON.stringify({ p1: { status: { status_str: 'success', completed: true }, outputs: { '1': { images: [{ filename: 'a.png', subfolder: '', type: 'output' }] } } } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (String(url).includes('/view?')) {
      return new Response(Buffer.from([137, 80, 78, 71]), { status: 200, headers: { 'content-type': 'image/png' } });
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  try {
    const app = createBotApp({ getConfig: () => cfg, client });
  const r = await app.engine.handleExplicit('image.generate', { text: '画一只猫', chatType: 'private', sessionId: 'private:1' }, { prompt: '画一只猫' });
    assert.equal(r.kind, 'image.generate');
    assert.equal(client.calls.some((c) => c[0] === 'generate'), false);
    assert.ok(requests.some(([url]) => String(url).endsWith('/prompt')));
    assert.ok(r.images?.[0]?.startsWith('data:image/png;base64,'));
  } finally {
    globalThis.fetch = realFetch;
  }
});
