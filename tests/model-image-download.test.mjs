import test from 'node:test';
import assert from 'node:assert/strict';

import { createModelClient } from '../dist/packages/model/src/client.js';
import { resolveImageBytes } from '../dist/packages/model/src/dialects/multipart.js';

function waitForAbort(signal) {
  assert.ok(signal instanceof AbortSignal, 'remote image downloads must receive an abort signal');
  return new Promise((resolve, reject) => {
    const abort = () => reject(new DOMException('Download aborted', 'AbortError'));
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
}

for (const phase of ['headers', 'body']) {
  test(`remote image download timeout covers waiting for ${phase}`, async () => {
    const fetchImpl = async (_url, init) => {
      if (phase === 'headers') return waitForAbort(init?.signal);
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'image/png' }),
        arrayBuffer: () => waitForAbort(init?.signal),
      };
    };
    await assert.rejects(
      () => resolveImageBytes('https://images.example/stalled.png', fetchImpl, { timeoutMs: 10 }),
      error => error.category === 'timeout' && error.code === 'image_download_timeout',
    );
  });
}

test('remote image download cancellation rejects even when fetch ignores the signal', async () => {
  const controller = new AbortController();
  let receivedSignal;
  const fetchImpl = async (_url, init) => {
    receivedSignal = init?.signal;
    return new Promise(() => {});
  };
  const pending = resolveImageBytes('https://images.example/cancelled.png', fetchImpl, { signal: controller.signal });
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  await assert.rejects(
    () => pending,
    error => error.category === 'timeout' && error.code === 'image_download_aborted' && error.retryable === false,
  );
  assert.equal(receivedSignal?.aborted, true);
});

test('remote image download rejects immediately when the signal is already aborted', async () => {
  const controller = new AbortController();
  controller.abort();
  let fetchCalls = 0;
  const fetchImpl = async () => {
    fetchCalls += 1;
    return new Promise(() => {});
  };
  await assert.rejects(
    () => resolveImageBytes('https://images.example/already-cancelled.png', fetchImpl, { signal: controller.signal }),
    error => error.category === 'timeout' && error.code === 'image_download_aborted' && error.retryable === false,
  );
  assert.equal(fetchCalls, 0);
});

test('failed image responses release their unread body', async () => {
  let cancelled = false;
  const body = new ReadableStream({ cancel() { cancelled = true; } });
  await assert.rejects(
    () => resolveImageBytes('https://images.example/failed.png', async () => new Response(body, { status: 503 })),
    error => error.category === 'upstream' && error.retryable === true,
  );
  assert.equal(cancelled, true);
});

for (const reason of ['abort', 'timeout']) {
  test(`a response arriving after image download ${reason} releases its unread body`, async () => {
    const controller = new AbortController();
    let resolveFetch;
    let cancelled = false;
    const fetchImpl = () => new Promise(resolve => { resolveFetch = resolve; });
    const pending = resolveImageBytes('https://images.example/late.png', fetchImpl, {
      signal: controller.signal,
      ...(reason === 'timeout' ? { timeoutMs: 10 } : {}),
    });
    if (reason === 'abort') controller.abort();
    await assert.rejects(
      () => pending,
      error => error.code === (reason === 'abort' ? 'image_download_aborted' : 'image_download_timeout'),
    );
    resolveFetch(new Response(new ReadableStream({ cancel() { cancelled = true; } })));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(cancelled, true);
  });
}

test('multipart image edit cancels sibling reference downloads after one fails', async t => {
  let slowSignal;
  let transportCalls = 0;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.endsWith('/failed.png')) return new Response(null, { status: 503 });
    slowSignal = init?.signal;
    return new Promise(() => {});
  });
  const client = createModelClient({
    nodes: [{ baseUrl: 'https://provider.example/v1', dialect: 'openai' }],
    transport: async () => {
      transportCalls += 1;
      throw new Error('provider must not be reached');
    },
  });
  await assert.rejects(
    () => client.editImage(0, {
      model: 'gpt-image-2',
      prompt: 'combine these images',
      images: ['https://images.example/failed.png', 'https://images.example/slow.png'],
      requestMode: 'multipart',
      timeoutMs: 1000,
    }),
    error => error.category === 'upstream' && error.retryable === true,
  );
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(slowSignal?.aborted, true);
  assert.equal(transportCalls, 0);
});

test('data URL accepts MIME parameters and normalizes the MIME type', async () => {
  const image = await resolveImageBytes('data:image/jpeg;charset=utf-8;base64,AQID');
  assert.deepEqual([...image.bytes], [1, 2, 3]);
  assert.equal(image.mimeType, 'image/jpeg');
  assert.equal(image.fileName, 'image.jpg');
});

for (const operation of ['vision', 'interrogate', 'editImage']) {
  test(`${operation}: a stalled reference image respects the request timeout and never reaches the provider`, async t => {
    t.mock.method(globalThis, 'fetch', async (_url, init) => waitForAbort(init?.signal));
    let transportCalls = 0;
    const client = createModelClient({
      nodes: [{ baseUrl: 'https://provider.example/v1', dialect: operation === 'editImage' ? 'openai' : 'gemini' }],
      transport: async () => {
        transportCalls += 1;
        return { status: 200, data: { candidates: [{ content: { parts: [{ text: 'ok' }] } }] } };
      },
    });
    const request = {
      model: operation === 'editImage' ? 'gpt-image-2' : 'gemini-2.0-flash',
      prompt: 'Describe the image',
      imageUrls: ['https://images.example/stalled.png'],
      images: ['https://images.example/stalled.png'],
      timeoutMs: 10,
    };
    await assert.rejects(
      () => client[operation](0, request),
      error => error.category === 'timeout' && error.code === 'image_download_timeout',
    );
    assert.equal(transportCalls, 0);
  });
}

test('Gemini vision uses the client default timeout when the request omits timeoutMs', async t => {
  t.mock.method(globalThis, 'fetch', async (_url, init) => waitForAbort(init?.signal));
  const client = createModelClient({
    nodes: [{ baseUrl: 'https://provider.example/v1', dialect: 'gemini' }],
    timeoutMs: 10,
    transport: async () => { throw new Error('provider must not be reached'); },
  });
  await assert.rejects(
    () => client.vision(0, { model: 'gemini-2.0-flash', prompt: 'Describe', imageUrls: ['https://images.example/stalled.png'] }),
    error => error.category === 'timeout' && error.code === 'image_download_timeout',
  );
});

test('Gemini image download strips MIME parameters before building inlineData', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array([1, 2, 3]), {
    headers: { 'content-type': 'image/jpeg; charset=binary' },
  }));
  let plan;
  const client = createModelClient({
    nodes: [{ baseUrl: 'https://provider.example', dialect: 'gemini' }],
    transport: async request => {
      plan = request;
      return { status: 200, data: { candidates: [{ content: { parts: [{ text: 'A cat.' }] } }] } };
    },
  });
  await client.vision(0, { model: 'gemini-2.0-flash', prompt: 'Describe', imageUrls: ['https://images.example/a.jpg'] });
  const imagePart = plan.body.contents[0].parts.find(part => part.inlineData);
  assert.deepEqual(imagePart.inlineData, { mimeType: 'image/jpeg', data: 'AQID' });
});
