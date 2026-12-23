import test from 'node:test';
import assert from 'node:assert/strict';

import { createDefaultConfig } from '../dist/packages/config/src/index.js';
import { builtinCapabilityDescriptors } from '../dist/packages/orchestration/src/index.js';
import { ModelCapabilityHandler } from '../dist/apps/bot/src/capability-model.js';
import { ExplicitExecutor } from '../dist/apps/bot/src/explicit-executor.js';
import { createModelBackedDeps } from '../dist/apps/bot/src/deps.js';

function invocation(args, signal) {
  return {
    plan: { planId: 'media-plan' },
    step: { id: 'media-step', capability: 'video.generate', args },
    signal,
    request: {
      text: String(args.prompt || ''),
      chat: { type: 'private' },
      user: { qq: 'media-user' },
      attachments: [],
    },
  };
}

test('media schemas expose model and routeGroup selectors for all media operations', () => {
  const descriptors = builtinCapabilityDescriptors();
  for (const id of ['image.generate', 'image.edit', 'video.generate']) {
    const descriptor = descriptors.find((item) => item.id === id);
    assert.ok(descriptor, 'missing ' + id);
    const properties = descriptor.inputSchema.properties;
    for (const key of ['model', 'routeGroup', 'route_group']) assert.ok(properties[key], id + ' missing ' + key);
    assert.match(properties.routeGroup.description, /group\/image|group\/video/);
  }
});

test('capability handler forwards route selection, video parameters, and cancellation', async () => {
  let captured;
  const handler = new ModelCapabilityHandler({
    engine: {
      async handleExplicit(kind, input, params) {
        captured = { kind, input, params };
        return { kind, handled: true, videos: ['https://video.test/out.mp4'], decision: { reason: 'ok' } };
      },
    },
  }, 'video.generate');
  const controller = new AbortController();

  await handler.execute(invocation({
    prompt: 'animate the scene',
    model: 'grok-imagine-video',
    route_group: 'group/video',
    image_url: 'https://img.test/start.png',
    imageRole: 'first-frame',
    aspect_ratio: '9:16',
    resolution: '1080p',
    duration: 8,
    prompt_expansion_mode: 'quality',
    timeout_ms: 1234,
    poll_timeout_ms: 5678,
    poll_interval_ms: 321,
    wait_for_completion: false,
  }, controller.signal));

  assert.equal(captured.input.signal, controller.signal);
  assert.equal(captured.params.model, 'grok-imagine-video');
  assert.equal(captured.params.routeGroup, 'group/video');
  assert.equal(captured.params.imageUrl, 'https://img.test/start.png');
  assert.equal(captured.params.imageRole, 'first-frame');
  assert.equal(captured.params.aspectRatio, '9:16');
  assert.equal(captured.params.resolution, '1080p');
  assert.equal(captured.params.duration, 8);
  assert.equal(captured.params.promptExpansionMode, 'quality');
  assert.equal(captured.params.timeoutMs, 1234);
  assert.equal(captured.params.pollTimeoutMs, 5678);
  assert.equal(captured.params.pollIntervalMs, 321);
  assert.equal(captured.params.waitForCompletion, false);
});

