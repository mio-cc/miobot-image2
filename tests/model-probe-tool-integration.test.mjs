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

function probeOptions() {
  return {
    client: { chat: async () => ({ text: 'OK', raw: {}, status: 200 }) },
    getConfig: () => ({ llm: { apiKeys: [] } }),
    getRegistry: () => ({ resolve: () => ({ operations: [], source: 'unknown' }) }),
  };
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
