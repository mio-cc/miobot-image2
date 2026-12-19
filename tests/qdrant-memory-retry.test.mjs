import test from 'node:test';
import assert from 'node:assert/strict';
import { QdrantMemoryService } from '../dist/apps/bot/src/qdrant-memory-service.js';
import { createDefaultConfig } from '../dist/packages/config/src/index.js';

function config() {
  const cfg = createDefaultConfig();
  cfg.orchestration.memory.enabled = true;
  cfg.orchestration.memory.autoIngest = true;
  cfg.orchestration.memory.embeddingModel = 'test-embedding';
  cfg.orchestration.memory.embeddingDimensions = 3;
  return cfg;
}

const item = {
  botId: 'bot', chatType: 'group', groupId: 'group', userId: 'user',
  role: 'user', text: 'a pending memory row', messageId: 'row-1',
};

test('Qdrant unavailable: fail before embedding and suppress repeated checks during cooldown', async (t) => {
  const cfg = config();
  let qdrantCalls = 0;
  let embeddingCalls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    qdrantCalls += 1;
    throw new TypeError('fetch failed');
  });
  const service = new QdrantMemoryService({
    rootDir: '/tmp/miobot-qdrant-test',
    getConfig: () => cfg,
    url: 'https://qdrant.example.test',
    apiKey: 'test-key',
    retryCooldownMs: 5_000,
    embedding: {
      model: 'test-embedding', dimensions: 3,
      async embed(texts) { embeddingCalls += 1; return texts.map(() => [1, 0, 0]); },
    },
  });

  const first = await service.ingestBatch([item]);
  const second = await service.ingestBatch([item]);
  assert.equal(first[0].ok, false);
  assert.equal(second[0].ok, false);
  assert.equal(qdrantCalls, 1, 'cooldown reuses the first connectivity failure');
  assert.equal(embeddingCalls, 0, 'unwritable rows are not embedded');
});

test('Qdrant reconnect: a failed collection check is retried and ingestion resumes', async (t) => {
  const cfg = config();
  let online = false;
  let embeddingCalls = 0;
  let qdrantCalls = 0;
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    qdrantCalls += 1;
    if (!online) throw new TypeError('fetch failed');
    if (init.method === 'GET') {
      return new Response(JSON.stringify({ result: { config: { params: { vectors: { size: 3 } } } } }), { status: 200 });
    }
    return new Response('{}', { status: 200 });
  });
  const service = new QdrantMemoryService({
    rootDir: '/tmp/miobot-qdrant-test',
    getConfig: () => cfg,
    url: 'https://qdrant.example.test',
    apiKey: 'test-key',
    retryCooldownMs: 0,
    embedding: {
      model: 'test-embedding', dimensions: 3,
      async embed(texts) { embeddingCalls += 1; return texts.map(() => [1, 0, 0]); },
    },
  });

  const failed = await service.ingestBatch([item]);
  assert.equal(failed[0].ok, false);
  online = true;
  const recovered = await service.ingestBatch([item]);
  assert.equal(recovered[0].ok, true);
  assert.equal(embeddingCalls, 1, 'embedding runs after Qdrant is ready');
  assert.ok(qdrantCalls > 1, 'the previous failed ready promise is not cached forever');
});
