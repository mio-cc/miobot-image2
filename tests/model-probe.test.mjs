import test from 'node:test';
import assert from 'node:assert/strict';
import { createModelProbeHandler } from '../dist/apps/bot/src/model-probe.js';

function registry() {
  return {
    resolve(model) {
      if (model === 'chat-model') return { operations: ['chat'], source: 'builtin-hint' };
      if (model === 'image-model') return { operations: ['image.generate'], source: 'learned-call' };
      if (model === 'video-model') return { operations: ['video.generate'], source: 'learned-call' };
      return { operations: [], source: 'unknown' };
    },
  };
}

function config() {
  return {
    llm: {
      apiKeys: [
        { name: 'node-0', baseUrl: 'https://secret.example/v1?api_key=do-not-output', key: 'secret-key', enabled: true, models: ['image-model', 'chat-model'] },
        { name: 'node-1', baseUrl: 'https://other.example/v1', key: 'secret-key-2', enabled: true, models: ['chat-model', 'video-model'] },
      ],
      chatModel: 'chat-model',
      chatNodeIndex: 0,
    },
    agent: { mainModel: 'chat-model', mainNodeIndex: 0 },
  };
}

function fakeClient(calls) {
  const probe = {
    async chat(nodeIndex, request) {
      calls.push({ kind: 'chat', nodeIndex, request });
      return { text: 'OK', raw: {}, status: 200 };
    },
    async generateImages(nodeIndex, request) {
      calls.push({ kind: 'image', nodeIndex, request });
      return { images: [{ kind: 'url', data: 'https://cdn.example/secret.png', index: 0 }], raw: {}, status: 200 };
    },
    async generateVideo(nodeIndex, request) {
      calls.push({ kind: 'video', nodeIndex, request });
      return { videos: [{ kind: 'url', data: 'https://cdn.example/secret.mp4', requestId: 'job-secret', index: 0 }], raw: {}, pending: true, status: 200 };
    },
  };
  return {
    routeGroups() {
      return [{ id: 'chat-group', operation: 'chat', targets: [{ nodeIndex: 0, model: 'chat-model' }, { nodeIndex: 1, model: 'chat-model' }] }];
    },
    routeTargets(model, operation, preferredNodeIndex) {
      const items = operation === 'video.generate'
        ? [{ nodeIndex: 1, model: 'video-model' }]
        : [{ nodeIndex: 0, model }, { nodeIndex: 1, model }];
      if (preferredNodeIndex === 1) return items.reverse();
      return items;
    },
    createProbeClient(options) {
      calls.push({ kind: 'factory', options });
      return probe;
    },
    async chat() { throw new Error('production client must not be used for probes'); },
  };
}

test('model probe routes/status are bounded and redact endpoint credentials', async () => {
  const calls = [];
  const handler = createModelProbeHandler({ client: fakeClient(calls), getConfig: config, getRegistry: registry });
  const result = await handler.probe({ action: 'routes', operation: 'chat', maxTargets: 1 });
  assert.equal(result.ok, true);
  assert.equal(result.targets.length, 1);
  assert.equal(result.generationPerformed, false);
  assert.equal(JSON.stringify(result).includes('secret.example'), false);
  assert.equal(JSON.stringify(result).includes('api_key'), false);
  assert.equal(calls.length, 0);
});

test('chat test selects a known chat model instead of the first image model and disables failover', async () => {
  const calls = [];
  const handler = createModelProbeHandler({ client: fakeClient(calls), getConfig: config, getRegistry: registry });
  const result = await handler.probe({ action: 'test', operation: 'chat', model: 'chat-model', maxTargets: 2 });
  assert.equal(result.ok, true);
  assert.equal(result.summary.tested, 2);
  assert.deepEqual(calls.filter((item) => item.kind === 'chat').map((item) => item.request.model), ['chat-model', 'chat-model']);
  assert.ok(calls.some((item) => item.kind === 'factory' && item.options.failover === false && item.options.retries === 0));
  assert.equal(JSON.stringify(result).includes('cdn.example'), false);
});

test('media probes are dry-run by default and require explicit generation permission', async () => {
  const calls = [];
  const handler = createModelProbeHandler({ client: fakeClient(calls), getConfig: config, getRegistry: registry });
  const dry = await handler.probe({ action: 'test', operation: 'image.generate', model: 'image-model' });
  assert.equal(dry.ok, false);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.generationPerformed, false);
  assert.equal(calls.filter((item) => item.kind === 'image').length, 0);

  const live = await handler.probe({ action: 'test', operation: 'image.generate', model: 'image-model', allowGeneration: true, prompt: 'probe image' });
  assert.equal(live.ok, true);
  assert.equal(live.generationPerformed, true);
  assert.equal(live.artifactsSuppressed, true);
  assert.equal(calls.find((item) => item.kind === 'image').request.count, 1);
  assert.equal(JSON.stringify(live).includes('secret.png'), false);
});

test('video probe reports accepted job without exposing its id or URL', async () => {
  const calls = [];
  const handler = createModelProbeHandler({ client: fakeClient(calls), getConfig: config, getRegistry: registry });
  const result = await handler.probe({ action: 'test', operation: 'video.generate', model: 'video-model', allowGeneration: true, prompt: 'probe video' });
  assert.equal(result.ok, true);
  assert.equal(result.targets[0].jobAccepted, true);
  assert.equal(JSON.stringify(result).includes('job-secret'), false);
  assert.equal(JSON.stringify(result).includes('secret.mp4'), false);
});

test('model probe honors cancellation before any target request', async () => {
  const calls = [];
  const handler = createModelProbeHandler({ client: fakeClient(calls), getConfig: config, getRegistry: registry });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(() => handler.probe({ action: 'test', operation: 'chat', model: 'chat-model' }, controller.signal));
  assert.equal(calls.filter((item) => item.kind === 'chat').length, 0);
});