test('explicit executor chooses operation groups, validates aliases by targets, and keeps the signal', async () => {
  const cfg = createDefaultConfig();
  Object.assign(cfg.llm, { imageModel: '', editModel: '', videoModel: '' });
  cfg.llm.imageEnabled = true;
  cfg.llm.videoEnabled = true;
  const calls = [];
  const groups = [
    { id: 'group/image', operation: 'image.generate', members: [{ nodeIndex: 0, model: 'image-a' }] },
    { id: 'group/image-edit', operation: 'image.edit', members: [{ nodeIndex: 0, model: 'image-a' }] },
    { id: 'group/video', operation: 'video.generate', members: [{ nodeIndex: 1, model: 'video-a' }] },
  ];
  const deps = {
    routeGroups() { return groups; },
    routeTargets(model, operation) {
      const group = groups.find((item) => item.id === model && item.operation === operation);
      return group ? group.members : [];
    },
    async chat() { return { text: 'fallback' }; },
    async generateImages(request) { calls.push(['image', request]); return { images: ['https://img.test/out.png'] }; },
    async editImage(request) { calls.push(['edit', request]); return { images: ['https://img.test/edit.png'] }; },
    async generateVideo(request) { calls.push(['video', request]); return { videos: ['https://video.test/out.mp4'] }; },
  };
  const executor = new ExplicitExecutor({
    deps,
    getConfig: () => cfg,
    // A group must be accepted from routeTargets without asking the registry
    // to classify the literal group ID as a provider model.
    registry: () => ({ shouldAttempt() { throw new Error('registry must not inspect a valid route group'); } }),
  });
  const controller = new AbortController();
  const input = { text: 'media', images: ['https://img.test/source.png'], chatType: 'private', sessionId: 'media-session', signal: controller.signal };

  await executor.handleExplicit('image.generate', input, { prompt: 'new image' });
  await executor.handleExplicit('image.edit', input, { prompt: 'edit image' });
  await executor.handleExplicit('video.generate', input, {
    prompt: 'animate', duration: 0, aspectRatio: '16:9', resolution: '720p', imageRole: 'first-frame',
  });

  assert.equal(calls[0][1].model, 'group/image');
  assert.equal(calls[0][1].signal, controller.signal);
  assert.equal(calls[1][1].model, 'group/image-edit');
  assert.equal(calls[1][1].signal, controller.signal);
  assert.equal(calls[2][1].model, 'group/video');
  assert.equal(calls[2][1].duration, 0);
  assert.equal(calls[2][1].aspectRatio, '16:9');
  assert.equal(calls[2][1].resolution, '720p');
  assert.equal(calls[2][1].signal, controller.signal);

  // A model chosen in 用途分配 must not be overwritten by the catch-all capability group.
  groups.push({ id: 'auto/image-a', members: [{ nodeIndex: 0, model: 'image-a' }], operation: 'image.generate' });
  cfg.llm.imageModel = 'auto/image-a';
  await executor.handleExplicit('image.generate', input, { prompt: 'configured group' });
  assert.equal(calls[3][1].model, 'auto/image-a');
  await executor.handleExplicit('image.generate', input, { prompt: 'override', routeGroup: 'group/image' });
  assert.equal(calls[4][1].model, 'group/image');
  cfg.llm.imageModel = 'image-a';
  deps.routeTargets = model => model === 'image-a' ? groups[0].members : [];
  await executor.handleExplicit('image.generate', input, { prompt: 'configured model' });
  assert.equal(calls[5][1].model, 'image-a');
});

test('model-backed media deps forward edit/video timeout and cancellation fields', async () => {
  const cfg = createDefaultConfig();
  cfg.llm.apiKeys = [{
    name: 'media-node', baseUrl: 'https://provider.test/v1', key: 'key', enabled: true,
    models: [], modelsFetchedAt: '', kind: 'llm', concurrency: 0, dialect: 'openai',
  }];
  let editRequest;
  let videoRequest;
  const artifact = { kind: 'url', data: 'https://media.test/out' };
  const client = {
    async editImage(_nodeIndex, request) { editRequest = request; return { images: [artifact], raw: {} }; },
    async generateVideo(_nodeIndex, request) { videoRequest = request; return { videos: [artifact], raw: {}, pending: false }; },
  };
  const deps = createModelBackedDeps({
    client,
    getConfig: () => cfg,
    getRouting: () => ({
      chatNodeIndex: 0, imageNodeIndex: 0, editNodeIndex: 0,
      interrogateNodeIndex: 0, videoNodeIndex: 0, freeModeNodeIndex: 0,
      imageTimeoutMs: 300000, videoTimeoutMs: 300000, videoPollTimeoutMs: 600000, videoPollIntervalMs: 5000,
    }),
  });
  const controller = new AbortController();

  await deps.editImage({
    model: 'image-model', prompt: 'edit', images: ['https://img.test/source.png'],
    requestMode: 'json-image', timeoutMs: 1234, signal: controller.signal,
  });
  await deps.generateVideo({
    model: 'video-model', prompt: 'video', duration: 0, aspectRatio: '1:1', resolution: '480p',
    promptExpansionMode: 'disabled', timeoutMs: 2345, pollTimeoutMs: 6789, pollIntervalMs: 456,
    waitForCompletion: false, signal: controller.signal,
  });

  assert.equal(editRequest.requestMode, 'json-image');
  assert.equal(editRequest.timeoutMs, 1234);
  assert.equal(editRequest.signal, controller.signal);
  assert.equal(videoRequest.duration, 0);
  assert.equal(videoRequest.aspectRatio, '1:1');
  assert.equal(videoRequest.resolution, '480p');
  assert.equal(videoRequest.promptExpansionMode, 'disabled');
  assert.equal(videoRequest.timeoutMs, 2345);
  assert.equal(videoRequest.pollTimeoutMs, 6789);
  assert.equal(videoRequest.pollIntervalMs, 456);
  assert.equal(videoRequest.waitForCompletion, false);
  assert.equal(videoRequest.signal, controller.signal);
});
