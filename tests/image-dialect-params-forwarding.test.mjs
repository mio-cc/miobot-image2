import test from 'node:test';
import assert from 'node:assert/strict';

import { createCapabilityRegistry, createContract, createModelClient } from '../dist/packages/model/src/index.js';
import { falDialect } from '../dist/packages/model/src/dialects/fal.js';
import { geminiDialect } from '../dist/packages/model/src/dialects/gemini.js';
import { openAiDialect } from '../dist/packages/model/src/dialects/openai.js';

const NODE = { baseUrl: 'https://api.example.test/v1', apiKey: 'k' };
const CLOUD_BASE_FIELDS = {
  seed: 42,
  footnote: 'private cloudbase option',
  generateMaxPixels: 2_359_296,
  resizeMaxPixels: 1_048_576,
  useSearchTool: { value: true },
};

function outputContract(model, params) {
  return createContract({
    key: 'test|' + model,
    model,
    op: 'image.generate',
    source: 'schema',
    params,
  });
}

function imageResponse() {
  return { status: 200, data: { data: [{ b64_json: 'aW1hZ2U=' }] } };
}

test('OpenAI image generation/edit map only contract-shaped native output fields', () => {
  const request = {
    model: 'gpt-image-2.6',
    prompt: 'a cat',
    background: 'transparent',
    outputFormat: 'webp',
    outputCompression: 83,
    moderation: 'low',
    reasoningEffort: 'high',
    ...CLOUD_BASE_FIELDS,
  };
  const generation = openAiDialect.buildImageGeneration(NODE, request);
  assert.equal(generation.body.background, 'transparent');
  assert.equal(generation.body.output_format, 'webp');
  assert.equal(generation.body.output_compression, 83);
  assert.equal(generation.body.moderation, 'low');
  assert.equal(generation.body.reasoning_effort, 'high');
  for (const key of ['footnote', 'generate_max_pixels', 'resize_max_pixels', 'use_search_tool', 'seed']) {
    assert.equal(key in generation.body, false, key + ' must not cross dialects');
  }

  const edit = openAiDialect.buildImageEdit(NODE, { ...request, images: ['https://img.test/ref.png'] });
  assert.equal(edit.body.background, 'transparent');
  assert.equal(edit.body.output_format, 'webp');
  assert.equal(edit.body.output_compression, 83);
  assert.equal(edit.body.moderation, 'low');
  assert.equal(edit.body.reasoning_effort, 'high');
  for (const key of ['footnote', 'generate_max_pixels', 'resize_max_pixels', 'use_search_tool', 'seed']) {
    assert.equal(key in edit.body, false, key + ' must not cross dialects');
  }
});

test('OpenAI contract shaping runs before builder forwarding', async () => {
  const model = 'gpt-image-2.6-contract-test';
  const contract = outputContract(model, {
    background: { kind: 'enum', enum: ['transparent', 'opaque'] },
    output_format: { kind: 'enum', enum: ['png', 'webp'] },
    output_compression: { kind: 'int', min: 0, max: 100, onlyFor: { param: 'output_format', values: ['webp'] } },
    moderation: { kind: 'enum', enum: ['auto', 'low'] },
    // reasoning_effort deliberately absent: the request shaper must remove it.
  });
  const requests = [];
  const client = createModelClient({
    nodes: [{ ...NODE, dialect: 'openai' }],
    registry: createCapabilityRegistry(),
    contracts: () => contract,
    retries: 0,
    failover: false,
    transport: async (request) => { requests.push(request); return imageResponse(); },
  });

  await client.generateImages(0, {
    model,
    prompt: 'a cat',
    background: 'transparent',
    outputFormat: 'webp',
    outputCompression: 83,
    moderation: 'low',
    reasoningEffort: 'high',
  });

  assert.equal(requests.length, 1);
  assert.equal(requests[0].body.background, 'transparent');
  assert.equal(requests[0].body.output_format, 'webp');
  assert.equal(requests[0].body.output_compression, 83);
  assert.equal(requests[0].body.moderation, 'low');
  assert.equal('reasoning_effort' in requests[0].body, false);
});

