import test from 'node:test';
import assert from 'node:assert/strict';

import { createCapabilityRegistry, createModelClient } from '../dist/packages/model/src/index.js';

function modelNode(name, baseUrl, model, extra = {}) {
  return {
    name,
    baseUrl,
    apiKey: 'test-key',
    dialect: 'openai',
    enabled: true,
    models: [model],
    ...extra,
  };
}

function scriptedTransport(handler) {
  const calls = [];
  const transport = async (request) => {
    calls.push(request);
    return handler(request, calls.length);
  };
  return { calls, transport };
}

test('ModelClient: group/image resolves concrete models and fails over across image nodes', async () => {
  const primaryModel = 'gpt-image-1';
  const fallbackModel = 'dall-e-3';
  const { calls, transport } = scriptedTransport((_request, callNumber) => {
    if (callNumber === 1) {
      return {
        status: 429,
        data: { error: { message: 'primary image node is rate limited' } },
      };
    }
    return {
      status: 200,
      data: { data: [{ url: 'https://cdn.example/fallback-image.png' }] },
    };
  });

  const client = createModelClient({
    nodes: [
      modelNode('image-primary', 'https://image-primary.example/v1', primaryModel),
      modelNode('image-fallback', 'https://image-fallback.example/v1', fallbackModel),
    ],
    retries: 0,
    transport,
  });

  assert.deepEqual(client.routeTargets('group/image', 'image.generate', 0), [
    { nodeIndex: 0, model: primaryModel },
    { nodeIndex: 1, model: fallbackModel },
  ]);

  const result = await client.generateImages(0, {
    model: 'group/image',
    prompt: 'a lighthouse at sunrise',
    size: '1024x1536',
    count: 1,
  });

  assert.equal(result.images[0].data, 'https://cdn.example/fallback-image.png');
  assert.deepEqual(calls.map((request) => ({
    method: request.method,
    url: request.url,
    model: request.body?.model,
    prompt: request.body?.prompt,
    count: request.body?.n,
  })), [
    {
      method: 'POST',
      url: 'https://image-primary.example/v1/images/generations',
      model: primaryModel,
      prompt: 'a lighthouse at sunrise',
      count: 1,
    },
    {
      method: 'POST',
      url: 'https://image-fallback.example/v1/images/generations',
      model: fallbackModel,
      prompt: 'a lighthouse at sunrise',
      count: 1,
    },
  ]);
});

test('ModelClient: group/video resolves concrete models and fails over across video nodes', async () => {
  const primaryModel = 'grok-imagine-video';
  const fallbackModel = 'Ltx2_5_22B_Dist_INT8';
  const { calls, transport } = scriptedTransport((_request, callNumber) => {
    if (callNumber === 1) {
      return {
        status: 503,
        data: { error: { message: 'primary video node unavailable' } },
      };
    }
    return {
      status: 200,
      data: { url: 'https://cdn.example/fallback-video.mp4' },
    };
  });

  const client = createModelClient({
    nodes: [
      modelNode('video-primary', 'https://video-primary.example/v1', primaryModel),
      modelNode('video-fallback', 'https://video-fallback.example/v1', fallbackModel),
    ],
    retries: 0,
    transport,
  });

  assert.deepEqual(client.routeTargets('group/video', 'video.generate', 0), [
    { nodeIndex: 0, model: primaryModel },
    { nodeIndex: 1, model: fallbackModel },
  ]);

  const result = await client.generateVideo(0, {
    model: 'group/video',
    prompt: 'waves moving around a rocky coast',
    duration: 5,
    aspectRatio: '16:9',
    resolution: '720p',
    waitForCompletion: false,
  });

  assert.equal(result.videos[0].data, 'https://cdn.example/fallback-video.mp4');
  assert.deepEqual(calls.map((request) => ({
    method: request.method,
    url: request.url,
    model: request.body?.model,
    prompt: request.body?.prompt,
    duration: request.body?.duration,
    aspectRatio: request.body?.aspect_ratio,
    resolution: request.body?.resolution,
  })), [
    {
      method: 'POST',
      url: 'https://video-primary.example/v1/videos/generations',
      model: primaryModel,
      prompt: 'waves moving around a rocky coast',
      duration: 5,
      aspectRatio: '16:9',
      resolution: '720p',
    },
    {
      method: 'POST',
      url: 'https://video-fallback.example/v1/videos/generations',
      model: fallbackModel,
      prompt: 'waves moving around a rocky coast',
      duration: 5,
      aspectRatio: '16:9',
      resolution: '720p',
    },
  ]);
});

