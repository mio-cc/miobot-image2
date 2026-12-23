import test from 'node:test';
import assert from 'node:assert/strict';

import { ImageModule } from '../dist/packages/image/src/index.js';

class FakeMediaLlm {
  calls = [];

  async generateImages(request) {
    this.calls.push({ method: 'generateImages', request });
    return { images: [{ kind: 'url', data: 'https://img.test/generated.png', index: 0 }], raw: {}, status: 200 };
  }

  async editImage(request) {
    this.calls.push({ method: 'editImage', request });
    return { images: [{ kind: 'url', data: 'https://img.test/edited.png', index: 0 }], raw: {}, status: 200 };
  }

  async generateVideo(request) {
    this.calls.push({ method: 'generateVideo', request });
    return {
      videos: [{ kind: 'url', data: 'https://video.test/out.mp4', index: 0 }],
      raw: {},
      status: 200,
      pending: false,
    };
  }

  async createVision(request) {
    this.calls.push({ method: 'createVision', request });
    return { text: 'vision', raw: {}, status: 200 };
  }
}

function requestOf(llm, method) {
  const call = llm.calls.find((item) => item.method === method);
  assert.ok(call, 'missing ' + method + ' call');
  return call.request;
}

test('image module chooses route groups while preserving an explicit primary model', async () => {
  const llm = new FakeMediaLlm();
  const module = new ImageModule({
    llm,
    imageModel: 'configured-image-model',
    imageRouteGroup: 'group/image',
    editRouteGroup: 'group/image-edit',
    videoRouteGroup: 'group/video',
    videoModel: 'configured-video-model',
  });

  await module.generate({
    rawPrompt: 'a glass house',
    model: 'primary-image-model',
    width: 1536,
    height: 1024,
    aspect_ratio: '16:9',
    resolution: '2k',
    count: 2,
    quality: 'high',
    background: 'transparent',
    output_format: 'webp',
    output_compression: 0,
    moderation: 'low',
    reasoning_effort: 'high',
    seed: 0,
    generate_max_pixels: 2359296,
    resize_max_pixels: 1048576,
    use_search_tool: false,
    session: 'session-1',
    conversationHistory: [{ role: 'user', content: 'previous' }],
    assembledHistory: [{ role: 'assistant', content: 'assembled' }],
  });

  const generation = requestOf(llm, 'generateImages');
  assert.equal(generation.model, 'primary-image-model', 'explicit model must remain the selector when no routeGroup is chosen');
  assert.equal(generation.routeGroup, undefined);
  assert.equal(generation.size, '1536x1024');
  assert.equal(generation.count, 2);
  assert.equal(generation.aspectRatio, '16:9');
  assert.equal(generation.resolution, '2k');
  assert.equal(generation.quality, 'high');
  assert.equal(generation.background, 'transparent');
  assert.equal(generation.outputFormat, 'webp');
  assert.equal(generation.outputCompression, 0);
  assert.equal(generation.moderation, 'low');
  assert.equal(generation.reasoningEffort, 'high');
  assert.equal(generation.seed, 0);
  assert.equal(generation.generateMaxPixels, 2359296);
  assert.equal(generation.resizeMaxPixels, 1048576);
  assert.equal(generation.useSearchTool, false);
  assert.equal(generation.session, 'session-1');
  assert.deepEqual(generation.conversationHistory, [{ role: 'user', content: 'previous' }]);
  assert.deepEqual(generation.assembledHistory, [{ role: 'assistant', content: 'assembled' }]);

  await module.generate({ rawPrompt: 'grouped image', model: 'primary-image-model', routeGroup: 'group/image' });
  assert.equal(requestOf(llm, 'generateImages').model, 'primary-image-model');
  assert.equal(llm.calls.filter((item) => item.method === 'generateImages')[1].request.model, 'group/image');
  assert.equal(llm.calls.filter((item) => item.method === 'generateImages')[1].request.routeGroup, 'group/image');
});

test('image edit forwards dimensions, aliases, mask and the image-edit route group', async () => {
  const llm = new FakeMediaLlm();
  const module = new ImageModule({ llm, imageModel: 'main-image', editModel: 'main-edit' });
  const source = 'data:image/png;base64,source';

  await module.edit({
    rawPrompt: 'replace the sky',
    images: [source],
    mask: 'data:image/png;base64,mask',
    route_group: 'group/image-edit',
    width: 1200,
    height: 800,
    aspectRatio: '3:2',
    resolution: '1k',
    outputFormat: 'png',
    outputCompression: 0,
    reasoningEffort: 'medium',
    seed: 0,
    useSearchTool: false,
    request_mode: 'json-image',
  });

  const edit = requestOf(llm, 'editImage');
  assert.equal(edit.model, 'group/image-edit');
  assert.equal(edit.routeGroup, 'group/image-edit');
  assert.equal(edit.size, '1200x800');
  assert.equal(edit.aspectRatio, '3:2');
  assert.equal(edit.resolution, '1k');
  assert.equal(edit.outputFormat, 'png');
  assert.equal(edit.outputCompression, 0);
  assert.equal(edit.reasoningEffort, 'medium');
  assert.equal(edit.seed, 0);
  assert.equal(edit.useSearchTool, false);
  assert.deepEqual(edit.images, [source]);
  assert.equal(edit.mask, 'data:image/png;base64,mask');
  assert.equal(edit.requestMode, 'json-image');
});

test('video forwards group, image role, ratio, resolution, duration and polling options', async () => {
  const llm = new FakeMediaLlm();
  const module = new ImageModule({ llm, imageModel: 'main-image', videoModel: 'main-video' });

  const result = await module.video({
    rawPrompt: 'duration=8! 9:16! 1080p! animate this scene',
    routeGroup: 'group/video',
    imageUrl: 'https://img.test/start.png',
    imageRole: 'first-frame',
    promptExpansionMode: 'quality',
    timeoutMs: 12345,
    pollTimeoutMs: 60000,
    pollIntervalMs: 750,
    waitForCompletion: false,
  });

  const video = requestOf(llm, 'generateVideo');
  assert.equal(video.model, 'group/video');
  assert.equal(video.imageUrl, 'https://img.test/start.png');
  assert.equal(video.imageRole, 'first-frame');
  assert.equal(video.aspectRatio, '9:16');
  assert.equal(video.resolution, '1080p');
  assert.equal(video.duration, 8);
  assert.equal(video.promptExpansionMode, 'quality');
  assert.equal(video.timeoutMs, 12345);
  assert.equal(video.pollTimeoutMs, 60000);
  assert.equal(video.pollIntervalMs, 750);
  assert.equal(video.waitForCompletion, false);
  assert.equal(result.prompt, 'animate this scene');
  assert.deepEqual(result.videos, ['https://video.test/out.mp4']);
  assert.equal(result.params.duration, 8);
  assert.equal(result.params.resolution, '1080p');
});

test('configured route groups are used only when the caller omits model and routeGroup', async () => {
  const llm = new FakeMediaLlm();
  const module = new ImageModule({
    llm,
    imageModel: 'configured-image',
    imageRouteGroup: 'group/image',
    videoModel: 'configured-video',
    videoRouteGroup: 'group/video',
  });

  await module.generate({ rawPrompt: 'default group' });
  await module.video({ rawPrompt: 'default video', model: 'primary-video' });

  const imageCalls = llm.calls.filter((item) => item.method === 'generateImages');
  assert.equal(imageCalls[0].request.model, 'group/image');
  assert.equal(requestOf(llm, 'generateVideo').model, 'primary-video');
});
