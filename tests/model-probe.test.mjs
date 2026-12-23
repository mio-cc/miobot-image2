import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as ts from 'typescript';

// Transpile this one TypeScript module in memory and use existing runtime
// dependencies. This exercises the edited source directly without a build.
const modelProbeSource = readFileSync(new URL('../apps/bot/src/model-probe.ts', import.meta.url), 'utf8');
const modelProbeRuntime = ts.transpileModule(modelProbeSource, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText
  .replace("'../../../packages/model/src/index.js'", "'" + new URL('../dist/packages/model/src/index.js', import.meta.url).href + "'")
  .replace("'./config-bridge.js'", "'" + new URL('../dist/apps/bot/src/config-bridge.js', import.meta.url).href + "'");
const modelProbeModuleUrl = 'data:text/javascript;base64,' + Buffer.from(modelProbeRuntime).toString('base64');
const { createModelProbeHandler } = await import(modelProbeModuleUrl);

function registry() {
  return {
    resolve(model) {
      if (model === 'chat-model') return { operations: ['chat'], source: 'builtin-hint' };
      if (model === 'image-model') return { operations: ['image.generate'], source: 'learned-call' };
      if (model === 'video-model') return { operations: ['video.generate'], source: 'learned-call' };
      return { operations: [], source: 'unknown' };
    },
    shouldAttempt(model, operation) {
      const known = this.resolve(model).operations;
      return known.length === 0 || known.includes(operation);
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

function fakeClient(calls, overrides = {}) {
  const groups = overrides.groups || [
    { id: 'chat-group', operation: 'chat', targets: [{ nodeIndex: 0, model: 'chat-model' }, { nodeIndex: 1, model: 'chat-model' }] },
  ];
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
      return groups;
    },
    routeTargets(model, operation, preferredNodeIndex) {
      if (overrides.routeTargets) return overrides.routeTargets(model, operation, preferredNodeIndex);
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

test('explicit missing group in a large catalog never falls through to the configured default model', async () => {
  const calls = [];
  const groups = Array.from({ length: 620 }, (_, index) => ({
    id: 'video-group-' + index,
    operation: 'video.generate',
    targets: [{ nodeIndex: index % 2, model: 'video-model' }],
  }));
  groups.push({ id: 'image-only-group', operation: 'image.generate', targets: [{ nodeIndex: 0, model: 'image-model' }] });
  groups.push({ id: 'late-chat-group', name: 'late-chat', kind: 'same-model', targets: [{ nodeIndex: 1, model: 'late-chat-model' }] });
  const client = fakeClient(calls, {
    groups,
    routeTargets: (model, operation) => (model === 'late-chat-group' || model === 'late-chat') && operation === 'chat'
      ? [{ nodeIndex: 1, model: 'late-chat-model' }]
      : [{ nodeIndex: 0, model: 'chat-model' }],
  });
  const handler = createModelProbeHandler({ client, getConfig: config, getRegistry: registry });

  const missing = await handler.probe({ action: 'test', operation: 'chat', group: 'group/does-not-exist' });
  assert.equal(missing.ok, false);
  assert.equal(missing.error, 'no_matching_route_target');
  assert.equal(missing.targets.length, 0);
  assert.equal(calls.filter((item) => item.kind === 'chat').length, 0);

  const missingModelGroup = await handler.probe({ action: 'test', operation: 'chat', model: 'auto/not-in-catalog' });
  assert.equal(missingModelGroup.error, 'no_matching_route_target');
  assert.equal(missingModelGroup.targets.length, 0);

  const wrongOperation = await handler.probe({ action: 'test', operation: 'chat', group: 'image-only-group' });
  assert.equal(wrongOperation.error, 'no_matching_route_target');
  assert.equal(wrongOperation.targets.length, 0);
  assert.equal(calls.filter((item) => item.kind === 'chat').length, 0);

  const late = await handler.probe({ action: 'test', operation: 'chat', group: 'late-chat' });
  assert.equal(late.ok, true);
  assert.deepEqual(late.targets.map((target) => [target.nodeIndex, target.model, target.testedModel]), [
    [1, 'late-chat-model', 'late-chat-model'],
  ]);
  assert.deepEqual(calls.filter((item) => item.kind === 'chat').map((item) => item.request.model), ['late-chat-model']);
});

test('exact model selection in a 600-group catalog keeps only its matching route group', async () => {
  const groups = Array.from({ length: 620 }, (_, index) => ({
    id: 'unrelated-video-' + index,
    operation: 'video.generate',
    targets: [{ nodeIndex: index % 2, model: 'video-model' }],
  }));
  groups.push({ id: 'auto/late-chat-model', kind: 'same-model', targets: [{ nodeIndex: 1, model: 'late-chat-model' }] });
  const calls = [];
  const handler = createModelProbeHandler({
    client: fakeClient(calls, {
      groups,
      routeTargets: (model, operation) => model === 'late-chat-model' && operation === 'chat'
        ? [{ nodeIndex: 1, model: 'late-chat-model' }]
        : [{ nodeIndex: 0, model: 'chat-model' }],
    }),
    getConfig: config,
    getRegistry: registry,
  });

  const result = await handler.probe({ action: 'routes', operation: 'chat', model: 'late-chat-model' });
  assert.equal(result.targets.length, 1);
  assert.deepEqual(result.targets.map((target) => [target.nodeIndex, target.model]), [[1, 'late-chat-model']]);
  assert.deepEqual(result.routeGroups.map((group) => group.id), ['auto/late-chat-model']);
  assert.equal(result.truncated, false);
  assert.equal(calls.length, 0);
});

test('operation filtering removes unrelated groups and caps broad route listings', async () => {
  const groups = [
    ...Array.from({ length: 620 }, (_, index) => ({
      id: 'video-group-' + index,
      operation: 'video.generate',
      targets: [{ nodeIndex: 0, model: 'video-model' }],
    })),
    ...Array.from({ length: 60 }, (_, index) => ({
      id: 'chat-model-group-' + index,
      kind: 'same-model',
      targets: [{ nodeIndex: index % 2, model: 'unlisted-chat-' + index }],
    })),
  ];
  const handler = createModelProbeHandler({
    client: fakeClient([], { groups, routeTargets: () => [] }),
    getConfig: config,
    getRegistry: registry,
  });

  const result = await handler.probe({ action: 'routes', operation: 'chat' });
  assert.equal(result.routeGroups.length, 48);
  assert.equal(result.truncated, true);
  assert.ok(result.routeGroups.every((group) => group.kind === 'same-model'));
  assert.ok(result.routeGroups.every((group) => group.operation === undefined || group.operation === 'chat'));
});

test('explicit unknown chat model is attempted exactly, while a known non-chat model is not sent', async () => {
  const calls = [];
  const handler = createModelProbeHandler({
    client: fakeClient(calls, { routeTargets: () => [] }),
    getConfig: config,
    getRegistry: registry,
  });

  const unknown = await handler.probe({ action: 'test', operation: 'chat', model: 'explicit-unlisted-chat' });
  assert.equal(unknown.ok, true);
  assert.deepEqual(unknown.targets.map((target) => [target.nodeIndex, target.model, target.testedModel, target.status]), [
    [0, 'explicit-unlisted-chat', 'explicit-unlisted-chat', 'healthy'],
  ]);
  assert.deepEqual(calls.filter((item) => item.kind === 'chat').map((item) => item.request.model), ['explicit-unlisted-chat']);

  calls.length = 0;
  const knownNonChat = await handler.probe({ action: 'test', operation: 'chat', model: 'image-model' });
  assert.equal(knownNonChat.ok, false);
  assert.equal(knownNonChat.targets.every((target) => target.status === 'unavailable'), true);
  assert.equal(knownNonChat.targets.every((target) => target.reason === 'model_does_not_support_chat'), true);
  assert.equal(calls.filter((item) => item.kind === 'chat').length, 0);
});

test('default chat test prioritizes the configured agent main model and main node', async () => {
  const calls = [];
  const cfg = config();
  cfg.agent.mainModel = 'configured-main-chat';
  cfg.agent.mainNodeIndex = 1;
  cfg.llm.apiKeys[1].models.push('configured-main-chat');
  const handler = createModelProbeHandler({
    client: fakeClient(calls, {
      routeTargets: (model, operation, preferredNodeIndex) => {
        assert.equal(model, 'configured-main-chat');
        assert.equal(operation, 'chat');
        assert.equal(preferredNodeIndex, 1);
        return [
          { nodeIndex: 0, model: 'configured-main-chat' },
          { nodeIndex: 1, model: 'configured-main-chat' },
        ];
      },
    }),
    getConfig: () => cfg,
    getRegistry: () => ({
      resolve: () => ({ operations: ['chat'], source: 'test-config' }),
      shouldAttempt: () => true,
    }),
  });

  const result = await handler.probe({ action: 'test', operation: 'chat' });
  assert.equal(result.ok, true);
  assert.equal(result.targets[0].nodeIndex, 1);
  assert.deepEqual(calls.filter((item) => item.kind === 'chat').map((item) => item.request.model), [
    'configured-main-chat',
    'configured-main-chat',
  ]);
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
