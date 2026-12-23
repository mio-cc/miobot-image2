import test from 'node:test';
import assert from 'node:assert/strict';
import { createAdminService } from '../dist/packages/admin-service/src/index.js';
import { toCapabilityOverrides, toModelNodes } from '../dist/packages/model/src/config-nodes.js';
import { ALL_OPERATIONS, createCapabilityRegistry, createModelClient } from '../dist/packages/model/src/index.js';

const routes = '/api/model-routes';
const capabilities = '/api/capabilities';
const resolvePath = `${capabilities}/resolve`;
const imageOps = ['image.generate', 'image.edit'];
const chatOps = ['chat', 'vision', 'interrogate'];

function createService(overrides = {}) {
  const node = (name, extra = {}) => ({
    name, baseUrl: `https://${name}.example.test/v1`, models: ['gpt-4o', 'gpt-image-1'],
    key: `sk-route-secret-${name}`, headers: { 'X-Private': 'header-secret' },
    enabled: true, ...extra,
  });
  const apiKeys = [
    node('disabled', { enabled: false }),
    node('workflow', { kind: 'comfyui' }),
    node('primary', { provider: 'openai' }),
    node('provider', { provider: 'anthropic' }),
    node('url', { baseUrl: 'https://api.anthropic.com/v1' }),
    node('backup', { dialect: 'openai', provider: 'anthropic' }),
    node('invalid', { baseUrl: 'ftp://invalid.test' }),
  ];
  return createAdminService({ initialConfig: { llm: { apiKeys, ...overrides } } });
}

async function request(service, path, body) {
  const { token } = service.repository.getAuthSnapshot(false);
  const headers = { authorization: `Bearer ${token}` };
  const response = await service.handle({ method: body ? 'POST' : 'GET', path, headers, body });
  assert.equal(response.status, 200);
  assert.equal(response.body.success, true);
  return response.body;
}

test('路由目录和能力接口拒绝未授权请求', async () => {
  const service = createService();
  for (const path of [routes, capabilities, resolvePath]) {
    const method = path === resolvePath ? 'POST' : 'GET';
    const response = await service.handle({ method, path, body: { model: 'gpt-4o' } });
    assert.equal(response.status, 401);
  }
});

test('目录仅返回路由元数据，按渠道协议计算成员能力并排除禁用和 ComfyUI 节点', async () => {
  const body = await request(createService(), routes);
  assert.deepEqual(Object.keys(body).sort(), ['groups', 'success']);
  assert.doesNotMatch(JSON.stringify(body), /https?:\/\/|sk-route-secret|X-Private|header-secret|fingerprint/i);
  for (const group of body.groups) {
    const keys = Object.keys(group).filter(k => k !== 'operation').sort();
    assert.deepEqual(keys, ['id', 'kind', 'members', 'name', 'operations']);
    assert.ok(group.members.length);
    if (group.operation) assert.deepEqual(group.operations, [group.operation]);
    for (const member of group.members) {
      assert.deepEqual(Object.keys(member).sort(), ['model', 'nodeIndex', 'operations']);
      assert.ok([2, 3, 4, 5].includes(member.nodeIndex));
      if (group.operation) assert.deepEqual(member.operations, [group.operation]);
    }
  }
  const image = body.groups.find(g => g.id === 'auto/gpt-image-1');
  assert.equal(image.kind, 'same-model');
  assert.deepEqual(image.operations, imageOps);
  assert.deepEqual(image.members.map(m => [m.nodeIndex, m.operations]), [
    [2, imageOps], [3, []], [4, []], [5, imageOps],
  ]);
  const generate = body.groups.find(g => g.id === 'group/image');
  assert.equal(generate.operation, 'image.generate');
  assert.deepEqual(generate.members.map(m => m.nodeIndex), [2, 5]);
});

