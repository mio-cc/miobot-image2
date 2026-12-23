import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MODEL_PROBE_CAPABILITY_DESCRIPTOR,
  registerModelProbeCapability,
} from '../dist/apps/bot/src/capability-model-probe.js';
import {
  createCapabilityToolBinding,
  inferCapabilityToolExposure,
} from '../dist/apps/bot/src/capability-tool-adapter.js';
import { filterCatalogDescriptors } from '../dist/apps/bot/src/capability-basic.js';
import { resolveToolLoadout } from '../dist/packages/tool-runtime/src/index.js';
import { createCapabilityRegistry, createModelClient } from '../dist/packages/model/src/index.js';

function probeOptions() {
  return {
    client: { chat: async () => ({ text: 'OK', raw: {}, status: 200 }) },
    getConfig: () => ({ llm: { apiKeys: [] } }),
    getRegistry: () => ({ resolve: () => ({ operations: [], source: 'unknown' }) }),
  };
}

function integratedProbeBinding(calls) {
  const modelNodes = [0, 1].map((index) => ({
    name: 'probe-node-' + index,
    baseUrl: 'https://probe-node-' + index + '.example/v1',
    apiKey: 'local-test-key-' + index,
    dialect: 'openai',
    enabled: true,
    models: ['gpt-4o'],
  }));
  const apiNodes = modelNodes.map((node) => ({
    name: node.name,
    baseUrl: node.baseUrl,
    key: node.apiKey,
    dialect: node.dialect,
    enabled: node.enabled,
    models: node.models,
  }));
  const registry = createCapabilityRegistry();
  const transport = async (request) => {
    calls.push(request);
    return {
      status: 200,
      data: { choices: [{ message: { content: 'OK' } }] },
    };
  };
  const client = createModelClient({ nodes: modelNodes, registry, retries: 0, transport });
  // The probe pins each candidate to a one-node client. Keep that production
  // behavior while injecting the same in-process fake transport.
  client.createProbeClient = ({ node }) => createModelClient({
    nodes: [node],
    registry,
    retries: 0,
    failover: false,
    transport,
  });

  const handlers = new Map();
  const handler = registerModelProbeCapability(handlers, {
    client,
    getConfig: () => ({
      llm: {
        apiKeys: apiNodes,
        chatModel: 'gpt-4o',
        chatNodeIndex: 0,
      },
      agent: { mainModel: 'gpt-4o', mainNodeIndex: 0 },
    }),
    getRegistry: () => registry,
  });
  const exposure = inferCapabilityToolExposure(MODEL_PROBE_CAPABILITY_DESCRIPTOR);
  const binding = createCapabilityToolBinding(MODEL_PROBE_CAPABILITY_DESCRIPTOR, handler, { exposure });
  return { binding, handlers };
}

async function invokeProbeBinding(binding, id, args) {
  return binding.handler(
    { id, name: 'model.probe', arguments: args },
    binding.spec,
    {
      turnId: id,
      sessionKey: 'private:probe-test',
      requestId: 'request-' + id,
      metadata: { chatType: 'private', userId: 'probe-test', userRole: 'user' },
    },
  );
}

test('model.probe is registered as a model tool but hidden from the user catalog', () => {
  const handlers = new Map();
  const handler = registerModelProbeCapability(handlers, probeOptions());

  assert.equal(MODEL_PROBE_CAPABILITY_DESCRIPTOR.id, 'model.probe');
  assert.equal(MODEL_PROBE_CAPABILITY_DESCRIPTOR.internal, true);
  assert.equal(handlers.get('model.probe'), handler);

  const exposure = inferCapabilityToolExposure(MODEL_PROBE_CAPABILITY_DESCRIPTOR);
  const binding = createCapabilityToolBinding(MODEL_PROBE_CAPABILITY_DESCRIPTOR, handler, { exposure });
  assert.equal(binding.spec.name, 'model.probe');
  assert.equal(exposure, 'core');
  assert.equal(binding.spec.exposure, 'core');
  assert.deepEqual(
    resolveToolLoadout([binding.spec], { exposures: ['core', 'domain'] }).tools.map((spec) => spec.name),
    ['model.probe'],
  );

  const userCatalog = filterCatalogDescriptors([MODEL_PROBE_CAPABILITY_DESCRIPTOR], {
    hasHandler: (id) => handlers.has(id),
    isHiddenFromModel: () => false,
    isOwnerContext: false,
  });
  assert.deepEqual(userCatalog, []);
});

test('model.probe binding returns real route groups and tests both chat nodes through a local transport', async () => {
  const requests = [];
  const { binding, handlers } = integratedProbeBinding(requests);
  assert.equal(handlers.has('model.probe'), true);

  const routesToolResult = await invokeProbeBinding(binding, 'probe-routes', {
    action: 'routes',
    operation: 'chat',
    model: 'auto/gpt-4o',
  });
  assert.equal(routesToolResult.ok, true);
  const routes = JSON.parse(routesToolResult.content);
  assert.equal(routes.action, 'routes');
  assert.equal(routes.generationPerformed, false);
  assert.equal(routes.summary.selected, 2);
  const chatGroup = routes.routeGroups.find((group) => group.id === 'auto/gpt-4o');
  assert.ok(chatGroup, 'routes should expose the derived same-model group');
  assert.deepEqual(chatGroup.targets, [
    { nodeIndex: 0, model: 'gpt-4o' },
    { nodeIndex: 1, model: 'gpt-4o' },
  ]);
  assert.deepEqual(routes.targets.map((target) => [target.nodeIndex, target.status]), [
    [0, 'not_tested'],
    [1, 'not_tested'],
  ]);
  assert.equal(requests.length, 0, 'routes must remain read-only');

  const testToolResult = await invokeProbeBinding(binding, 'probe-chat', {
    action: 'test',
    operation: 'chat',
    model: 'auto/gpt-4o',
    maxTargets: 2,
  });
  assert.equal(testToolResult.ok, true);
  const tested = JSON.parse(testToolResult.content);
  assert.equal(tested.action, 'test');
  assert.equal(tested.ok, true);
  assert.equal(tested.summary.selected, 2);
  assert.equal(tested.summary.tested, 2);
  assert.equal(tested.summary.healthy, 2);
  assert.deepEqual(tested.targets.map((target) => [target.nodeIndex, target.model, target.status, target.testedModel]), [
    [0, 'gpt-4o', 'healthy', 'gpt-4o'],
    [1, 'gpt-4o', 'healthy', 'gpt-4o'],
  ]);
  assert.deepEqual(requests.map((request) => ({ url: request.url, model: request.body.model })), [
    { url: 'https://probe-node-0.example/v1/chat/completions', model: 'gpt-4o' },
    { url: 'https://probe-node-1.example/v1/chat/completions', model: 'gpt-4o' },
  ]);
});