test('Fal image_size preserves contract enums and converts concrete WxH to its object form', async () => {
  const enumModel = 'openai/gpt-image-2.6/sunburst/text-to-image';
  const dimensionsModel = 'openai/gpt-image-2.6/sunburst/custom-dimensions';
  const enumContract = outputContract(enumModel, {
    image_size: {
      kind: 'size',
      enum: ['square_hd'],
    },
    output_format: { kind: 'enum', enum: ['png', 'webp'] },
    output_compression: { kind: 'int', min: 0, max: 100, onlyFor: { param: 'output_format', values: ['webp'] } },
  });
  const dimensionsContract = outputContract(dimensionsModel, {
    image_size: {
      kind: 'size',
      size: { multipleOf: 16, maxEdge: 3840, aspectMax: 3, pixels: { min: 655_360, max: 8_294_400 } },
    },
    output_format: { kind: 'enum', enum: ['png', 'webp'] },
    output_compression: { kind: 'int', min: 0, max: 100, onlyFor: { param: 'output_format', values: ['webp'] } },
  });
  const requests = [];
  const client = createModelClient({
    nodes: [{ dialect: 'fal', baseUrl: 'https://fal.run', apiKey: 'k' }],
    registry: createCapabilityRegistry(),
    contracts: (model) => model === enumModel ? enumContract : dimensionsContract,
    retries: 0,
    failover: false,
    transport: async (request) => {
      requests.push(request);
      return { status: 200, data: { images: [{ url: 'https://img.test/out.png' }] } };
    },
  });

  await client.generateImages(0, {
    model: enumModel,
    prompt: 'portrait enum',
    size: 'square_hd',
    outputFormat: 'webp',
    outputCompression: 83,
    ...CLOUD_BASE_FIELDS,
  });
  await client.generateImages(0, {
    model: dimensionsModel,
    prompt: 'explicit dimensions',
    size: '1024x1536',
    outputFormat: 'webp',
    outputCompression: 83,
    ...CLOUD_BASE_FIELDS,
  });

  assert.deepEqual(requests[0].body.image_size, 'square_hd');
  assert.deepEqual(requests[1].body.image_size, { width: 1024, height: 1536 });
  for (const request of requests) {
    assert.equal(request.body.output_format, 'webp');
    assert.equal(request.body.output_compression, 83);
    for (const key of ['seed', 'footnote', 'generate_max_pixels', 'resize_max_pixels', 'use_search_tool']) {
      assert.equal(key in request.body, false, key + ' must not cross dialects');
    }
  }
});

test('Fal direct edit builder also maps image_size enum/object and contract-format names', () => {
  const enumEdit = falDialect.buildImageEdit(
    { ...NODE, dialect: 'fal' },
    { model: 'fal-ai/image/edit', prompt: 'edit', images: ['https://img.test/ref.png'], size: 'square_hd', outputFormat: 'png' },
  );
  assert.equal(enumEdit.body.image_size, 'square_hd');
  assert.equal(enumEdit.body.output_format, 'png');

  const dimensionsEdit = falDialect.buildImageEdit(
    { ...NODE, dialect: 'fal' },
    { model: 'fal-ai/image/edit', prompt: 'edit', images: ['https://img.test/ref.png'], size: '1024x1536' },
  );
  assert.deepEqual(dimensionsEdit.body.image_size, { width: 1024, height: 1536 });
});

test('Gemini imageConfig maps documented aspectRatio/imageSize only for explicit native image models', () => {
  const knownModel = 'gemini-3.1-flash-image';
  const generation = geminiDialect.buildImageGeneration(
    { ...NODE, dialect: 'gemini' },
    {
      model: knownModel,
      prompt: 'a cat',
      aspectRatio: '8:1',
      resolution: '2k',
      ...CLOUD_BASE_FIELDS,
    },
  );
  assert.deepEqual(generation.body.generationConfig.imageConfig, { aspectRatio: '8:1', imageSize: '2K' });
  for (const key of ['seed', 'footnote', 'generate_max_pixels', 'resize_max_pixels', 'use_search_tool']) {
    assert.equal(key in generation.body, false, key + ' must not cross dialects');
  }

  const edit = geminiDialect.buildImageEdit(
    { ...NODE, dialect: 'gemini' },
    { model: 'gemini-3-pro-image', prompt: 'edit', images: [], aspectRatio: '16:9', resolution: '4K' },
  );
  assert.deepEqual(edit.body.generationConfig.imageConfig, { aspectRatio: '16:9', imageSize: '4K' });
});

test('Gemini leaves unverified models and unsupported model-specific image sizes untouched', () => {
  const unknown = geminiDialect.buildImageGeneration(
    { ...NODE, dialect: 'gemini' },
    { model: 'gemini-9-image-experimental', prompt: 'a cat', aspectRatio: '16:9', resolution: '4K' },
  );
  assert.equal('imageConfig' in unknown.body.generationConfig, false);

  const legacy = geminiDialect.buildImageGeneration(
    { ...NODE, dialect: 'gemini' },
    { model: 'gemini-2.5-flash-image', prompt: 'a cat', aspectRatio: '21:9', resolution: '2K' },
  );
  assert.deepEqual(legacy.body.generationConfig.imageConfig, { aspectRatio: '21:9' });

  const unsupported = geminiDialect.buildImageGeneration(
    { ...NODE, dialect: 'gemini' },
    { model: 'gemini-3.1-flash-image', prompt: 'a cat', aspectRatio: '7:3', resolution: '8K' },
  );
  assert.equal('imageConfig' in unsupported.body.generationConfig, false);
});