test('体检按用途选可用成员，区分缺失组和错误用途，具体模型仍检查指定节点', async () => {
  const service = createService({
    chatNodeIndex: 0, chatModel: 'auto/gpt-4o',
    imageNodeIndex: 0, imageModel: 'group/image',
    editNodeIndex: 3, editModel: 'auto/gpt-image-1',
    interrogateNodeIndex: 2, interrogateModel: 'group/image',
    videoNodeIndex: 2, videoModel: 'group/missing',
    enhanceEnabled: true, enhanceNodeIndex: 0, enhanceModel: 'gpt-4o',
  });
  const { bindings } = await request(service, capabilities);
  const byKey = Object.fromEntries(bindings.map(binding => [binding.key, binding]));
  for (const key of ['chat', 'image', 'edit']) {
    assert.equal(byKey[key].ok, true, key);
    assert.equal(byKey[key].nodeIndex, 2);
  }
  assert.equal(byKey.image.model, 'group/image');
  assert.deepEqual(byKey.image.operations, ['image.generate']);
  assert.equal(byKey.interrogate.ok, false);
  assert.match(byKey.interrogate.reason, /反推/);
  assert.equal(byKey.video.ok, false);
  assert.match(byKey.video.reason, /不存在/);
  assert.equal(byKey.enhance.ok, false);
  assert.match(byKey.enhance.reason, /停用/);
});

test('实时能力解析与目录一致，缺失的选择器不会按名字猜测能力', async () => {
  const service = createService();
  const { groups } = await request(service, routes);
  for (const group of groups) {
    const { resolved } = await request(service, resolvePath, { model: group.id, nodeIndex: 0 });
    assert.deepEqual(resolved.operations, group.operations, group.id);
  }
  for (const model of ['auto/gpt-4o-missing', 'group/gpt-image-1']) {
    const { resolved } = await request(service, resolvePath, { model, nodeIndex: 2 });
    assert.deepEqual(resolved.operations, []);
  }
  const { resolved } = await request(service, resolvePath, { model: 'gpt-4o', nodeIndex: 2 });
  assert.deepEqual(resolved.operations, chatOps);
});

test('成员按用途筛选的结果与 ModelClient 一致，含模型级推理地址、覆盖和未知模型', async () => {
  const service = createService({
    apiKeys: [
      {
        baseUrl: 'https://api.anthropic.com', models: ['tenant-model', 'unknown'],
        modelsInvocationUrls: { 'tenant-model': 'https://fal.run/tenant-model' },
      },
      { baseUrl: 'https://relay.example/v1', models: ['tenant-model', 'unknown'] },
    ],
    capabilityOverrides: [{ model: '/^tenant-/i', operations: ['chat', 'interrogate', 'video.generate'] }],
    videoModel: 'group/video', videoNodeIndex: 0,
  });
  const config = service.repository.getConfig();
  const client = createModelClient({
    nodes: toModelNodes(config),
    registry: createCapabilityRegistry({ overrides: toCapabilityOverrides(config.llm.capabilityOverrides) }),
  });
  const { groups } = await request(service, routes);
  assert.deepEqual(groups.map(g => g.id), client.routeGroups().map(g => g.id));
  for (const group of groups) {
    for (const operation of ALL_OPERATIONS) {
      const expected = client.routeTargets(group.id, operation);
      const members = group.members.filter(member => member.operations.includes(operation));
      assert.equal(group.operations.includes(operation), expected.length > 0);
      assert.deepEqual(members.map(({ nodeIndex, model }) => ({ nodeIndex, model })), expected);
    }
  }
  const { bindings } = await request(service, capabilities);
  const video = bindings.find(binding => binding.key === 'video');
  assert.equal(video.ok, true);
  assert.equal(video.nodeIndex, 0);
  assert.equal(video.source, 'override');
});

test('真实模型与组 ID 冲突时保持具体模型校验，带后缀的组仍能回退', async () => {
  const service = createService({
    apiKeys: [
      { baseUrl: 'https://disabled.example/v1', enabled: false },
      { baseUrl: 'https://relay.example/v1', models: ['group/image', 'gpt-image-1'] },
    ],
    capabilityOverrides: [{ model: 'group/image', operations: ['chat'] }],
    chatModel: 'group/image', chatNodeIndex: 0,
    imageModel: 'group/image#2', imageNodeIndex: 0,
  });
  const { bindings } = await request(service, capabilities);
  const chat = bindings.find(binding => binding.key === 'chat');
  assert.equal(chat.source, 'override');
  assert.equal(chat.ok, false);
  assert.match(chat.reason, /停用/);
  assert.equal(bindings.find(binding => binding.key === 'image').ok, true);
});