test('ModelClient: capability-group failover reports the last failure after all media nodes fail', async () => {
  const { calls, transport } = scriptedTransport((_request, callNumber) => ({
    status: callNumber === 1 ? 429 : 503,
    data: { error: { message: 'media node ' + callNumber + ' failed' } },
  }));
  const client = createModelClient({
    nodes: [
      modelNode('image-primary', 'https://image-primary.example/v1', 'gpt-image-1'),
      modelNode('image-fallback', 'https://image-fallback.example/v1', 'dall-e-3'),
    ],
    retries: 0,
    transport,
  });

  await assert.rejects(
    () => client.generateImages(0, { model: 'group/image', prompt: 'fail clearly' }),
    (error) => error?.status === 503 && /media node 2 failed/.test(error.message),
  );
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((request) => request.body?.model), ['gpt-image-1', 'dall-e-3']);
});

test('ModelClient: group/video used for image.generate is rejected locally without sending the alias upstream', async () => {
  const calls = [];
  const client = createModelClient({
    nodes: [modelNode('video-only', 'https://video.example/v1', 'grok-imagine-video')],
    retries: 0,
    transport: async (request) => {
      calls.push(request);
      throw new Error('group/video must not reach the upstream');
    },
  });

  await assert.rejects(
    () => client.generateImages(0, { model: 'group/video', prompt: 'this must be rejected' }),
    (error) => error?.category === 'validation'
      && Boolean(error.code)
      && /group\/video|image\.generate/i.test(error.message),
  );
  assert.equal(calls.length, 0);
});

test('ModelClient: missing and empty capability groups fail locally with structured errors', async () => {
  const calls = [];
  const client = createModelClient({
    nodes: [modelNode('chat-only', 'https://chat.example/v1', 'gpt-4o')],
    retries: 0,
    transport: async (request) => {
      calls.push(request);
      throw new Error('a missing route must not reach the upstream');
    },
  });

  await assert.rejects(
    () => client.chat(0, {
      model: 'group/does-not-exist',
      messages: [{ role: 'user', content: 'missing group' }],
    }),
    (error) => error?.category === 'validation'
      && Boolean(error.code)
      && /group\/does-not-exist/i.test(error.message),
  );
  await assert.rejects(
    () => client.generateVideo(0, {
      model: 'group/video',
      prompt: 'there is no video member',
      waitForCompletion: false,
    }),
    (error) => error?.category === 'validation'
      && Boolean(error.code)
      && /group\/video/i.test(error.message),
  );
  assert.equal(calls.length, 0);
});

test('ModelClient: image-edit failover reshapes the request for the successful CloudBase candidate', async () => {
  const primaryModel = 'openai-edit-only';
  const cloudBaseModel = 'hy-image-v3.5-preview';
  const calls = [];
  const client = createModelClient({
    registry: createCapabilityRegistry({
      overrides: [{ model: primaryModel, operations: ['image.edit'] }],
    }),
    nodes: [
      modelNode('openai-edit', 'https://openai.example/v1', primaryModel),
      modelNode('cloudbase-edit', 'https://cloudbase.example/v1', cloudBaseModel, { dialect: 'cloudbase' }),
    ],
    retries: 0,
    transport: async (request) => {
      calls.push(request);
      if (calls.length === 1) {
        return { status: 503, data: { error: { message: 'OpenAI edit node unavailable' } } };
      }
      return {
        status: 200,
        data: { choices: [{ delta: { image: { url: 'https://cdn.example/cloudbase-edited.png' } } }] },
      };
    },
  });

  const result = await client.editImage(0, {
    model: 'group/image-edit',
    prompt: 'change the clothes to a sailor uniform',
    images: ['https://cdn.example/source.png'],
    size: '1024x1536',
    quality: 'high',
    requestMode: 'json-images',
  });

  assert.equal(result.images[0].data, 'https://cdn.example/cloudbase-edited.png');
  assert.equal(calls.length, 2);

  const openAiRequest = calls[0];
  assert.equal(openAiRequest.url, 'https://openai.example/v1/images/edits');
  assert.equal(openAiRequest.body.model, primaryModel);
  assert.equal(openAiRequest.body.size, undefined, 'unknown primary model is conservatively shaped');
  assert.equal(openAiRequest.body.quality, undefined, 'unknown primary model is conservatively shaped');
  assert.deepEqual(openAiRequest.body.images, [{ image_url: 'https://cdn.example/source.png' }]);

  const cloudBaseRequest = calls[1];
  assert.match(cloudBaseRequest.url, /\/v1\/ai\/cloudbase\/wand\/hunyuan-image\/v35-generation$/);
  assert.equal(cloudBaseRequest.body.model, cloudBaseModel);
  assert.equal(cloudBaseRequest.body.size, '1024x1536', 'successful candidate receives its own CloudBase shape');
  assert.equal(cloudBaseRequest.body.footnote, ' ');
  assert.equal(cloudBaseRequest.body.quality, undefined);
  assert.equal(cloudBaseRequest.body.images, undefined);
  assert.equal(cloudBaseRequest.body.messages.at(-1).content[1].image_url.url, 'https://cdn.example/source.png');
});

test('ModelClient: image-edit route chooses each member transport and fails over after a multipart 429', async () => {
  const calls = [];
  const client = createModelClient({
    nodes: [
      modelNode('openai-multipart', 'https://openai.example/v1', 'gpt-image-1'),
      modelNode('cloudbase-json', 'https://cloudbase.example/v1', 'hy-image-v3.5-preview', { dialect: 'cloudbase' }),
    ],
    retries: 3,
    transport: async (request) => {
      calls.push(request);
      if (calls.length === 1) {
        return { status: 429, data: { error: { message: 'rate limited' } } };
      }
      return {
        status: 200,
        data: { choices: [{ delta: { image: { url: 'https://cdn.example/cloudbase-route-edit.png' } } }] },
      };
    },
  });

  const result = await client.editImage(0, {
    model: 'group/image-edit',
    prompt: 'change the clothes to a sailor uniform',
    images: ['data:image/png;base64,iVBORw0KGgo='],
  });

  assert.equal(result.images[0].data, 'https://cdn.example/cloudbase-route-edit.png');
  assert.equal(calls.length, 2, 'a 429 moves to the next route member without a same-node JSON resubmission');
  assert.equal(calls[0].multipart, true);
  assert.equal(calls[0].url, 'https://openai.example/v1/images/edits');
  assert.equal(calls[0].body.get('model'), 'gpt-image-1');
  assert.equal(calls[1].multipart, undefined, 'CloudBase uses its native JSON transport');
  assert.ok(calls[1].url.endsWith('/v1/ai/cloudbase/wand/hunyuan-image/v35-generation'));
  assert.equal(calls[1].body.model, 'hy-image-v3.5-preview');
});

test('ModelClient: explicit image-edit route honors manual JSON mode for multipart-preferring models', async () => {
  const calls = [];
  const client = createModelClient({
    nodes: [
      modelNode('manual-json-primary', 'https://json-one.example/v1', 'gpt-image-1'),
      modelNode('manual-json-fallback', 'https://json-two.example/v1', 'gpt-image-1'),
    ],
    retries: 3,
    transport: async (request) => {
      calls.push(request);
      if (calls.length === 1) return { status: 503, data: { error: { message: 'primary unavailable' } } };
      return { status: 200, data: { data: [{ url: 'https://cdn.example/manual-json-edit.png' }] } };
    },
  });

  const result = await client.editImage(0, {
    model: 'group/image-edit',
    prompt: 'adjust the jacket color',
    images: ['data:image/png;base64,iVBORw0KGgo='],
    requestMode: 'json-images',
  });

  assert.equal(result.images[0].data, 'https://cdn.example/manual-json-edit.png');
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((request) => request.multipart === true), [false, false]);
});

test('ModelClient: explicit image-edit route keeps manual multipart on each OpenAI member', async () => {
  const calls = [];
  const client = createModelClient({
    nodes: [
      modelNode('manual-multipart-primary', 'https://multipart-one.example/v1', 'gpt-image-1'),
      modelNode('manual-multipart-fallback', 'https://multipart-two.example/v1', 'gpt-image-1'),
    ],
    retries: 3,
    transport: async (request) => {
      calls.push(request);
      if (calls.length === 1) return { status: 429, data: { error: { message: 'primary rate limited' } } };
      return { status: 200, data: { data: [{ url: 'https://cdn.example/manual-multipart-edit.png' }] } };
    },
  });

  const result = await client.editImage(0, {
    model: 'group/image-edit',
    prompt: 'edit with forced multipart',
    images: ['data:image/png;base64,iVBORw0KGgo='],
    requestMode: 'multipart',
  });

  assert.equal(result.images[0].data, 'https://cdn.example/manual-multipart-edit.png');
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((request) => request.multipart === true), [true, true]);
});

test('ModelClient: direct image-edit model keeps its existing no-fallback multipart behavior', async () => {
  const calls = [];
  const client = createModelClient({
    nodes: [
      modelNode('direct-primary', 'https://direct-one.example/v1', 'gpt-image-1'),
      modelNode('direct-secondary', 'https://direct-two.example/v1', 'gpt-image-1'),
    ],
    retries: 0,
    transport: async (request) => {
      calls.push(request);
      return { status: 503, data: { error: { message: 'direct model unavailable' } } };
    },
  });

  await assert.rejects(() => client.editImage(0, {
    model: 'gpt-image-1',
    prompt: 'edit directly',
    images: ['data:image/png;base64,iVBORw0KGgo='],
  }), (error) => error?.status === 503);
  assert.equal(calls.length, 1, 'the explicit-route fix must not alter direct model behavior');
  assert.equal(calls[0].multipart, true);
});

test('ModelClient: video failover polls the actual node that accepted the async job', async () => {
  const calls = [];
  const tasks = [];
  const client = createModelClient({
    nodes: [
      modelNode('video-primary', 'https://video-primary.example/v1', 'grok-imagine-video'),
      modelNode('video-fallback', 'https://video-fallback.example/v1', 'Ltx2_5_22B_Dist_INT8'),
    ],
    retries: 0,
    transport: async (request) => {
      calls.push(request);
      if (calls.length === 1) {
        return { status: 503, data: { error: { message: 'primary video node unavailable' } } };
      }
      if (calls.length === 2) {
        return { status: 200, data: { request_id: 'fallback-job-42' } };
      }
      return {
        status: 200,
        data: { status: 'done', video: { url: 'https://cdn.example/fallback-video.mp4' } },
      };
    },
  });

  const result = await client.generateVideo(0, {
    model: 'group/video',
    prompt: 'waves around a rocky coast',
    duration: 5,
    waitForCompletion: true,
    pollIntervalMs: 200,
    pollTimeoutMs: 1_000,
    onExternalTask: (taskId) => tasks.push(taskId),
  });

  assert.equal(result.videos[0].data, 'https://cdn.example/fallback-video.mp4');
  assert.deepEqual(tasks, ['fallback-job-42']);
  assert.equal(calls.length, 3);
  assert.equal(calls[0].url, 'https://video-primary.example/v1/videos/generations');
  assert.equal(calls[1].url, 'https://video-fallback.example/v1/videos/generations');
  assert.equal(calls[2].method, 'GET');
  assert.equal(calls[2].url, 'https://video-fallback.example/v1/videos/fallback-job-42');
});
