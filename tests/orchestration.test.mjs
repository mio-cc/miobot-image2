import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildReplyPlan,
  buildDeterministicPlanSummary,
  renderStepReferences,
  buildCapabilityManifest,
  parseIntentPlan,
  applyCapabilityOverrides,
  builtinCapabilityDescriptors,
  applyRuntimeCapabilityGates,
  CapabilityRegistry,
  defaultOrchestrationConfig,
  normalizeOrchestrationConfig,
  validateCapabilityArgs,
  normalizeCapabilityArgs,
  validationQuestion,
  buildCommandIntentPlan,
  listCommandMappings,
  ApprovalBroker,
  SunoClient,
  CapabilityDispatcher,
  executeIntentPlan,
  parseApprovalReply,
  matchExactCommand,
  validateIntentPlan,
  createApproval,
  createDefaultPermissionPolicy,
  createPermissionPolicyFromDefaults,
  decideApproval,
  expireApproval,
  resolvePermission,
  normalizeReplyFingerprint,
  replyContentHash,
} from '../dist/packages/orchestration/src/index.js';
import { ApprovalRuntime } from '../dist/apps/bot/src/approval-runtime.js';
import { executionFromBotResult } from '../dist/apps/bot/src/capability-runtime-adapters.js';
import { ModelCapabilityHandler } from '../dist/apps/bot/src/capability-model.js';
import { createReplyStrategyEngine } from '../dist/packages/reply/src/index.js';
import { SunoCapabilityHandler } from '../dist/apps/bot/src/capability-suno.js';
import { HelpCapabilityHandler, TtsCapabilityHandler } from '../dist/apps/bot/src/capability-basic.js';
import { OrchestrationEnforcer } from '../dist/apps/bot/src/orchestration-enforce.js';
import { buildHelpText } from '../dist/apps/bot/src/help-text.js';
import { PendingJobStore } from '../dist/apps/bot/src/pending-job-store.js';
import { JobRecoveryService } from '../dist/apps/bot/src/job-recovery.js';
import { SunoPromptComposer, buildSunoComposerPrompt } from '../dist/apps/bot/src/suno-composer.js';
import { createDefaultConfig } from '../dist/packages/config/src/index.js';
import { ToolExecutor, ToolRegistry, InMemoryToolIdempotencyStore, makeToolError } from '../dist/packages/tool-runtime/src/index.js';
import { allReplyPlanOutputs, selectPrimaryTextForTts, replacePrimaryTextWithAudio, removePrimaryText, sendResult } from '../dist/apps/bot/src/main.js';

function request(overrides = {}) {
  return {
    capability: 'image.generate',
    provider: 'comfyui',
    riskLevel: 'high',
    user: { qq: '100', role: 'user' },
    chat: { type: 'group', groupId: '200' },
    ...overrides,
  };
}

test('orchestration: three-state permission defaults and hard deny', () => {
  const policy = createDefaultPermissionPolicy();
  assert.equal(resolvePermission(request(), policy).decision, 'deny');
  assert.equal(resolvePermission(request({ user: { qq: '1', role: 'owner' } }), policy).decision, 'allow');
  assert.equal(resolvePermission(request({ user: { qq: '2', role: 'admin' } }), policy).decision, 'ask_admin');

  const hard = {
    ...policy,
    rules: [...policy.rules, { id: 'hard-secret', scope: 'capability', capability: 'secrets.read', mode: 'deny', hard: true }],
  };
  const denied = resolvePermission(request({ capability: 'secrets.read', user: { qq: '1', role: 'owner' } }), hard);
  assert.equal(denied.decision, 'deny');
  assert.equal(denied.hardDenied, true);
});

test('orchestration: approval quorum, reject wins and payload binding', () => {
  const approval = createApproval({
    requestId: 'r1', jobId: 'j1', stepId: 's1',
    payload: { file: 'a' }, capability: 'file.delete', riskLevel: 'high',
    requesterQq: '100', groupId: '200', adminQqIds: ['900', '901'], quorum: 'all',
    now: new Date('2026-01-01T00:00:00Z'), ttlMs: 60000,
  });
  const first = decideApproval(approval, { adminQq: '900', decision: 'approve', at: '2026-01-01T00:00:01Z' }, undefined, new Date('2026-01-01T00:00:01Z'));
  assert.equal(first.status, 'pending');
  const second = decideApproval(first, { adminQq: '901', decision: 'approve', at: '2026-01-01T00:00:02Z' }, undefined, new Date('2026-01-01T00:00:02Z'));
  assert.equal(second.status, 'approved');

  const rejected = decideApproval(approval, { adminQq: '900', decision: 'reject', at: '2026-01-01T00:00:03Z' }, undefined, new Date('2026-01-01T00:00:03Z'));
  assert.equal(rejected.status, 'rejected');
  assert.throws(() => decideApproval(approval, { adminQq: '900', decision: 'approve', at: '2026-01-01T00:00:04Z' }, 'wrong', new Date('2026-01-01T00:00:04Z')), /payload_changed/);
  assert.equal(expireApproval(approval, new Date('2026-01-01T00:02:00Z')).status, 'expired');
});

test('orchestration: capability registry rejects duplicates', () => {
  const registry = new CapabilityRegistry();
  registry.register({ id: 'image.generate', version: '1', name: '生成', provider: 'comfyui', enabled: true });
  assert.equal(registry.get('image.generate')?.enabled, true);
  assert.throws(() => registry.register({ id: 'image.generate', version: '2', name: '重复', provider: 'comfyui', enabled: true }), /duplicate/);
});

test('orchestration: reply plan nests mergeable outputs and truncates low priority', () => {
  const outputs = [
    { id: 'img1', kind: 'image', url: 'u1', priority: 10 },
    { id: 'img2', kind: 'image', url: 'u2', priority: 9 },
    { id: 'audio1', kind: 'audio', url: 'a1', priority: 8 },
    { id: 'file1', kind: 'file', url: 'f1', priority: 7 },
    { id: 'low1', kind: 'image', url: 'low', priority: 1 },
  ];
  const plan = buildReplyPlan(outputs, { maxMessages: 3, maxResultItems: 4 });
  assert.equal(plan.messageCount, 3);
  assert.equal(plan.groups[0].mode, 'nested_forward');
  assert.equal(plan.groups[0].outputs.length, 2);
  assert.equal(plan.groups[1].mode, 'direct');
  assert.equal(plan.groups[2].mode, 'direct');
  assert.ok(plan.truncated.length >= 1);
  assert.ok(plan.warnings.length >= 1);
});

test('orchestration: intent plan validates dependencies and rejects cycles', () => {
  const plan = {
    planId: 'p1', requestId: 'r1', goal: 'test', steps: [
      { id: 'a', capability: 'web.search', args: {} },
      { id: 'b', capability: 'image.generate', args: {}, dependsOn: ['a'] },
    ],
  };
  const valid = validateIntentPlan(plan, { maxSteps: 5 });
  assert.equal(valid.ok, true);
  assert.deepEqual(valid.order, ['a', 'b']);
  const cyclic = { ...plan, steps: [
    { id: 'a', capability: 'x', args: {}, dependsOn: ['b'] },
    { id: 'b', capability: 'y', args: {}, dependsOn: ['a'] },
  ] };
  const bad = validateIntentPlan(cyclic, { maxSteps: 5 });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((item) => item.includes('cycle')));
});

test('orchestration: exact commands never scan inside ordinary sentences', () => {
  const commands = [{ id: 'recall', aliases: ['ch', '撤回'], capability: 'owner.recall' }];
  assert.deepEqual(matchExactCommand('ch 3', commands), {
    id: 'recall', capability: 'owner.recall', alias: 'ch', args: '3',
  });
  assert.equal(matchExactCommand('帮我 ch 一下', commands), null);
  assert.equal(matchExactCommand('ch帮我', commands), null);
});

test('orchestration: default config has safe operational budgets', () => {
  const cfg = defaultOrchestrationConfig();
  assert.equal(cfg.enabled, false);
  assert.equal(cfg.mode, 'shadow');
  assert.equal(cfg.execution.maxSteps, 20);
  assert.equal(cfg.execution.maxDepth, 10);
  assert.equal(cfg.reply.maxMessages, 3);
  // T0.7：超预算内容默认进多个合并转发组而不是丢弃。
  assert.equal(cfg.reply.overflowPolicy, 'forward');
  assert.equal(cfg.reply.textFallback, 'always');
  assert.equal(cfg.suno.provider, 'suno-official');
});

test('orchestration: builtin capability catalogue includes required high-risk entries', () => {
  const items = builtinCapabilityDescriptors();
  const ids = new Set(items.map((item) => item.id));
  for (const id of ['image.generate', 'video.generate', 'audio.music.generate', 'file.delete', 'config.update', 'permission.update', 'chat.reply']) {
    assert.ok(ids.has(id), id);
  }
  assert.equal(items.find((item) => item.id === 'audio.music.generate')?.provider, 'suno-official');
  assert.equal(items.find((item) => item.id === 'file.delete')?.approvalRequired, true);
});

test('orchestration: dispatcher and executor enforce permission and dependency order', async () => {
  const registry = new CapabilityRegistry();
  registry.register({ id: 'web.search', version: '1', name: '搜索', provider: 'search', enabled: true, riskLevel: 'low' });
  registry.register({ id: 'image.generate', version: '1', name: '生图', provider: 'comfyui', enabled: true, riskLevel: 'medium' });
  const dispatcher = new CapabilityDispatcher(registry, createDefaultPermissionPolicy());
  const calls = [];
  dispatcher.registerHandler('web.search', { async execute({ step }) { calls.push(step.id); return { jobId: 'j', stepId: step.id, status: 'success', outputs: [{ kind: 'text', text: 'result' }] }; } });
  dispatcher.registerHandler('image.generate', { async execute({ step, dependencyResults }) { calls.push(step.id); return { jobId: 'j', stepId: step.id, status: 'success', outputs: [{ kind: 'image', url: 'img' }], diagnostics: { dep: Boolean(dependencyResults.s1) } }; } });
  const request = { requestId: 'r', chat: { type: 'group', groupId: 'g' }, user: { qq: 'u', role: 'user' }, text: 'x' };
  const plan = {
    planId: 'p', requestId: 'r', goal: 'x', steps: [
      { id: 's1', capability: 'web.search', args: {} },
      { id: 's2', capability: 'image.generate', args: {}, dependsOn: ['s1'] },
    ],
  };
  const out = await executeIntentPlan(request, plan, { dispatcher, maxSteps: 10 });
  assert.equal(out.status, 'success');
  assert.deepEqual(calls, ['s1', 's2']);
  assert.equal(out.outputs.length, 2);
});

test('orchestration: approval message parser accepts admin replies and rejects plain chat', () => {
  assert.deepEqual(parseApprovalReply('同意 A7K2Q9'), { decision: 'approve', code: 'A7K2Q9' });
  assert.deepEqual(parseApprovalReply('拒绝 a7k2q9'), { decision: 'reject', code: 'A7K2Q9' });
  assert.deepEqual(parseApprovalReply('取消 A7K2Q9'), { decision: 'cancel', code: 'A7K2Q9' });
  assert.equal(parseApprovalReply('同意'), null);
  assert.equal(parseApprovalReply('帮我同意 A7K2Q9'), null);
});

test('orchestration: config normalization clamps unsafe values', () => {
  const cfg = normalizeOrchestrationConfig({
    mode: 'enforce',
    execution: { maxSteps: 99999, maxDurationMs: -1 },
    reply: { maxMessages: 999, overflowPolicy: 'truncate' },
    approval: { allowGroupReply: true, adminQqIds: ['900'] },
    suno: { provider: 'suno-official', maxDurationSeconds: 9999 },
  });
  assert.equal(cfg.mode, 'enforce');
  assert.equal(cfg.execution.maxSteps, 1000);
  assert.equal(cfg.execution.maxDurationMs, 1000);
  // reply.maxMessages 是面板字段：上限以 UI 为准（UI max=20），手改 config 的值透传不再后端钳制
  assert.equal(cfg.reply.maxMessages, 999);
  assert.equal(cfg.approval.allowGroupReply, true);
  assert.deepEqual(cfg.approval.adminQqIds, ['900']);
  assert.equal(cfg.suno.maxDurationSeconds, 900);
});

test('orchestration: approval broker resolves by code and keeps terminal state', () => {
  const broker = new ApprovalBroker();
  const approval = broker.create({
    requestId: 'r', jobId: 'j', payload: { x: 1 }, capability: 'config.update',
    riskLevel: 'critical', requesterQq: 'u', adminQqIds: ['900'], quorum: 'any',
    now: new Date('2026-01-01T00:00:00Z'), ttlMs: 60000,
  });
  const byCode = broker.getByCode(approval.code);
  assert.equal(byCode?.approvalId, approval.approvalId);
  const approved = broker.decideByCode(approval.code, { adminQq: '900', decision: 'approve', at: '2026-01-01T00:00:01Z' }, undefined, new Date('2026-01-01T00:00:01Z'));
  assert.equal(approved.status, 'approved');
  assert.equal(broker.decideByCode(approval.code, { adminQq: '900', decision: 'reject', at: '2026-01-01T00:00:02Z' }, undefined, new Date('2026-01-01T00:00:02Z')).status, 'approved');
});

test('orchestration: approval runtime sends prompt and resumes on admin reply', async () => {
  const delivered = [];
  const runtime = new ApprovalRuntime({
    adminQqIds: () => ['900'],
    allowGroupReply: () => true,
    allowedGroupIds: () => ['200'],
    sendPrivate: async (qq, text) => { delivered.push({ qq, text }); return { success: true }; },
    sendGroup: async () => ({ success: true }),
  });
  const pending = runtime.request({
    requestId: 'r1', jobId: 'j1', capability: 'config.update', riskLevel: 'critical',
    requesterQq: '100', groupId: '200', payload: { a: 1 }, ttlMs: 60000,
  });
  assert.equal(delivered.length, 1);
  const current = runtime.getBroker().list('pending')[0];
  const handled = await runtime.handleReply({ text: `同意 ${current.code}`, userId: '900', groupId: '200', chatType: 'group' });
  assert.equal(handled.handled, true);
  const outcome = await pending;
  assert.equal(outcome.status, 'approved');
});

test('orchestration: Suno client creates and polls an official-style task', async () => {
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url: String(url), method: init?.method });
    if (String(url).endsWith('/generate') && init?.method === 'POST') {
      return new Response(JSON.stringify({ id: 'task-1' }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ status: 'completed', data: { audio_url: 'https://cdn.example/song.mp3', title: 'song' } }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const client = new SunoClient({ baseUrl: 'https://suno.example/v1', apiKey: 'secret', requestMode: 'legacy', createPath: '/generate', statusPath: '/generate/{id}', fetchImpl: fakeFetch, pollIntervalMs: 1 });
  const created = await client.create({ prompt: 'upbeat pop' });
  assert.equal(created.id, 'task-1');
  const done = await client.wait(created.id);
  assert.equal(done.status, 'success');
  assert.equal(done.outputs[0].url, 'https://cdn.example/song.mp3');
  assert.ok(calls.some((call) => call.url.includes('/generate/task-1')));
});

test('orchestration: Suno client 透传 HTTP 200 业务错误信封（code/msg 原文保留）', async () => {
  const envelope = { code: 429, msg: 'The current credits are insufficient. Please top up.', data: null };
  const fakeFetch = async () => new Response(JSON.stringify(envelope), { status: 200, headers: { 'content-type': 'application/json' } });
  const client = new SunoClient({ baseUrl: 'https://suno.example', apiKey: 'secret', requestMode: 'legacy', fetchImpl: fakeFetch });
  await assert.rejects(() => client.create({ prompt: 'x' }), (error) => {
    assert.match(error.message, /^suno_upstream_error:429 /, '错误码透传');
    assert.ok(error.message.includes('The current credits are insufficient. Please top up.'), '原始 msg 原样保留');
    return true;
  });
  await assert.rejects(() => client.replaceSection({ taskId: 't', audioId: 'a', callBackUrl: 'https://bot.example/cb' }), /suno_upstream_error:429/);
});

test('orchestration: Suno client 无业务错误码的信封仍报 task_id_missing（成功路径与旧兜底零改动）', async () => {
  const fakeFetch = async () => new Response(JSON.stringify({ data: null }), { status: 200, headers: { 'content-type': 'application/json' } });
  const client = new SunoClient({ baseUrl: 'https://suno.example', requestMode: 'legacy', fetchImpl: fakeFetch });
  await assert.rejects(() => client.create({ prompt: 'x' }), /suno_task_id_missing/);
});

test('orchestration: Suno 业务错误（upstream_error）不做 withRetry 重试——429 余额不足不反复烧请求', async () => {
  let createCalls = 0;
  const handler = new SunoCapabilityHandler({
    getConfig: () => ({ orchestration: { suno: { enabled: true, maxRetries: 3 } } }),
    createClient: () => ({
      async create() { createCalls += 1; throw new Error('suno_upstream_error:429 The current credits are insufficient.'); },
    }),
  });
  const result = await handler.execute({
    request: { requestId: 'r', chat: { type: 'private' }, user: { qq: '1', role: 'user' }, text: 'song' },
    plan: { planId: 'p', requestId: 'r', goal: 'music', steps: [] },
    step: { id: 's', capability: 'audio.music.generate', args: { request: 'song' } },
  });
  assert.equal(result.status, 'failed');
  assert.match(result.error, /suno_upstream_error:429/);
  assert.equal(createCalls, 1, '业务错误信封不得重试');
});

test('orchestration: Suno capability handler returns only the first audio and no cover', async () => {
  const handler = new SunoCapabilityHandler({
    getConfig: () => ({ orchestration: { suno: { enabled: true } } }),
    createClient: () => ({
      async create() { return { id: 'task-1', raw: {} }; },
        async wait() { return { id: 'task-1', status: 'success', raw: {}, outputs: [{ url: 'https://cdn/song.mp3', coverUrl: 'https://cdn/cover.jpg', title: 'song-1' }, { url: 'https://cdn/song-2.mp3', coverUrl: 'https://cdn/cover-2.jpg', title: 'song-2' }] }; },
    }),
  });
  const result = await handler.execute({
    request: { requestId: 'r', chat: { type: 'private' }, user: { qq: '1', role: 'user' }, text: 'song' },
    plan: { planId: 'p', requestId: 'r', goal: 'music', steps: [] },
    step: { id: 's1', capability: 'audio.music.generate', args: { prompt: 'upbeat' } },
    dependencyResults: {},
  });
  assert.equal(result.status, 'success');
  assert.equal(result.outputs[0].kind, 'audio');
    assert.equal(result.outputs.length, 1);
    assert.equal(result.outputs[0].url, 'https://cdn/song.mp3');
    assert.equal(result.outputs.some((item) => item.kind === 'image'), false);
    assert.equal(result.diagnostics.generatedVariants, 2);
    assert.equal(result.diagnostics.deliveredAudio, 1);
    // 未注入 history store 时不落分支；交付契约保持只发第一首
    assert.equal(result.diagnostics.branchSaved, 0);
});

test('orchestration: enforce path plans and executes image capability through legacy adapter', async () => {
  const cfg = createDefaultConfig();
  cfg.orchestration.enabled = true;
  cfg.orchestration.mode = 'enforce';
  cfg.orchestration.planner.nodeIndex = 1;
  cfg.orchestration.planner.model = 'planner-test';
  const fakeApp = {
    handle: async () => ({ kind: 'chat', handled: true, text: 'chat', decision: { kind: 'chat', source: 'fallback', confidence: 1, reason: '', params: { prompt: '', tokens: [] }, usedPlanner: false } }),
    engine: {
      handleExplicit: async () => ({ kind: 'image.generate', handled: true, images: ['data:image/png;base64,AA'], decision: { kind: 'image.generate', source: 'signal', confidence: 1, reason: '', params: { prompt: 'cat', tokens: [] }, usedPlanner: false } }),
    },
    sessions: { clear() {} },
    registry: () => ({}),
    client: {},
  };
  const fakeClient = {
    async chat() {
      return { text: JSON.stringify({ planId: 'p1', requestId: 'r1', goal: 'generate', steps: [{ id: 's1', capability: 'image.generate', args: { prompt: 'cat' } }], confidence: 0.9 }) };
    },
  };
  const enforcer = new OrchestrationEnforcer({ getConfig: () => cfg, app: fakeApp, client: fakeClient });
  const result = await enforcer.handle({ text: '画一只猫', chatType: 'private', userId: '1', plan: { planId: 'p1', requestId: 'r1', goal: 'generate', steps: [{ id: 's1', capability: 'image.generate', args: { prompt: 'cat' } }], budget: { maxSteps: 1 }, needsClarification: false, confidence: 0.9, source: 'command' } });
  assert.equal(result.handled, true);
  assert.equal(result.result.images[0], 'data:image/png;base64,AA');
  assert.ok(result.result.replyPlan);
  assert.equal(result.result.replyPlan.messageCount, 1);
});

test('orchestration: capability overrides change enabled and approval flags', () => {
  const items = applyCapabilityOverrides(builtinCapabilityDescriptors(), {
    'image.generate': { enabled: false },
    'audio.music.generate': { enabled: true, approvalRequired: true },
  });
  assert.equal(items.find((item) => item.id === 'image.generate')?.enabled, false);
  assert.equal(items.find((item) => item.id === 'audio.music.generate')?.approvalRequired, true);
});

test('orchestration: approval broker snapshot restores pending approval', () => {
  const broker = new ApprovalBroker();
  const created = broker.create({
    requestId: 'r1', jobId: 'j1', capability: 'config.update', riskLevel: 'critical',
    requesterQq: '1', adminQqIds: ['9'], quorum: 'any', payload: { x: 1 }, ttlMs: 60000,
  });
  const restored = new ApprovalBroker();
  restored.restore(broker.snapshot());
  assert.equal(restored.getByCode(created.code)?.approvalId, created.approvalId);
});

test('orchestration: enforcer returns partial result instead of dangerous legacy fallback', async () => {
  const cfg = createDefaultConfig();
  cfg.orchestration.enabled = true;
  cfg.orchestration.mode = 'enforce';
  cfg.orchestration.planner.nodeIndex = 1;
  cfg.orchestration.planner.model = 'planner-test';
  const fakeApp = {
    handle: async () => ({ kind: 'chat', handled: true, text: 'chat' }),
    engine: { handleExplicit: async () => ({ kind: 'image.generate', handled: true, images: ['img-1'], decision: { kind: 'image.generate', source: 'signal', confidence: 1, reason: '', params: { prompt: 'cat', tokens: [] }, usedPlanner: false } }) },
    sessions: { clear() {} },
    registry: () => ({}),
    client: {},
  };
  const fakeClient = {
    async chat() {
      return { text: JSON.stringify({ planId: 'p2', requestId: 'r2', goal: 'two steps', steps: [
        { id: 's1', capability: 'image.generate', args: { prompt: 'cat' } },
        { id: 's2', capability: 'file.read', args: {}, dependsOn: ['s1'] },
      ], confidence: 0.9 }) };
    },
  };
  const enforcer = new OrchestrationEnforcer({ getConfig: () => cfg, app: fakeApp, client: fakeClient });
  const result = await enforcer.handle({ text: '先画图再读文件', chatType: 'private', userId: '1', files: [{ file: 'a.txt', name: 'a.txt' }], plan: { planId: 'p2', requestId: 'r2', goal: 'two steps', steps: [
        { id: 's1', capability: 'image.generate', args: { prompt: 'cat' } },
        { id: 's2', capability: 'file.read', args: {}, dependsOn: ['s1'] },
      ], budget: { maxSteps: 2 }, needsClarification: false, confidence: 0.9, source: 'command' } });
  assert.equal(result.handled, true);
  assert.equal(result.result.images[0], 'img-1');
  assert.equal(result.problem.kind, 'capability_failed');
});

test('orchestration: capability argument schema validation produces clarification issues', () => {
  const schema = {
    type: 'object', required: ['prompt'],
    properties: { prompt: { type: 'string', minLength: 1 }, count: { type: 'number', minimum: 1, maximum: 4 } },
  };
  assert.equal(validateCapabilityArgs(schema, { prompt: 'cat', count: 2 }).ok, true);
  const missing = validateCapabilityArgs(schema, { count: 2 });
  assert.equal(missing.ok, false);
  assert.ok(missing.issues.some((item) => item.code === 'required'));
  const bad = validateCapabilityArgs(schema, { prompt: 'cat', count: 9 });
  assert.ok(bad.issues.some((item) => item.code === 'maximum'));
  assert.ok(validationQuestion(bad.issues).includes('count'));
});

test('orchestration: anyOf 条件必填——空参数被拒，任一模式满足即通过', () => {
  const schema = {
    type: 'object', additionalProperties: false,
    properties: {
      description: { type: 'string' }, lyrics: { type: 'string' },
      instrumental: { type: 'boolean' }, midi_upload_id: { type: 'string' },
    },
    anyOf: [
      { required: ['description'] },
      { required: ['lyrics'] },
      { required: ['instrumental'], properties: { instrumental: { const: true } } },
      { required: ['midi_upload_id'] },
    ],
  };
  const empty = validateCapabilityArgs(schema, {});
  assert.equal(empty.ok, false, '空 params 必须本地拒绝');
  assert.ok(empty.issues.some((item) => item.code === 'anyOf'));
  assert.ok(empty.issues.find((item) => item.code === 'anyOf').message.includes('description 或 lyrics 或 instrumental=true 或 midi_upload_id'));
  assert.equal(validateCapabilityArgs(schema, { description: 'city pop' }).ok, true);
  assert.equal(validateCapabilityArgs(schema, { lyrics: '[Verse]\nla' }).ok, true);
  assert.equal(validateCapabilityArgs(schema, { instrumental: true }).ok, true);
  assert.equal(validateCapabilityArgs(schema, { instrumental: false }).ok, false, 'instrumental=false 不算满足');
  assert.equal(validateCapabilityArgs(schema, { midi_upload_id: 'm1' }).ok, true);
});

test('orchestration: exact command builds IntentPlan without model planning', () => {
  const plan = buildCommandIntentPlan({ requestId: 'r', command: 'genImage', args: '一只猫' });
  assert.equal(plan.source, 'command');
  assert.equal(plan.steps[0].capability, 'image.generate');
  assert.equal(plan.steps[0].args.prompt, '一只猫');
  assert.equal(buildCommandIntentPlan({ requestId: 'r', command: 'unknown' }), null);
});

test('orchestration: hard deny overrides owner allow for configured capability', () => {
  const policy = createPermissionPolicyFromDefaults({
    low: 'allow', medium: 'allow', high: 'ask_admin', critical: 'deny',
    hardDenyEnabled: true, hardDenyCapabilities: ['config.update'],
  });
  const decision = resolvePermission({
    capability: 'config.update', provider: 'admin', riskLevel: 'critical',
    user: { qq: '1', role: 'owner' }, chat: { type: 'private' },
  }, policy);
  assert.equal(decision.decision, 'deny');
  assert.equal(decision.hardDenied, true);
});

test('orchestration: command plan covers every runtime-mappable exact command', () => {
  const mappings = new Map(listCommandMappings().map((item) => [item.command, item.capability]));
  const expected = {
    genImage: 'image.generate',
    img2Img: 'image.edit',
    editImage: 'image.edit',
    interrogate: 'image.interrogate',
    fileList: 'file.list',
    fileRead: 'file.read',
    fileGenerate: 'file.generate',
    webSearch: 'web.search',
    codeRender: 'code.render',
    webScreenshot: 'browser.render',
    templateLibrary: 'template.list',
    help: 'help',
    clear: 'session.clear',
    ownerRecall: 'owner.recall',
  };
  for (const [command, capability] of Object.entries(expected)) {
    assert.equal(mappings.get(command), capability, command);
    assert.equal(buildCommandIntentPlan({ requestId: 'r', command, args: 'x' })?.source, 'command');
  }
  const recall = buildCommandIntentPlan({ requestId: 'r', command: 'ownerRecall', args: '7' });
  assert.deepEqual(recall.steps[0].args, { count: 7 });
  assert.equal(buildCommandIntentPlan({ requestId: 'r', command: 'originalImage' }), null);
});

test('orchestration: clear exact command executes through dispatcher without planner', async () => {
  const cfg = createDefaultConfig();
  cfg.orchestration.enabled = true;
  cfg.orchestration.mode = 'enforce';
  let plannerCalls = 0;
  let cleared = '';
  const fakeApp = {
    handle: async () => ({ kind: 'chat', handled: true, text: 'unexpected' }),
    engine: { handleExplicit: async () => ({ kind: 'chat', handled: true, text: 'unexpected' }) },
    sessions: { clear: (key) => { cleared = key; return true; } },
    registry: () => ({}),
    client: {},
  };
  const fakeClient = { async chat() { plannerCalls += 1; return { text: '{}' }; } };
  const plan = buildCommandIntentPlan({ requestId: 'r-clear', command: 'clear' });
  const enforcer = new OrchestrationEnforcer({ getConfig: () => cfg, app: fakeApp, client: fakeClient });
  const result = await enforcer.handle({ text: '', chatType: 'private', userId: '100', plan });
  assert.equal(result.handled, true);
  assert.match(result.result.text, /新对话/);
  assert.equal(cleared, 'private:100');
  assert.equal(plannerCalls, 0);
});
test('orchestration: executor limits DAG layer parallelism', async () => {
  const registry = new CapabilityRegistry();
  for (const id of ['job.a', 'job.b', 'job.c', 'job.d']) {
    registry.register({ id, version: '1', name: id, provider: 'test', enabled: true, riskLevel: 'low' });
  }
  const dispatcher = new CapabilityDispatcher(registry, createDefaultPermissionPolicy());
  let active = 0;
  let maxActive = 0;
  const calls = [];
  for (const id of ['job.a', 'job.b', 'job.c', 'job.d']) {
    dispatcher.registerHandler(id, {
      async execute({ step }) {
        calls.push(step.id);
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 20));
        active -= 1;
        return { jobId: 'j', stepId: step.id, status: 'success', outputs: [{ kind: 'text', text: step.id }] };
      },
    });
  }
  const request = { requestId: 'r', chat: { type: 'private' }, user: { qq: 'u', role: 'user' }, text: 'x' };
  const plan = {
    planId: 'p-parallel', requestId: 'r', goal: 'parallel', steps: [
      { id: 'a', capability: 'job.a', args: {} },
      { id: 'b', capability: 'job.b', args: {} },
      { id: 'c', capability: 'job.c', args: {} },
      { id: 'd', capability: 'job.d', args: {} },
    ],
  };
  const result = await executeIntentPlan(request, plan, { dispatcher, maxParallelSteps: 2 });
  assert.equal(result.status, 'success');
  assert.equal(calls.length, 4);
  assert.equal(maxActive, 2);
  assert.equal(result.usage.maxParallelObserved, 2);
});

test('orchestration: executor enforces maxCost and resumes without rerunning successful steps', async () => {
  const registry = new CapabilityRegistry();
  registry.register({ id: 'cost.a', version: '1', name: 'a', provider: 'test', enabled: true, riskLevel: 'low', estimatedCost: 1 });
  registry.register({ id: 'cost.b', version: '1', name: 'b', provider: 'test', enabled: true, riskLevel: 'low', estimatedCost: 1 });
  const dispatcher = new CapabilityDispatcher(registry, createDefaultPermissionPolicy());
  const calls = [];
  dispatcher.registerHandler('cost.a', { async execute({ step }) { calls.push('a'); return { jobId: 'j', stepId: step.id, status: 'success', outputs: [{ kind: 'text', text: 'a' }] }; } });
  dispatcher.registerHandler('cost.b', { async execute({ step }) { calls.push('b'); return { jobId: 'j', stepId: step.id, status: 'success', outputs: [{ kind: 'text', text: 'b' }] }; } });
  const request = { requestId: 'r', chat: { type: 'private' }, user: { qq: 'u', role: 'user' }, text: 'x' };
  const plan = {
    planId: 'p-cost', requestId: 'r', goal: 'budget', steps: [
      { id: 'a', capability: 'cost.a', args: {} },
      { id: 'b', capability: 'cost.b', args: {} },
    ],
  };
  const first = await executeIntentPlan(request, plan, { dispatcher, maxParallelSteps: 1, maxCost: 1 });
  assert.equal(first.status, 'partial');
  assert.deepEqual(calls, ['a']);
  assert.equal(first.results.b.error, 'max_cost_exceeded');
  assert.equal(first.usage.cost, 1);

  const resumed = await executeIntentPlan(request, plan, {
    dispatcher, maxParallelSteps: 1, maxCost: 2, initialResults: first.results,
  });
  assert.equal(resumed.status, 'success');
  assert.deepEqual(calls, ['a', 'b']);
});

test('orchestration: executor enforces model round budget before dispatch', async () => {
  const registry = new CapabilityRegistry();
  registry.register({ id: 'model.a', version: '1', name: 'a', provider: 'model', enabled: true, riskLevel: 'low' });
  registry.register({ id: 'model.b', version: '1', name: 'b', provider: 'model', enabled: true, riskLevel: 'low' });
  const dispatcher = new CapabilityDispatcher(registry, createDefaultPermissionPolicy());
  const calls = [];
  dispatcher.registerHandler('model.a', { async execute({ step }) { calls.push('a'); return { jobId: 'j', stepId: step.id, status: 'success', outputs: [], modelRounds: 1 }; } });
  dispatcher.registerHandler('model.b', { async execute({ step }) { calls.push('b'); return { jobId: 'j', stepId: step.id, status: 'success', outputs: [], modelRounds: 1 }; } });
  const request = { requestId: 'r', chat: { type: 'private' }, user: { qq: 'u', role: 'user' }, text: 'x' };
  const plan = {
    planId: 'p-rounds', requestId: 'r', goal: 'rounds', steps: [
      { id: 'a', capability: 'model.a', args: {} },
      { id: 'b', capability: 'model.b', args: {} },
    ],
  };
  const result = await executeIntentPlan(request, plan, { dispatcher, maxParallelSteps: 1, maxModelRounds: 1 });
  assert.equal(result.status, 'partial');
  assert.deepEqual(calls, ['a']);
  assert.equal(result.results.b.error, 'max_model_rounds_exceeded');
  assert.equal(result.usage.modelRounds, 1);
});

test('orchestration: executor step timeout suppresses text fallback and duplicate retry', async () => {
  const registry = new CapabilityRegistry();
  registry.register({ id: 'slow.a', version: '1', name: 'slow', provider: 'test', enabled: true, riskLevel: 'low', timeoutMs: 25, maxRetries: 3 });
  const dispatcher = new CapabilityDispatcher(registry, createDefaultPermissionPolicy());
  let calls = 0;
  dispatcher.registerHandler('slow.a', {
    async execute({ step }) {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 80));
      return { jobId: 'j', stepId: step.id, status: 'success', outputs: [{ kind: 'text', text: 'late' }] };
    },
  });
  const request = { requestId: 'r', chat: { type: 'private' }, user: { qq: 'u', role: 'user' }, text: 'x' };
  const plan = { planId: 'p-timeout', requestId: 'r', goal: 'timeout', steps: [{ id: 'a', capability: 'slow.a', args: {} }] };
  const result = await executeIntentPlan(request, plan, { dispatcher });
  assert.equal(result.status, 'failed');
  assert.equal(result.results.a.error, 'step_timeout');
  assert.equal(calls, 1);
  assert.equal(result.outputs.length, 0);
});
test('orchestration: reply plan preserves a high-priority direct main result and embeds truncation notice', () => {
  const plan = buildReplyPlan([
    { id: 'file-main', kind: 'file', url: 'main.zip', priority: 10, mergeable: false },
    { id: 'image-1', kind: 'image', url: 'img.png', priority: 9, mergeable: true },
    { id: 'audio-1', kind: 'audio', url: 'voice.mp3', priority: 8, mergeable: false },
  ], {
    maxMessages: 2,
    maxResultItems: 20,
    preferNestedForward: true,
    includeTruncationNotice: true,
  });
  assert.equal(plan.messageCount, 2);
  assert.equal(plan.groups[0].mode, 'direct');
  assert.equal(plan.groups[0].outputs[0].id, 'file-main');
  assert.ok(plan.truncated.some((item) => item.id === 'audio-1'));
  assert.equal(plan.noticeIncluded, true);
  const nested = plan.groups.find((group) => group.mode === 'nested_forward');
  assert.ok(nested.outputs.some((item) => item.id === 'reply-truncation-notice'));
});

test('orchestration: final ReplyPlan sender enforces maxMessages and keeps files direct', async () => {
  const sent = [];
  let nextId = 1;
  const ok = () => ({ success: true, messageId: nextId++ });
  const fakeReply = {
    sendPrivateText: async (userId, text) => { sent.push(['text', text]); return ok(); },
    sendPrivateImage: async (userId, image) => { sent.push(['image', image]); return ok(); },
    sendPrivateNestedMixedForward: async (userId, groups) => { sent.push(['nested', groups]); return ok(); },
    sendPrivateMixedForward: async (userId, items) => { sent.push(['flat', items]); return ok(); },
    sendPrivateFile: async (userId, file, name) => { sent.push(['file', file, name]); return ok(); },
    sendPrivateRecord: async (userId, file) => { sent.push(['record', file]); return ok(); },
  };
  const engine = createReplyStrategyEngine(fakeReply, {
    text: 'plain', image: 'plain', multiImage: 'plain', video: 'plain', multiVideo: 'plain',
    file: 'forward', multiFile: 'forward', mixed: 'forward',
  });
  const plan = {
    groups: [
      { mode: 'nested_forward', outputs: [
        { id: 't', kind: 'text', text: '结果', priority: 10 },
        { id: 'i', kind: 'image', url: 'img.png', priority: 9 },
      ], messageCount: 1 },
      { mode: 'direct', outputs: [{ id: 'f', kind: 'file', url: 'main.zip', priority: 8, mergeable: false, meta: { name: 'main.zip' } }], messageCount: 1 },
      { mode: 'direct', outputs: [{ id: 'a', kind: 'audio', url: 'voice.mp3', priority: 7, mergeable: false }], messageCount: 1 },
    ],
    messageCount: 3,
    truncated: [],
    warnings: [],
    maxMessages: 2,
  };
  const result = await engine.replyPlan({ chatType: 'private', userId: '100' }, plan, { maxMessages: 2 });
  assert.equal(result.sentCount, 2);
  assert.equal(result.budgetEnforced, true);
  assert.equal(result.truncatedCount, 1);
  assert.deepEqual(sent.map((item) => item[0]), ['nested', 'file']);
  assert.equal(sent[1][1], 'main.zip');
  assert.equal(result.success, true);
});
test('orchestration: ReplyPlan sender preserves configured text reply strategy', async () => {
  const sent = [];
  const fakeReply = {
    sendGroupText: async (groupId, text, replyTo) => { sent.push(['groupText', text, replyTo]); return { success: true, messageId: 1 }; },
    sendGroupNestedTextForward: async () => { sent.push(['nestedText']); return { success: true, messageId: 2 }; },
    sendPrivateText: async (userId, text) => { sent.push(['privateText', text]); return { success: true, messageId: 3 }; },
    sendGroupImage: async () => ({ success: true }),
    sendPrivateImage: async () => ({ success: true }),
  };
  const engine = createReplyStrategyEngine(fakeReply, { text: 'quote' });
  const plan = {
    groups: [{ mode: 'nested_forward', outputs: [{ id: 't', kind: 'text', text: '原样文本' }], messageCount: 1 }],
    messageCount: 1,
    truncated: [],
    warnings: [],
    maxMessages: 1,
  };
  const result = await engine.replyPlan({
    chatType: 'group', groupId: '9', userId: '5', senderId: '5', replyToMessageId: '77', botName: 'Mio',
  }, plan, { maxMessages: 1 });
  assert.equal(result.success, true);
  assert.deepEqual(sent[0], ['groupText', '原样文本', '77']);
});
test('orchestration: permission matrix normalizes all supported scopes and filters bad rules', () => {
  const cfg = normalizeOrchestrationConfig({
    permissions: {
      rules: [
        { id: 'u1', scope: 'user', mode: 'deny', qq: '100', priority: 50, hard: true },
        { id: 'u1', scope: 'group', mode: 'ask_admin', groupId: '200' },
        { id: 'bad', scope: 'user', mode: 'explode' },
        { id: 'role', scope: 'role', mode: 'allow', roles: ['admin', 'bad-role'], riskLevels: ['high', 'nope'] },
        { id: 'cap', scope: 'capability', mode: 'deny', capability: 'file.delete' },
        { id: 'provider', scope: 'provider', mode: 'allow', provider: 'comfyui' },
      ],
    },
  });
  assert.equal(cfg.permissions.rules.length, 5);
  assert.deepEqual(cfg.permissions.rules.map((rule) => rule.id), ['u1', 'u1_2', 'role', 'cap', 'provider']);
  assert.deepEqual(cfg.permissions.rules[2].roles, ['admin']);
  assert.deepEqual(cfg.permissions.rules[2].riskLevels, ['high']);
  assert.equal(cfg.permissions.rules[0].hard, true);
});

test('orchestration: permission matrix respects precedence and hard deny overrides owner allow', () => {
  const defaults = {
    low: 'allow', medium: 'allow', high: 'ask_admin', critical: 'deny',
    hardDenyEnabled: true,
    rules: [
      { id: 'owner-image-deny', scope: 'user', mode: 'deny', qq: '1' },
      { id: 'admin-group-ask', scope: 'group', mode: 'ask_admin', groupId: '200' },
      { id: 'provider-medium-allow', scope: 'provider', mode: 'allow', provider: 'custom-provider' },
      { id: 'hard-config', scope: 'capability', mode: 'deny', capability: 'config.update', hard: true },
    ],
  };
  const policy = createPermissionPolicyFromDefaults(defaults);

  const userRule = resolvePermission({
    capability: 'image.generate', provider: 'comfyui', riskLevel: 'low',
    user: { qq: '1', role: 'owner' }, chat: { type: 'private' },
  }, policy);
  assert.equal(userRule.decision, 'deny');
  assert.equal(userRule.matchedRule, 'matrix:owner-image-deny');

  const groupRule = resolvePermission({
    capability: 'image.generate', provider: 'comfyui', riskLevel: 'medium',
    user: { qq: '2', role: 'admin' }, chat: { type: 'group', groupId: '200' },
  }, policy);
  assert.equal(groupRule.decision, 'ask_admin');
  assert.equal(groupRule.matchedRule, 'matrix:admin-group-ask');

  const providerRule = resolvePermission({
    capability: 'web.search', provider: 'custom-provider', riskLevel: 'medium',
    user: { qq: '3', role: 'user' }, chat: { type: 'private' },
  }, policy);
  assert.equal(providerRule.decision, 'allow');
  assert.equal(providerRule.matchedRule, 'matrix:provider-medium-allow');

  const hardRule = resolvePermission({
    capability: 'config.update', provider: 'admin', riskLevel: 'critical',
    user: { qq: '1', role: 'owner' }, chat: { type: 'private' },
  }, policy);
  assert.equal(hardRule.decision, 'deny');
  assert.equal(hardRule.hardDenied, true);
  assert.equal(hardRule.matchedRule, 'matrix:hard-config');

  const disabledPolicy = createPermissionPolicyFromDefaults({ ...defaults, hardDenyEnabled: false });
  const ownerStillAllowed = resolvePermission({
    capability: 'config.update', provider: 'admin', riskLevel: 'critical',
    user: { qq: '9', role: 'owner' }, chat: { type: 'private' },
  }, disabledPolicy);
  assert.equal(ownerStillAllowed.decision, 'allow');
  assert.equal(ownerStillAllowed.hardDenied, false);
});
test('orchestration: ReplyPlan final sender counts long-text split messages against maxMessages', async () => {
  const sent = [];
  const fakeReply = {
    sendPrivateText: async (userId, text) => { sent.push(['text', text]); return { success: true, messageId: sent.length }; },
    sendPrivateImage: async (userId, image) => { sent.push(['image', image]); return { success: true, messageId: sent.length }; },
  };
  const engine = createReplyStrategyEngine(fakeReply, {
    text: 'plain',
    textReply: { maxChars: 12, splitDelayMs: 0, showPartPrefix: false },
  });
  const plan = {
    groups: [
      { mode: 'direct', outputs: [{ id: 't', kind: 'text', text: '这是一段很长的文本内容，用于验证最终发送层的消息预算真的生效。' }], messageCount: 1 },
      { mode: 'direct', outputs: [{ id: 'i', kind: 'image', url: 'should-not-send.png' }], messageCount: 1 },
    ],
    messageCount: 2,
    truncated: [],
    warnings: [],
    maxMessages: 2,
  };
  const result = await engine.replyPlan({ chatType: 'private', userId: '100' }, plan, { maxMessages: 2 });
  assert.equal(sent.length, 2);
  assert.equal(sent[0][0], 'text');
  assert.equal(sent[1][0], 'text');
  assert.match(sent[1][1], /截断/);
  assert.equal(result.sentCount, 2);
  assert.equal(result.budgetEnforced, true);
  assert.equal(result.truncatedCount, 1);
});
test('orchestration: scoped permission rules without a target are rejected during normalization', () => {
  const cfg = normalizeOrchestrationConfig({
    permissions: {
      rules: [
        { id: 'bad-user', scope: 'user', mode: 'deny' },
        { id: 'bad-group', scope: 'group', mode: 'deny' },
        { id: 'bad-role', scope: 'role', mode: 'deny', roles: [] },
        { id: 'bad-cap', scope: 'capability', mode: 'deny' },
        { id: 'bad-provider', scope: 'provider', mode: 'deny' },
        { id: 'good-global', scope: 'global', mode: 'deny' },
      ],
    },
  });
  assert.deepEqual(cfg.permissions.rules.map((rule) => rule.id), ['good-global']);
});

test('orchestration: approvalRequired upgrades medium risk for non-owner roles', async () => {
  const registry = new CapabilityRegistry();
  registry.register({ id: 'approval.medium', version: '1', name: 'approval', provider: 'test', enabled: true, riskLevel: 'medium', approvalRequired: true });
  const dispatcher = new CapabilityDispatcher(registry, createDefaultPermissionPolicy());
  let calls = 0;
  dispatcher.registerHandler('approval.medium', { async execute({ step }) { calls += 1; return { jobId: 'j', stepId: step.id, status: 'success', outputs: [] }; } });
  const plan = { planId: 'p-approval', requestId: 'r', goal: 'approval', steps: [{ id: 's', capability: 'approval.medium', args: {} }] };
  const admin = await dispatcher.dispatch({ requestId: 'r', chat: { type: 'private' }, user: { qq: '2', role: 'admin' }, text: 'x' }, plan, plan.steps[0]);
  assert.equal(admin.result.status, 'waiting_approval');
  assert.equal(admin.permission.decision, 'ask_admin');
  const user = await dispatcher.dispatch({ requestId: 'r', chat: { type: 'private' }, user: { qq: '3', role: 'user' }, text: 'x' }, plan, plan.steps[0]);
  assert.equal(user.result.status, 'denied');
  const owner = await dispatcher.dispatch({ requestId: 'r', chat: { type: 'private' }, user: { qq: '1', role: 'owner' }, text: 'x' }, plan, plan.steps[0]);
  assert.equal(owner.result.status, 'success');
  assert.equal(calls, 1);
});

test('orchestration: Suno capability is disabled by runtime gate until enabled', () => {
  const disabled = applyRuntimeCapabilityGates(builtinCapabilityDescriptors(), { sunoEnabled: false });
  const enabled = applyRuntimeCapabilityGates(builtinCapabilityDescriptors(), { sunoEnabled: true, externalEnabled: true, allowlist: ['suno-official'] });
  assert.equal(disabled.find((item) => item.id === 'audio.music.generate')?.enabled, false);
  assert.equal(enabled.find((item) => item.id === 'audio.music.generate')?.enabled, true);
  const sunoOnly = applyRuntimeCapabilityGates(builtinCapabilityDescriptors(), { sunoEnabled: true, externalEnabled: false, allowlist: ['suno-official'] });
  assert.equal(sunoOnly.find((item) => item.id === 'audio.music.generate')?.enabled, true);
  const providerDenied = applyRuntimeCapabilityGates(builtinCapabilityDescriptors(), { sunoEnabled: true, externalEnabled: true, allowlist: ['other-provider'] });
  assert.equal(providerDenied.find((item) => item.id === 'audio.music.generate')?.enabled, false);
});

test('orchestration: owner config command cannot bypass hard deny', async () => {
  const cfg = createDefaultConfig();
  cfg.orchestration.enabled = true;
  cfg.orchestration.mode = 'enforce';
  cfg.bot.ownerQQs = ['1'];
  cfg.orchestration.permissions.hardDenyEnabled = true;
  cfg.orchestration.permissions.hardDenyCapabilities = ['config.update'];
  let ownerHandlerCalls = 0;
  const handlers = new Map([['config.update', {
    async execute({ step }) {
      ownerHandlerCalls += 1;
      return { jobId: 'j', stepId: step.id, status: 'success', outputs: [{ kind: 'text', text: 'changed' }] };
    },
  }]]);
  const enforcer = new OrchestrationEnforcer({
    getConfig: () => cfg,
    app: { sessions: { clear() {} }, engine: {}, handle: async () => ({}), registry: () => ({}), client: {} },
    client: { async chat() { throw new Error('planner_must_not_run'); } },
    handlers,
  });
  const plan = buildCommandIntentPlan({ requestId: 'r-owner', command: 'ownerSwitchModel', args: 'gpt-4o' });
  const result = await enforcer.handle({ text: 'gpt-4o', chatType: 'private', userId: '1', plan });
  assert.equal(result.handled, true);
  assert.equal(result.problem.kind, 'permission_denied');
  assert.equal(ownerHandlerCalls, 0);
});
test('orchestration: executor enforces maximum DAG depth', async () => {
  const registry = new CapabilityRegistry();
  for (const id of ['depth.a', 'depth.b', 'depth.c']) {
    registry.register({ id, version: '1', name: id, provider: 'test', enabled: true, riskLevel: 'low' });
  }
  const dispatcher = new CapabilityDispatcher(registry, createDefaultPermissionPolicy());
  for (const id of ['depth.a', 'depth.b', 'depth.c']) {
    dispatcher.registerHandler(id, { async execute({ step }) { return { jobId: 'j', stepId: step.id, status: 'success', outputs: [] }; } });
  }
  const request = { requestId: 'r', chat: { type: 'private' }, user: { qq: 'u', role: 'user' }, text: 'x' };
  const plan = { planId: 'p-depth', requestId: 'r', goal: 'depth', steps: [
    { id: 'a', capability: 'depth.a', args: {} },
    { id: 'b', capability: 'depth.b', args: {}, dependsOn: ['a'] },
    { id: 'c', capability: 'depth.c', args: {}, dependsOn: ['b'] },
  ] };
  const result = await executeIntentPlan(request, plan, { dispatcher, maxDepth: 2 });
  assert.equal(result.status, 'failed');
  assert.equal(result.error, 'max_depth_exceeded');
});
test('orchestration: owner quorum only accepts owner and fails closed without owners', () => {
  const approval = createApproval({
    requestId: 'r-owner-q', jobId: 'j', capability: 'config.update', riskLevel: 'critical',
    requesterQq: '5', adminQqIds: ['900'], ownerQqIds: ['1'], quorum: 'owner',
    payload: { a: 1 }, ttlMs: 60000,
  });
  assert.throws(() => decideApproval(approval, { adminQq: '900', decision: 'approve', at: new Date().toISOString() }), /approval_admin_not_allowed/);
  const approved = decideApproval(approval, { adminQq: '1', decision: 'approve', at: new Date().toISOString() });
  assert.equal(approved.status, 'approved');

  const noOwner = createApproval({
    requestId: 'r-owner-empty', jobId: 'j', capability: 'config.update', riskLevel: 'critical',
    requesterQq: '5', adminQqIds: ['900'], ownerQqIds: [], quorum: 'owner',
    payload: { a: 1 }, ttlMs: 60000,
  });
  assert.throws(() => decideApproval(noOwner, { adminQq: '900', decision: 'approve', at: new Date().toISOString() }), /approval_admin_not_allowed/);
});

test('orchestration: approval runtime refuses requester self-approval and panel action still works', async () => {
  const delivered = [];
  const runtime = new ApprovalRuntime({
    adminQqIds: () => ['100', '900'],
    ownerQqIds: () => ['1'],
    allowGroupReply: () => false,
    sendPrivate: async (qq, text) => { delivered.push({ qq, text }); return { success: true }; },
  });
  const pending = runtime.request({
    requestId: 'r-self', jobId: 'j-self', capability: 'config.update', riskLevel: 'critical',
    requesterQq: '100', payload: { a: 1 }, quorum: 'any', ttlMs: 60000,
  });
  const current = runtime.getBroker().list('pending')[0];
  const self = await runtime.handleReply({ text: '同意 ' + current.code, userId: '100', chatType: 'private' });
  assert.equal(self.handled, true);
  assert.equal(self.reason, 'requester_cannot_approve');
  runtime.decideFromPanel(current.code, 'approve', 'panel-test');
  const outcome = await pending;
  assert.equal(outcome.status, 'approved');
  assert.ok(delivered.some((item) => item.qq === '900'));
  assert.equal(delivered.some((item) => item.qq === '100'), false);
});

test('orchestration: owner quorum approval prompt is delivered to owner recipients', async () => {
  const delivered = [];
  const runtime = new ApprovalRuntime({
    adminQqIds: () => ['900'],
    ownerQqIds: () => ['1'],
    allowGroupReply: () => false,
    sendPrivate: async (qq, text) => { delivered.push({ qq, text }); return { success: true }; },
  });
  const pending = runtime.request({
    requestId: 'r-owner-delivery', jobId: 'j-owner-delivery', capability: 'config.update', riskLevel: 'critical',
    requesterQq: '5', payload: { a: 1 }, quorum: 'owner', ttlMs: 60000,
  });
  const current = runtime.getBroker().list('pending')[0];
  assert.deepEqual(delivered.map((item) => item.qq), ['1']);
  await runtime.handleReply({ text: '同意 ' + current.code, userId: '1', chatType: 'private' });
  const outcome = await pending;
  assert.equal(outcome.status, 'approved');
});
test('orchestration: approval-shaped messages are consumed even for non-admin senders', async () => {
  const runtime = new ApprovalRuntime({
    adminQqIds: () => ['900'],
    ownerQqIds: () => ['1'],
    allowGroupReply: () => false,
    sendPrivate: async () => ({ success: true }),
  });
  const result = await runtime.handleReply({ text: '同意 A7K2Q9', userId: '777', chatType: 'private' });
  assert.equal(result.handled, true);
  assert.equal(result.reason, 'not_an_approval_admin');
});
test('orchestration: approval cannot be reused after step arguments change', async () => {
  const cfg = createDefaultConfig();
  cfg.orchestration.enabled = true;
  cfg.orchestration.mode = 'enforce';
  cfg.orchestration.approval.enabled = true;
  cfg.orchestration.approval.adminQqIds = ['2'];
  let handlerCalls = 0;
  const handlers = new Map([['config.update', {
    async execute({ step }) {
      handlerCalls += 1;
      return { jobId: 'j', stepId: step.id, status: 'success', outputs: [] };
    },
  }]]);
  const enforcer = new OrchestrationEnforcer({
    getConfig: () => cfg,
    app: { sessions: { clear() {} }, engine: {}, handle: async () => ({}), registry: () => ({}), client: {} },
    client: { async chat() { throw new Error('no planner'); } },
    handlers,
    approvalRuntime: {
      async request() {
        return { status: 'approved', approval: { payloadHash: 'stale-hash' } };
      },
    },
  });
  const plan = {
    planId: 'p-payload', requestId: 'r-payload', goal: 'update', source: 'command',
    steps: [{ id: 's1', capability: 'config.update', args: { ownerAction: 'ttsOn' } }],
  };
  const result = await enforcer.handle({ text: 'tts on', chatType: 'private', userId: '2', plan });
  assert.equal(result.handled, true);
  assert.equal(result.problem.kind, 'approval_payload_changed');
  assert.equal(handlerCalls, 0);
});
test('orchestration: capability role allowlist cannot be bypassed by permission allow', async () => {
  const registry = new CapabilityRegistry();
  registry.register({
    id: 'owner.only', version: '1', name: 'owner only', provider: 'builtin',
    enabled: true, riskLevel: 'low', permissions: ['owner'],
  });
  const dispatcher = new CapabilityDispatcher(registry, createDefaultPermissionPolicy());
  let calls = 0;
  dispatcher.registerHandler('owner.only', { async execute({ step }) { calls += 1; return { jobId: 'j', stepId: step.id, status: 'success', outputs: [] }; } });
  const plan = { planId: 'p-owner-only', requestId: 'r', goal: 'owner', steps: [{ id: 's', capability: 'owner.only', args: {} }] };
  const user = await dispatcher.dispatch({ requestId: 'r', chat: { type: 'private' }, user: { qq: '2', role: 'user' }, text: 'x' }, plan, plan.steps[0]);
  assert.equal(user.result.status, 'denied');
  assert.equal(user.permission.matchedRule, 'capability.permissions');
  assert.equal(calls, 0);
  const owner = await dispatcher.dispatch({ requestId: 'r', chat: { type: 'private' }, user: { qq: '1', role: 'owner' }, text: 'x' }, plan, plan.steps[0]);
  assert.equal(owner.result.status, 'success');
  assert.equal(calls, 1);
});
test('orchestration: ReplyPlan never nests files or audio even if output is mislabeled mergeable', () => {
  const plan = buildReplyPlan([
    { id: 't', kind: 'text', text: 'summary', priority: 10, mergeable: true },
    { id: 'a', kind: 'audio', url: 'voice.mp3', priority: 9, mergeable: true },
    { id: 'f', kind: 'file', url: 'file.zip', priority: 8, mergeable: true },
  ], { maxMessages: 3, includeTruncationNotice: true });
  const nested = plan.groups.find((group) => group.mode === 'nested_forward');
  assert.deepEqual(nested.outputs.map((item) => item.kind), ['text']);
  assert.equal(plan.groups.filter((group) => group.mode === 'direct').length, 2);
});
test('orchestration: conditional steps are skipped safely and do not execute handlers', async () => {
  const registry = new CapabilityRegistry();
  registry.register({ id: 'cond.gate', version: '1', name: 'gate', provider: 'test', enabled: true, riskLevel: 'low' });
  registry.register({ id: 'cond.next', version: '1', name: 'next', provider: 'test', enabled: true, riskLevel: 'low' });
  const dispatcher = new CapabilityDispatcher(registry, createDefaultPermissionPolicy());
  const calls = [];
  dispatcher.registerHandler('cond.gate', { async execute({ step }) { calls.push('gate'); return { jobId: 'j', stepId: step.id, status: 'success', outputs: [] }; } });
  dispatcher.registerHandler('cond.next', { async execute({ step }) { calls.push('next'); return { jobId: 'j', stepId: step.id, status: 'success', outputs: [] }; } });
  const request = { requestId: 'r', chat: { type: 'private' }, user: { qq: 'u', role: 'user' }, text: 'x' };
  const plan = { planId: 'p-condition', requestId: 'r', goal: 'condition', steps: [
    { id: 'gate', capability: 'cond.gate', args: {}, condition: 'missing.status == "success"' },
    { id: 'next', capability: 'cond.next', args: {}, dependsOn: ['gate'], condition: 'gate.status == "success"' },
  ] };
  const result = await executeIntentPlan(request, plan, { dispatcher, maxParallelSteps: 2 });
  assert.equal(result.status, 'success');
  assert.deepEqual(calls, ['next']);
  assert.equal(result.results.gate.diagnostics.skipped, true);
});

test('orchestration: failurePolicy ask returns needs_input instead of retrying or hiding failure', async () => {
  const registry = new CapabilityRegistry();
  registry.register({ id: 'ask.fail', version: '1', name: 'ask', provider: 'test', enabled: true, riskLevel: 'low' });
  const dispatcher = new CapabilityDispatcher(registry, createDefaultPermissionPolicy());
  let calls = 0;
  dispatcher.registerHandler('ask.fail', { async execute({ step }) { calls += 1; return { jobId: 'j', stepId: step.id, status: 'failed', outputs: [], error: 'temporary', retryable: false }; } });
  const request = { requestId: 'r', chat: { type: 'private' }, user: { qq: 'u', role: 'user' }, text: 'x' };
  const plan = { planId: 'p-ask', requestId: 'r', goal: 'ask', steps: [{ id: 's', capability: 'ask.fail', args: {} }] };
  const result = await executeIntentPlan(request, plan, { dispatcher, failurePolicy: 'ask' });
  assert.equal(result.status, 'needs_input');
  assert.equal(calls, 1);
  assert.equal(result.results.s.status, 'needs_input');
  assert.equal(result.results.s.diagnostics.failurePolicy, 'ask');
  assert.equal(result.results.s.diagnostics.failureStage, 'execution');
  assert.equal(result.results.s.diagnostics.question, undefined);
});

test('orchestration: layer approval preflight blocks sibling side effects', async () => {
  const registry = new CapabilityRegistry();
  registry.register({ id: 'preflight.safe', version: '1', name: 'safe', provider: 'test', enabled: true, riskLevel: 'low' });
  registry.register({ id: 'preflight.high', version: '1', name: 'high', provider: 'test', enabled: true, riskLevel: 'high' });
  const dispatcher = new CapabilityDispatcher(registry, createDefaultPermissionPolicy());
  const calls = [];
  dispatcher.registerHandler('preflight.safe', { async execute({ step }) { calls.push('safe'); return { jobId: 'j', stepId: step.id, status: 'success', outputs: [] }; } });
  dispatcher.registerHandler('preflight.high', { async execute({ step }) { calls.push('high'); return { jobId: 'j', stepId: step.id, status: 'success', outputs: [] }; } });
  const request = { requestId: 'r', chat: { type: 'private' }, user: { qq: '2', role: 'admin' }, text: 'x' };
  const plan = { planId: 'p-preflight', requestId: 'r', goal: 'preflight', steps: [
    { id: 'safe', capability: 'preflight.safe', args: {} },
    { id: 'high', capability: 'preflight.high', args: {} },
  ] };
  const result = await executeIntentPlan(request, plan, { dispatcher, maxParallelSteps: 2 });
  assert.equal(result.status, 'waiting_approval');
  assert.deepEqual(calls, []);
  assert.equal(result.results.high.status, 'waiting_approval');
});
test('orchestration: argument normalization clamps ranges and rejects unknown properties', () => {
  const schema = {
    type: 'object',
    required: ['prompt'],
    additionalProperties: false,
    properties: {
      prompt: { type: 'string', minLength: 1 },
      count: { type: 'number', minimum: 1, maximum: 4 },
    },
  };
  const normalized = normalizeCapabilityArgs(schema, { prompt: 'cat', count: 99 });
  assert.equal(normalized.ok, true);
  assert.equal(normalized.args.count, 4);
  assert.equal(normalized.warnings.length, 1);
  const unknown = normalizeCapabilityArgs(schema, { prompt: 'cat', extra: true });
  assert.equal(unknown.ok, false);
  assert.ok(unknown.issues.some((item) => item.code === 'additional'));
  assert.ok(validateCapabilityArgs(schema, { prompt: 'cat', extra: true }).issues.some((item) => item.code === 'additional'));
  const tooLong = normalizeCapabilityArgs({ type: 'object', properties: { query: { type: 'string', maxLength: 4 } } }, { query: 'too long' });
  assert.equal(tooLong.ok, false);
  assert.equal(tooLong.issues[0].code, 'maxLength');
});

test('orchestration: dispatcher executes with normalized args and exposes validation warnings', async () => {
  const registry = new CapabilityRegistry();
  registry.register({
    id: 'args.normalize', version: '1', name: 'normalize', provider: 'test', enabled: true, riskLevel: 'low',
    inputSchema: { type: 'object', properties: { count: { type: 'number', minimum: 1, maximum: 3 } } },
  });
  const dispatcher = new CapabilityDispatcher(registry, createDefaultPermissionPolicy());
  let observed = null;
  dispatcher.registerHandler('args.normalize', {
    async execute({ step }) {
      observed = step.args.count;
      return { jobId: 'j', stepId: step.id, status: 'success', outputs: [] };
    },
  });
  const request = { requestId: 'r', chat: { type: 'private' }, user: { qq: 'u', role: 'user' }, text: 'x' };
  const plan = { planId: 'p-args', requestId: 'r', goal: 'args', steps: [{ id: 's', capability: 'args.normalize', args: { count: 9 } }] };
  const result = await dispatcher.dispatch(request, plan, plan.steps[0]);
  assert.equal(result.result.status, 'success');
  assert.equal(observed, 3);
  assert.equal(result.result.diagnostics.validationWarnings.length, 1);
});
test('orchestration: ReplyPlan nested node/depth limits and overflow policies are enforced', () => {
  const images = Array.from({ length: 4 }, (_, index) => ({ id: 'img' + index, kind: 'image', url: 'https://cdn/' + index + '.png', priority: 10 - index, mergeable: true }));
  const limited = buildReplyPlan(images, {
    maxMessages: 3, maxResultItems: 20, includeTruncationNotice: true,
    nestedMaxNodes: 2, nestedMaxDepth: 2,
  });
  const nested = limited.groups.find((group) => group.mode === 'nested_forward');
  assert.equal(nested.outputs.filter((item) => item.kind === 'image').length, 2);
  assert.ok(limited.truncated.length >= 2);

  const flat = buildReplyPlan(images, { maxMessages: 3, maxResultItems: 20, nestedMaxDepth: 1 });
  assert.equal(flat.groups[0].mode, 'flat_forward');

  const rejected = buildReplyPlan(images, {
    maxMessages: 2, maxResultItems: 2, overflowPolicy: 'reject', includeTruncationNotice: true,
  });
  assert.equal(rejected.messageCount, 1);
  assert.equal(rejected.groups[0].mode, 'direct');
  assert.match(rejected.groups[0].outputs[0].text, /拒绝策略/);

  const linked = buildReplyPlan(images, {
    maxMessages: 2, maxResultItems: 2, overflowPolicy: 'link', includeTruncationNotice: true,
  });
  const linkedText = linked.groups.flatMap((group) => group.outputs).map((item) => item.text || '').join('\n');
  assert.match(linkedText, /https:\/\/cdn\//);
});
test('orchestration: approval requests resend up to maxResend and stop after resolution', async () => {
  let delivered = 0;
  const runtime = new ApprovalRuntime({
    adminQqIds: () => ['900'],
    ownerQqIds: () => ['1'],
    allowGroupReply: () => false,
    resendIntervalMs: 20,
    maxResend: 2,
    sendPrivate: async () => { delivered += 1; return { success: true }; },
  });
  const pending = runtime.request({
    requestId: 'r-resend', jobId: 'j-resend', capability: 'config.update', riskLevel: 'critical',
    requesterQq: '5', payload: { a: 1 }, quorum: 'any', ttlMs: 60000,
  });
  const current = runtime.getBroker().list('pending')[0];
  // P1 flaky 治理：原固定 110ms 窗口只给 20ms 定时链留 70ms 余量，全量并发抢占下不够。
  // 改为事件驱动等待 delivered 达 3（上限 2s），断言语义不变（仍验证初始投递 + 2 次重发）。
  const deadline = Date.now() + 2000;
  while (delivered < 3 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(delivered >= 3, 'expected initial delivery plus two resends, got ' + delivered);
  runtime.decideFromPanel(current.code, 'approve', 'panel-test');
  const outcome = await pending;
  assert.equal(outcome.status, 'approved');
  const atResolution = delivered;
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(delivered, atResolution);
});
function sunoInvocation(userQq = 'u1', args = { prompt: 'song' }) {
  return {
    request: { requestId: 'r-suno', chat: { type: 'private' }, user: { qq: userQq, role: 'user' }, text: 'song' },
    plan: { planId: 'p-suno', requestId: 'r-suno', goal: 'music', steps: [] },
    step: { id: 's1', capability: 'audio.music.generate', args },
    dependencyResults: {},
  };
}

test('orchestration: Suno quota and duration limit are enforced per user', async () => {
  const durations = [];
  const cfg = {
    orchestration: {
      suno: {
        enabled: true, quotaPerUserPerDay: 1, maxConcurrent: 2, maxQueue: 2,
        maxRetries: 0, maxDurationSeconds: 30, format: 'mp3',
      },
    },
  };
  const handler = new SunoCapabilityHandler({
    getConfig: () => cfg,
    createClient: () => ({
      async create(input) { durations.push(input.duration); return { id: 'task', raw: {} }; },
      async wait() { return { id: 'task', status: 'success', raw: {}, outputs: [{ url: 'https://cdn/song.mp3' }] }; },
    }),
  });
  const first = await handler.execute(sunoInvocation('u1', { prompt: 'song', duration: 999 }));
  assert.equal(first.status, 'success');
  assert.equal(durations[0], 30);
  const second = await handler.execute(sunoInvocation('u1', { prompt: 'song' }));
  assert.equal(second.status, 'failed');
  assert.equal(second.error, 'suno_quota_exceeded');
});
test('orchestration: Suno queue limit rejects excess work and runs queued task', async () => {
  const cfg = {
    orchestration: {
      suno: {
        enabled: true, quotaPerUserPerDay: 0, maxConcurrent: 1, maxQueue: 1,
        maxRetries: 0, maxDurationSeconds: 300, format: 'mp3',
      },
    },
  };
  const releases = [];
  const handler = new SunoCapabilityHandler({
    getConfig: () => cfg,
    createClient: () => ({
      async create() { return { id: 'task', raw: {} }; },
      async wait() {
        await new Promise((resolve) => releases.push(resolve));
        return { id: 'task', status: 'success', raw: {}, outputs: [{ url: 'https://cdn/song.mp3' }] };
      },
    }),
  });
  const waitUntil = async (predicate) => { for (let i = 0; i < 100 && !predicate(); i += 1) await new Promise((resolve) => setTimeout(resolve, 5)); };
  const first = handler.execute(sunoInvocation('u1'));
  await waitUntil(() => releases.length === 1);
  const second = handler.execute(sunoInvocation('u2'));
  await new Promise((resolve) => setTimeout(resolve, 10));
  const third = await handler.execute(sunoInvocation('u3'));
  assert.equal(third.status, 'failed');
  assert.equal(third.error, 'suno_queue_full');
  releases.shift()();
  const a = await first;
  await waitUntil(() => releases.length === 1);
  releases.shift()();
  const b = await second;
  assert.equal(a.status, 'success');
  assert.equal(b.status, 'success');
});
test('orchestration: explicit truncation notice disable suppresses user warning', () => {
  const plan = buildReplyPlan([
    { kind: 'text', text: '主结果', priority: 10, mergeable: true },
    { kind: 'text', text: '低优先结果', priority: 1, mergeable: true },
  ], { maxMessages: 2, maxResultItems: 1, includeTruncationNotice: false });
  assert.equal(plan.truncated.length, 1);
  assert.equal(plan.noticeSuppressed, true);
  assert.equal(plan.noticeIncluded, false);
});

test('orchestration: approval runtime keeps waiting until quorum all completes', async () => {
  const delivered = [];
  const runtime = new ApprovalRuntime({
    adminQqIds: () => ['900', '901'],
    allowGroupReply: () => false,
    sendPrivate: async (qq, text) => { delivered.push({ qq, text }); return { success: true }; },
  });
  const pending = runtime.request({
    requestId: 'r-all', jobId: 'j-all', capability: 'config.update', riskLevel: 'critical',
    requesterQq: '100', payload: { a: 1 }, quorum: 'all', ttlMs: 60000,
  });
  await new Promise((resolve) => setImmediate(resolve));
  const current = runtime.getBroker().list('pending')[0];
  await runtime.handleReply({ text: '同意 ' + current.code, userId: '900', chatType: 'private' });
  assert.equal(runtime.getBroker().get(current.approvalId)?.status, 'pending');
  await runtime.handleReply({ text: '同意 ' + current.code, userId: '901', chatType: 'private' });
  const outcome = await pending;
  assert.equal(outcome.status, 'approved');
  assert.ok(delivered.some((item) => item.qq === '900'));
  assert.ok(delivered.some((item) => item.qq === '901'));
});

test('orchestration: approval timeout uses configured fallback cancel', async () => {
  const cfg = createDefaultConfig();
  cfg.orchestration.enabled = true;
  cfg.orchestration.mode = 'enforce';
  cfg.orchestration.planner.model = 'planner-test';
  cfg.orchestration.roles.planner.model = 'planner-test';
  cfg.orchestration.roles.planner.fallbackModel = 'planner-test';
  cfg.llm.chatModel = 'planner-test';
  cfg.orchestration.approval.timeoutMs = 1000;
  cfg.orchestration.approval.fallback = 'cancel';
  cfg.orchestration.approval.enabled = true;
  cfg.orchestration.permissions.rules = [{ id: 'test-ask-delete', scope: 'user', qq: '9', capability: 'file.delete', mode: 'ask_admin', priority: 100, reason: 'test' }];
  cfg.orchestration.approval.adminQqIds = ['900'];
  const store = new PendingJobStore();
  const approvalRuntime = new ApprovalRuntime({
    adminQqIds: () => ['900'],
    sendPrivate: async () => ({ success: true, messageId: 'approval-timeout' }),
  });
  const enforcer = new OrchestrationEnforcer({
    getConfig: () => cfg,
    approvalRuntime,
    pendingJobs: store,
    app: { handle: async () => ({}), engine: {}, sessions: { clear() {} }, registry: () => ({}), client: {} },
    client: {
      async chat() {
        return { text: JSON.stringify({ planId: 'timeout-plan', requestId: 'ignored', goal: 'delete', steps: [{ id: 's1', capability: 'file.delete', args: { artifactId: 'a' } }], confidence: 0.9 }) };
      },
    },
  });
  const result = await enforcer.handle({ text: '删除文件', chatType: 'private', userId: '9', files: [{ file: 'a.txt', name: 'a.txt' }], plan: { planId: 'timeout-plan', requestId: 'ignored', goal: 'delete', steps: [{ id: 's1', capability: 'file.delete', args: { artifactId: 'a' } }], budget: { maxSteps: 1 }, needsClarification: false, confidence: 0.9, source: 'command' } });
  assert.equal(result.problem.kind, 'approval_timeout_cancelled');
  assert.equal(store.list().length, 0);
});

test('orchestration: approval after bot restart resumes the persisted DAG', async () => {
  const cfg = createDefaultConfig();
  cfg.orchestration.enabled = true;
  cfg.orchestration.mode = 'enforce';
  cfg.orchestration.approval.adminQqIds = ['900'];
  cfg.orchestration.permissions.rules = [{ id: 'test-ask-delete', scope: 'user', qq: '5', capability: 'file.delete', mode: 'ask_admin', priority: 100, reason: 'test' }];
  const approval = createApproval({
    requestId: 'restart-req', jobId: 'restart-job', stepId: 's1',
    payload: { artifactId: 'a' }, capability: 'file.delete', riskLevel: 'high',
    requesterQq: '5', adminQqIds: ['900'], quorum: 'any', ttlMs: 60000,
  });
  const plan = {
    planId: 'restart-plan', requestId: 'restart-req', goal: 'delete', confidence: 1, source: 'model',
    steps: [{ id: 's1', capability: 'file.delete', args: { artifactId: 'a' }, approvalRequired: true }],
  };
  const store = new PendingJobStore();
  store.set({
    key: 'private:5', originalText: '删除文件', question: '', attempts: 0,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60000).toISOString(),
    schemaVersion: 2, jobId: 'restart-job', requestId: 'restart-req', status: 'waiting_approval',
    originalRequest: {
      requestId: 'restart-req', chat: { type: 'private', userId: '5' }, user: { qq: '5', role: 'user' },
      text: '删除文件', receivedAt: new Date().toISOString(),
    },
    plan, order: ['s1'], results: { s1: { jobId: 'restart-plan', stepId: 's1', status: 'waiting_approval', outputs: [] } },
    approvedStepIds: [], pendingStepId: 's1', approvalId: approval.approvalId,
    approvalPayloadHash: approval.payloadHash, startedAt: Date.now(),
  });
  let deleteCalls = 0;
  let recovered;
  let service;
  const broker = new ApprovalBroker();
  broker.restore([approval]);
  const approvalRuntime = new ApprovalRuntime({
    broker,
    adminQqIds: () => ['900'],
    sendPrivate: async () => ({ success: true, messageId: 'restart-approval' }),
    onDecision: (item) => service?.onDecision(item),
  });
  const enforcer = new OrchestrationEnforcer({
    getConfig: () => cfg,
    approvalRuntime,
    pendingJobs: store,
    app: { handle: async () => ({}), engine: {}, sessions: { clear() {} }, registry: () => ({}), client: {} },
    client: { async chat() { throw new Error('planner must not run during approval recovery'); } },
    handlers: new Map([['file.delete', {
      async execute({ step }) {
        deleteCalls += 1;
        return { jobId: 'restart-plan', stepId: step.id, status: 'success', outputs: [{ kind: 'text', text: '文件已删除' }] };
      },
    }]]),
  });
  service = new JobRecoveryService({
    jobs: store,
    approvals: approvalRuntime,
    resume: async (job) => {
      recovered = await enforcer.handle({ text: '继续', chatType: job.originalRequest.chat.type, userId: job.originalRequest.chat.userId });
    },
  });
  await approvalRuntime.handleReply({ text: '同意 ' + approval.code, userId: '900', chatType: 'private' });
  for (let i = 0; i < 100 && !recovered; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(recovered);
  assert.equal(recovered.handled, true);
  assert.equal(recovered.result.text, '文件已删除');
  assert.equal(deleteCalls, 1);
  assert.equal(store.list().length, 0);
});
test('orchestration: approval timeout uses configured fallback deny', async () => {
  const cfg = createDefaultConfig();
  cfg.orchestration.enabled = true;
  cfg.orchestration.mode = 'enforce';
  cfg.orchestration.planner.model = 'planner-test';
  cfg.orchestration.roles.planner.model = 'planner-test';
  cfg.orchestration.roles.planner.fallbackModel = 'planner-test';
  cfg.llm.chatModel = 'planner-test';
  cfg.orchestration.approval.enabled = true;
  cfg.orchestration.approval.timeoutMs = 1000;
  cfg.orchestration.approval.fallback = 'deny';
  cfg.orchestration.approval.adminQqIds = ['900'];
  cfg.orchestration.permissions.rules = [{ id: 'test-ask-delete-deny', scope: 'user', qq: '10', capability: 'file.delete', mode: 'ask_admin', priority: 100, reason: 'test' }];
  const store = new PendingJobStore();
  const approvalRuntime = new ApprovalRuntime({
    adminQqIds: () => ['900'],
    sendPrivate: async () => ({ success: true, messageId: 'approval-timeout-deny' }),
  });
  const enforcer = new OrchestrationEnforcer({
    getConfig: () => cfg,
    approvalRuntime,
    pendingJobs: store,
    app: { handle: async () => ({}), engine: {}, sessions: { clear() {} }, registry: () => ({}), client: {} },
    client: {
      async chat() {
        return { text: JSON.stringify({ planId: 'timeout-deny', requestId: 'ignored', goal: 'delete', steps: [{ id: 's1', capability: 'file.delete', args: { artifactId: 'a' } }], confidence: 0.9 }) };
      },
    },
  });
  const result = await enforcer.handle({ text: '删除文件', chatType: 'private', userId: '10', files: [{ file: 'a.txt', name: 'a.txt' }] , plan: {"planId":"timeout-deny","requestId":"ignored","goal":"delete","steps":[{"id":"s1","capability":"file.delete","args":{"artifactId":"a"}}],"confidence":0.9,"budget":{"maxSteps":1},"needsClarification":false,"source":"command"} });
  assert.equal(result.problem.kind, 'approval_timeout_denied');
  // 审批拒绝/超时只上报管理员，不应向用户发错误文本。
  assert.equal(result.result.text, undefined);
  assert.equal(result.result.replyPlan.groups.length, 0);
  assert.equal(store.list().length, 0);
});
test('orchestration: capability test validate/dry-run/live uses real dispatcher without QQ reply', async () => {
  const cfg = createDefaultConfig();
  cfg.orchestration.enabled = true;
  cfg.orchestration.mode = 'enforce';
  cfg.bot.ownerQQs = ['1'];
  let calls = 0;
  const enforcer = new OrchestrationEnforcer({
    getConfig: () => cfg,
    app: { handle: async () => ({}), engine: {}, sessions: { clear() {} }, registry: () => ({}), client: {} },
    client: { async chat() { throw new Error('planner not expected'); } },
    handlers: new Map([['file.generate', {
      async execute({ step }) {
        calls += 1;
        return { jobId: 'cap-test', stepId: step.id, status: 'success', outputs: [{ kind: 'text', text: 'handler-ran' }] };
      },
    }]]),
  });
  const validate = await enforcer.testCapability({ capability: 'file.generate', mode: 'validate', requesterQq: '1' });
  assert.equal(validate.ok, true);
  assert.equal(validate.handlerRegistered, true);
  assert.equal(calls, 0);
  const dry = await enforcer.testCapability({ capability: 'file.generate', mode: 'dry_run', requesterQq: '1' });
  assert.equal(dry.ok, true);
  assert.equal(calls, 0);
  const unconfirmed = await enforcer.testCapability({ capability: 'file.generate', mode: 'live', requesterQq: '1' });
  assert.equal(unconfirmed.ok, false);
  assert.equal(unconfirmed.error, 'live_confirmation_required');
  assert.equal(calls, 0);
  const live = await enforcer.testCapability({ capability: 'file.generate', mode: 'live', requesterQq: '1', allowLive: true });
  assert.equal(live.ok, true);
  assert.equal(live.result.outputs[0].text, 'handler-ran');
  assert.equal(calls, 1);
});

test('orchestration: executor aborts capability signal when a step times out', async () => {
  const registry = new CapabilityRegistry();
  registry.register({ id: 'slow.effect', version: '1', name: '慢任务', provider: 'builtin', enabled: true, riskLevel: 'low', mode: 'sync' });
  const dispatcher = new CapabilityDispatcher(registry, createPermissionPolicyFromDefaults({ low: 'allow', medium: 'allow', high: 'ask_admin', critical: 'deny' }));
  let signalAborted = false;
  dispatcher.registerHandler('slow.effect', {
    async execute({ signal }) {
      await new Promise((resolve) => {
        if (signal?.aborted) return resolve();
        signal?.addEventListener('abort', resolve, { once: true });
      });
      signalAborted = Boolean(signal?.aborted);
      throw new Error('aborted by executor');
    },
  });
  const userRequest = {
    requestId: 'abort-test', chat: { type: 'private', userId: '1' }, user: { qq: '1', role: 'user' },
    text: 'run slow effect', attachments: [], receivedAt: new Date().toISOString(),
  };
  const plan = {
    planId: 'abort-plan', requestId: 'abort-test', goal: 'abort', confidence: 1,
    steps: [{ id: 's1', capability: 'slow.effect', args: {}, timeoutMs: 40 }],
  };
  const result = await executeIntentPlan(userRequest, plan, { dispatcher, stepTimeoutMs: 40 });
  assert.equal(result.status, 'failed');
  assert.equal(result.results.s1.error, 'step_timeout');
  assert.equal(signalAborted, true);
});
test('orchestration: Suno composer turns natural language into V6 mode-specific fields', async () => {
  const cfg = createDefaultConfig();
  cfg.orchestration.suno.model = 'V6';
  const prompt = buildSunoComposerPrompt({ request: '来一首适合深夜开车的温柔日语女声歌曲' }, {
    requestId: 'suno-compose', chat: { type: 'private', userId: '1' }, user: { qq: '1', role: 'user' },
    text: '来一首适合深夜开车的温柔日语女声歌曲', attachments: [], receivedAt: new Date().toISOString(),
  }, cfg);
  assert.ok(prompt.includes('歌词恒由你（模型）创作'));
  assert.ok(prompt.includes('禁止让 Suno 代写歌词'));
  assert.ok(prompt.includes('副歌必须有一个短、可重复、易记的核心 hook'));
  assert.ok(prompt.includes('用户提供的歌词必须逐字保留'));
  assert.ok(prompt.includes('style'));
  const composer = new SunoPromptComposer({
    async chat() {
      return { text: JSON.stringify({
        customMode: true, instrumental: false, title: '雨夜备忘录',
        musicBrief: '温柔日语女声，深夜城市驾驶，温暖合成器与舒缓鼓点',
        style: 'japanese city pop, warm synth, mellow, female vocal, 92 BPM',
        lyrics: '[Verse 1]\n夜色漫过后视镜\n[Chorus]\n把心事留给雨夜', negativeTags: null, vocalGender: null, duration: null,
        styleWeight: null, weirdnessConstraint: null, audioWeight: null, variety: null, model: 'V6',
      }) };
    },
  }, () => cfg);
  const result = await composer.compose({ request: '来一首适合深夜开车的温柔日语女声歌曲' }, {
    requestId: 'suno-compose', chat: { type: 'private', userId: '1' }, user: { qq: '1', role: 'user' },
    text: '来一首适合深夜开车的温柔日语女声歌曲', attachments: [], receivedAt: new Date().toISOString(),
  });
  // 歌词恒由我们的模型写：非纯音乐强制 customMode=true，模型写的歌词逐字进入 spec
  assert.equal(result.customMode, true);
  assert.match(result.lyrics, /夜色漫过后视镜/);
  assert.ok(result.musicBrief.includes('深夜'));
  assert.ok(result.style.includes('city pop'));
  assert.equal(result.title, '雨夜备忘录');
  assert.equal(result.duration, undefined);
});

test('orchestration: Suno composer 漏写歌词时回退 Suno 代写并保持可生成', async () => {
  const cfg = createDefaultConfig();
  cfg.orchestration.suno.model = 'V6';
  const composer = new SunoPromptComposer({
    async chat() {
      return { text: JSON.stringify({
        customMode: true, instrumental: false, title: '无词测试',
        musicBrief: '温柔日语女声，深夜城市驾驶',
        style: 'japanese city pop, warm synth, mellow, female vocal',
        lyrics: null, negativeTags: null, vocalGender: null, duration: null,
        styleWeight: null, weirdnessConstraint: null, audioWeight: null, variety: null, model: 'V6',
      }) };
    },
  }, () => cfg);
  const result = await composer.compose({ request: '来一首歌' }, {
    requestId: 'suno-compose-2', chat: { type: 'private', userId: '1' }, user: { qq: '1', role: 'user' },
    text: '来一首歌', attachments: [], receivedAt: new Date().toISOString(),
  });
  // 模型漏写歌词 → 回退 customMode=false（Suno 代写兜底），style/musicBrief 保留
  assert.equal(result.customMode, false);
  assert.equal(result.lyrics, undefined);
  assert.ok(result.style.includes('city pop'));
});

test('orchestration: Suno V6 client distinguishes custom and non-custom payloads', async () => {
  const bodies = [];
  const fakeFetch = async (url, init) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (body) bodies.push(body);
    return new Response(JSON.stringify({ code: 200, data: { taskId: 'suno-v6-task' } }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const client = new SunoClient({ baseUrl: 'https://apibox.example', apiKey: 'secret', model: 'V6', callbackUrl: 'https://bot.example/suno-callback', fetchImpl: fakeFetch });
  await client.create({ customMode: false, instrumental: false, prompt: 'warm city pop night drive', style: 'city pop, warm', title: 'ignored', duration: 99 });
  assert.equal(bodies[0].customMode, false);
  assert.equal(bodies[0].callBackUrl, 'https://bot.example/suno-callback');
  assert.equal(bodies[0].title, undefined);
  assert.equal(bodies[0].duration, undefined);
  await client.create({ customMode: true, instrumental: false, prompt: '', lyrics: '[Verse] hello', style: 'pop, warm', title: 'Night', duration: 60, vocalGender: 'f', variety: 1 });
  assert.equal(bodies[1].customMode, true);
  assert.equal(bodies[1].lyrics, '[Verse] hello');
  assert.equal(bodies[1].title, 'Night');
  assert.equal(bodies[1].duration, 60);
  assert.equal(bodies[1].vocalGender, 'f');
});

test('orchestration: Suno handler consumes composer result instead of raw user sentence', async () => {
  let createdInput;
  const handler = new SunoCapabilityHandler({
    getConfig: () => ({ orchestration: { suno: { enabled: true, model: 'V6', requestMode: 'v6', maxDurationSeconds: 300, format: 'mp3', callbackUrl: 'https://bot.example/callback', quotaPerUserPerDay: 0, maxConcurrent: 1, maxQueue: 1, maxRetries: 0 } } }),
    compose: async () => ({
      customMode: false, instrumental: false, title: undefined,
      musicBrief: '温暖日语女声，深夜城市驾驶，复古合成器，92 BPM',
      style: 'japanese city pop, warm synth, mellow, female vocal',
      model: 'V6',
    }),
    createClient: () => ({
      async create(input) { createdInput = input; return { id: 'task-compose', raw: {} }; },
      async wait() { return { id: 'task-compose', status: 'success', raw: {}, outputs: [{ url: 'https://cdn/song.mp3' }] }; },
    }),
  });
  const result = await handler.execute(sunoInvocation('u1', { request: '来一首适合深夜开车的温柔日语女声歌曲' }));
  assert.equal(result.status, 'success');
  assert.equal(createdInput.customMode, false);
  assert.ok(createdInput.prompt.includes('温暖日语女声'));
  assert.ok(createdInput.style.includes('city pop'));
  assert.equal(createdInput.prompt.includes('来一首适合'), false);
});
test('orchestration: Suno composer keeps unspecified null controls absent', async () => {
  const cfg = createDefaultConfig();
  cfg.orchestration.suno.model = 'V6';
  const composer = new SunoPromptComposer({
    async chat() {
      return { text: JSON.stringify({
        customMode: true, instrumental: false, title: 'Test', musicBrief: null,
        style: 'pop, warm', lyrics: '[Verse] test', negativeTags: null, vocalGender: null,
        duration: null, styleWeight: null, weirdnessConstraint: null, audioWeight: null, variety: null, model: 'V6',
      }) };
    },
  }, () => cfg);
  const result = await composer.compose({ request: '写一首 test' }, {
    requestId: 'suno-null', chat: { type: 'private', userId: '1' }, user: { qq: '1', role: 'user' },
    text: '写一首 test', attachments: [], receivedAt: new Date().toISOString(),
  });
  assert.equal(result.duration, undefined);
  assert.equal(result.styleWeight, undefined);
  assert.equal(result.weirdnessConstraint, undefined);
  assert.equal(result.audioWeight, undefined);
  assert.equal(result.variety, undefined);
});
test('help: full help text includes new capabilities and is marked skipTts', async () => {
  const cfg = createDefaultConfig();
  cfg.orchestration.suno.enabled = true;
  const text = buildHelpText(cfg);
  assert.ok(text.length > 500);
  assert.match(text, /FishAudio/);
  assert.match(text, /Suno/);
  assert.match(text, /长期记忆/);
  assert.match(text, /画布图库/);
  assert.match(text, /权限与审批/);
  const handler = new HelpCapabilityHandler(() => cfg);
  const invocation = {
    request: { requestId: 'help', chat: { type: 'private', userId: '1' }, user: { qq: '1', role: 'user' }, text: '/help' },
    plan: { planId: 'help', requestId: 'help', goal: 'help', steps: [{ id: 'h', capability: 'help', args: {} }] },
    step: { id: 'h', capability: 'help', args: {} },
    dependencyResults: {},
  };
  const result = await handler.execute(invocation);
  assert.equal(result.status, 'success');
  assert.ok(String(result.outputs[0].text).length > 500);
  assert.equal(result.outputs[0].meta.skipTts, true);
  assert.equal(result.outputs[0].meta.disableVoice, true);
});

test('reply plan: semantic dedupe handles text/audio/composer duplicates before budget', () => {
  assert.equal(normalizeReplyFingerprint('你好，世界！'), normalizeReplyFingerprint('你好 世界'));
  assert.ok(replyContentHash('同样的内容'));
  const explicitVoice = buildReplyPlan([
    { kind: 'text', id: 't1', text: '这是一段会被朗读的内容', priority: 10, mergeable: true },
    { kind: 'audio', id: 'a1', url: 'voice.mp3', priority: 9, mergeable: false, meta: { spokenText: '这是一段会被朗读的内容', preferredVoice: true } },
  ], { maxMessages: 3 });
  const explicitOutputs = explicitVoice.groups.flatMap((group) => group.outputs);
  assert.equal(explicitOutputs.length, 1);
  assert.equal(explicitOutputs[0].kind, 'audio');
  assert.ok(explicitOutputs[0].meta.contentHash);
  assert.ok(explicitVoice.dedupedCount >= 1);

  const textWins = buildReplyPlan([
    { kind: 'text', id: 't2', text: '普通回复', priority: 10, mergeable: true },
    { kind: 'audio', id: 'a2', url: 'auto.mp3', priority: 9, mergeable: false, meta: { spokenText: '普通回复' } },
  ], { maxMessages: 3 });
  assert.deepEqual(textWins.groups.flatMap((group) => group.outputs).map((output) => output.kind), ['text']);

  const composerDup = buildReplyPlan([
    { kind: 'text', id: 'main', text: '同一句回答', priority: 10, mergeable: true },
    { kind: 'text', id: 'composer', text: '同一句回答', priority: 1, mergeable: true, meta: { role: 'composer', synthetic: true } },
  ], { maxMessages: 3 });
  const composerOutputs = composerDup.groups.flatMap((group) => group.outputs);
  assert.equal(composerOutputs.length, 1);
  assert.equal(composerOutputs[0].id, 'main');
  assert.ok(composerDup.dedupedCount >= 1);
});

test('auto TTS: mixed plan replaces only primary text and respects skip/audio dedupe', () => {
  const plan = {
    groups: [
      { mode: 'direct', messageCount: 1, outputs: [
        { kind: 'image', id: 'img', url: 'https://cdn/image.png', priority: 9, mergeable: true },
        { kind: 'text', id: 'answer', text: '这是图片的说明文字', priority: 10, mergeable: true },
        { kind: 'text', id: 'extra', text: '另一条不同说明', priority: 5, mergeable: true },
      ] },
    ],
    messageCount: 1,
  };
  const target = selectPrimaryTextForTts(plan);
  assert.ok(target);
  assert.equal(target.output.id, 'answer');
  const voiced = replacePrimaryTextWithAudio(plan, target, 'voice.mp3');
  const outputs = allReplyPlanOutputs(voiced);
  assert.deepEqual(outputs.map((output) => output.kind).sort(), ['audio', 'image', 'text']);
  assert.equal(outputs.some((output) => output.kind === 'text' && output.text === '这是图片的说明文字'), false);
  const audio = outputs.find((output) => output.kind === 'audio');
  assert.equal(audio?.meta.spokenText, '这是图片的说明文字');
  assert.equal(audio?.meta.replacesOutputId, 'answer');
  assert.ok(audio?.meta.contentHash);
  const stripped = removePrimaryText(plan, target);
  assert.deepEqual(allReplyPlanOutputs(stripped).map((output) => output.kind).sort(), ['image', 'text']);
  assert.equal(allReplyPlanOutputs(stripped).some((output) => output.text === '这是图片的说明文字'), false);

  const spokenAlready = { groups: [{ mode: 'direct', messageCount: 1, outputs: [
    { kind: 'text', text: '已经在计划里的语音内容', priority: 10 },
    { kind: 'audio', url: 'typed.mp3', priority: 9, meta: { spokenText: '已经在计划里的语音内容', preferredVoice: true } },
  ] }], messageCount: 1 };
  assert.equal(selectPrimaryTextForTts(spokenAlready), null);

  const skip = { groups: [{ mode: 'direct', messageCount: 1, outputs: [
    { kind: 'text', text: '帮助文本', priority: 10, meta: { skipTts: true } },
  ] }], messageCount: 1 };
  assert.equal(selectPrimaryTextForTts(skip), null);
});
test('enforce progress: plan hook exposes generation capability for runtime progress', async () => {
  const cfg = createDefaultConfig();
  cfg.orchestration.enabled = true;
  cfg.orchestration.mode = 'enforce';
  cfg.orchestration.roles = { planner: { enabled: true } };
  const progressEvents = [];
  let calls = 0;
  const enforcer = new OrchestrationEnforcer({
    getConfig: () => cfg,
    app: { sessions: { clear() {} }, engine: {}, handle: async () => ({}) },
    client: { async chat() { calls += 1; return { text: JSON.stringify({ planId: 'progress-plan', requestId: 'ignored', goal: 'draw', steps: [{ id: 's1', capability: 'image.generate', args: { prompt: 'cat' } }], confidence: 0.9 }) }; } },
    handlers: new Map([['image.generate', { async execute({ step }) { return { jobId: 'j', stepId: step.id, status: 'success', outputs: [{ kind: 'image', url: 'img.png' }] }; } }]]),
  });
  const result = await enforcer.handle({
    text: '画一只猫', chatType: 'private', userId: '1',
    onProgress: (event) => { progressEvents.push(event); },
    plan: { planId: 'progress-plan', requestId: 'ignored', goal: 'draw', steps: [{ id: 's1', capability: 'image.generate', args: { prompt: 'cat' } }], budget: { maxSteps: 1 }, needsClarification: false, confidence: 0.9, source: 'command' },
  });
  assert.equal(result.handled, true);
  assert.equal(calls, 0);
  assert.equal(progressEvents.length, 1);
  assert.deepEqual(progressEvents[0].capabilityIds, ['image.generate']);
  assert.deepEqual(progressEvents[0].stepIds, ['s1']);
});

test('suno prompt entry: custom composer template keeps supplied data and schema', () => {
  const cfg = createDefaultConfig();
  const req = {
    requestId: 'suno-template', chat: { type: 'private', userId: '1' }, user: { qq: '1', role: 'user' },
    text: '来一首测试歌曲', attachments: [], receivedAt: new Date().toISOString(),
  };
  const prompt = buildSunoComposerPrompt({ request: '来一首测试歌曲', style: 'pop' }, req, cfg, 'CUSTOM {{userText}} model={{model}}');
  assert.match(prompt, /CUSTOM 来一首测试歌曲/);
  assert.match(prompt, /V6/);
  assert.match(prompt, /用户结构化线索/);
  cfg.orchestration.suno.defaultVocalGender = 'f';
  cfg.orchestration.suno.defaultLanguage = '日语';
  const defaultsPrompt = buildSunoComposerPrompt({ request: '来一首测试歌曲' }, req, cfg, 'GENDER={{defaultVocalGender}} LANG={{defaultLanguage}}');
  assert.match(defaultsPrompt, /GENDER=f LANG=日语/);
  assert.match(prompt, /输出结构/);
    const noPlaceholderPrompt = buildSunoComposerPrompt({ request: '来一首测试歌曲', style: 'pop' }, req, cfg, 'CUSTOM_NO_PLACEHOLDERS');
    assert.match(noPlaceholderPrompt, /CUSTOM_NO_PLACEHOLDERS/);
    assert.match(noPlaceholderPrompt, /用户请求：来一首测试歌曲/);
    assert.match(noPlaceholderPrompt, /用户结构化线索/);
});

test('auto TTS legacy path: synthesis failure falls back to text but record send failure does not', async () => {
  const ctx = { chatType: 'private', userId: '1' };
  const reports = [];
  let textCalls = 0;
  const engine = {
    async replyText() { textCalls += 1; return { success: true }; },
    async replyPlan() { return { success: true, messageIds: [], attempts: [] }; },
  };
  const reportProblem = async (kind, error, extra) => { reports.push({ kind, error, extra }); };
  const failVoice = async () => { throw new Error('synthesis down'); };
  const successReply = { async sendPrivateRecord() { return { success: true }; } };
  await sendResult(engine, ctx, { text: '合成失败时回退文字' }, failVoice, async () => true, successReply, reportProblem);
  assert.equal(textCalls, 1);
  assert.ok(reports.some((item) => item.kind === 'auto-tts-synthesize-error'));

  reports.length = 0;
  await sendResult(engine, ctx, { text: '空语音也回退文字' }, async () => null, async () => true, successReply, reportProblem);
  assert.equal(textCalls, 2);
  assert.ok(reports.some((item) => item.kind === 'auto-tts-synthesize-failed'));

  reports.length = 0;
  await sendResult(engine, ctx, { text: '不允许 TTS 时正常文字' }, async () => 'unused.mp3', async () => false, successReply, reportProblem);
  assert.equal(textCalls, 3);

  reports.length = 0;
  const reply = { async sendPrivateRecord() { return { success: false, error: 'record rejected' }; } };
  await sendResult(engine, ctx, { text: '语音发送失败也不回退文字' }, async () => 'voice.mp3', async () => true, reply, reportProblem);
  assert.equal(textCalls, 3);
  assert.ok(reports.some((item) => item.kind === 'voice-send-failed'));
});

test('auto TTS legacy path: successful eligible voice sends audio only', async () => {
  const ctx = { chatType: 'private', userId: '1' };
  let textCalls = 0;
  let recordCalls = 0;
  const engine = { async replyText() { textCalls += 1; return { success: true }; } };
  const reply = { async sendPrivateRecord() { recordCalls += 1; return { success: true, messageId: 'record-1' }; } };
  await sendResult(engine, ctx, { text: '只发语音' }, async () => 'voice.mp3', async () => true, reply, async () => {});
  assert.equal(textCalls, 0);
  assert.equal(recordCalls, 1);
});

test('legacy music: audio.music.generate plan can force-execute when orchestration is not in enforce mode', async () => {
  const cfg = createDefaultConfig();
  cfg.orchestration.enabled = false;
  cfg.orchestration.mode = 'shadow';
  cfg.orchestration.suno.enabled = true;
  cfg.orchestration.externalProviders = { enabled: true, allowlist: ['suno-official'] };
  const enforcer = new OrchestrationEnforcer({
    getConfig: () => cfg,
    app: { sessions: { clear() {} }, engine: {}, handle: async () => ({}) },
    client: { async chat() { throw new Error('music force execution should not call planner'); } },
    handlers: new Map([['audio.music.generate', { async execute({ step }) { return { jobId: 'music-job', stepId: step.id, status: 'success', outputs: [{ kind: 'audio', url: 'music.mp3' }] }; } }]]),
  });
  const plan = {
    planId: 'legacy-music-plan', requestId: 'req', goal: '来一首歌',
    understanding: { goal: '来一首歌', desiredOutcome: 'generate', constraints: [], missingInformation: [], confidence: 1 },
    steps: [{ id: 'music', capability: 'audio.music.generate', args: { request: '来一首歌' } }],
    needsClarification: false, confidence: 1, source: 'command',
  };
  const result = await enforcer.handle({ text: '来一首歌', chatType: 'private', userId: '1', plan, forceLegacyExecution: true });
  assert.equal(result.handled, true);
  assert.deepEqual(result.result.audio, ['music.mp3']);
  assert.equal(result.result.kind, 'audio.music.generate');
});

test('legacy audio adapter: chat TTS audio carries spokenText metadata', () => {
  const result = executionFromBotResult({
    plan: { planId: 'audio-meta-plan' },
    step: { id: 'tts', capability: 'tts.speak', args: {} },
    request: { requestId: 'r', chat: { type: 'private', userId: '1' }, user: { qq: '1', role: 'user' }, text: 'hello' },
  }, {
    kind: 'chat', handled: true, text: '这段文本就是语音内容', audio: ['voice.mp3'],
    decision: { kind: 'chat', source: 'model', confidence: 1, reason: 'tts', params: { prompt: '', tokens: [] }, usedPlanner: false },
  });
  const audio = result.outputs.find((item) => item.kind === 'audio');
  assert.ok(audio);
  assert.equal(audio.meta.spokenText, '这段文本就是语音内容');
  assert.equal(audio.meta.preferredVoice, true);
  assert.equal(audio.meta.voiceRequested, true);
  assert.equal(audio.meta.sourceCapability, 'tts.speak');
});

test('sendResult non-chat legacy path: audio and different text are both sent', async () => {
  const ctx = { chatType: 'private', userId: '1' };
  const calls = [];
  const engine = {
    async replyText(_ctx, text) { calls.push(['text', text]); return { success: true }; },
    async replyPlan() { return { success: true, messageIds: [], attempts: [] }; },
  };
  const reply = { async sendPrivateRecord(_userId, file) { calls.push(['audio', file]); return { success: true, messageId: 'audio-1' }; } };
  await sendResult(engine, ctx, { kind: 'audio.music.generate', audio: ['music.mp3'], text: '这是一段音乐说明' }, undefined, undefined, reply, async () => {});
  assert.deepEqual(calls, [['audio', 'music.mp3'], ['text', '这是一段音乐说明']]);
});

test('capability TTS policy: query/control results are marked skipTts in aggregated outputs', async () => {
  const descriptors = builtinCapabilityDescriptors();
  assert.equal(descriptors.find((item) => item.id === 'template.list')?.ttsPolicy, 'skip');
  assert.equal(descriptors.find((item) => item.id === 'help')?.ttsPolicy, 'skip');
  assert.equal(descriptors.find((item) => item.id === 'chat.reply')?.ttsPolicy, 'auto');
  const registry = new CapabilityRegistry();
  const descriptor = descriptors.find((item) => item.id === 'template.list');
  registry.register(descriptor);
  const dispatcher = new CapabilityDispatcher(registry, createDefaultPermissionPolicy());
  dispatcher.registerHandler('template.list', { async execute({ step }) { return { jobId: 'j', stepId: step.id, status: 'success', outputs: [{ kind: 'text', text: '模板列表' }] }; } });
  const result = await executeIntentPlan({ requestId: 'r', chat: { type: 'private' }, user: { qq: '1', role: 'user' }, text: '模板' }, {
    planId: 'p', requestId: 'r', goal: '模板', steps: [{ id: 's', capability: 'template.list', args: {} }],
  }, { dispatcher });
  assert.equal(result.outputs[0].meta.skipTts, true);
  assert.equal(result.outputs[0].meta.disableVoice, true);
});

test('TTS capability: generated audio carries spokenText and preferred voice metadata', async () => {
  const cfg = createDefaultConfig();
  cfg.bot.tts = {
    ...cfg.bot.tts,
    enabled: true,
    provider: 'openai-compatible',
    apiUrl: 'https://tts.test/v1/audio/speech',
    apiKey: 'test-key',
    model: 'tts-test',
    voice: 'alloy',
    format: 'mp3',
    timeoutMs: 5000,
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(Buffer.from('audio-bytes'), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
  try {
    const handler = new TtsCapabilityHandler(() => cfg);
    const result = await handler.execute({
      plan: { planId: 'tts-plan' }, step: { id: 'tts-step', capability: 'tts.speak', args: { text: '要朗读的文本' } },
      request: { requestId: 'r', chat: { type: 'private', userId: '1' }, user: { qq: '1', role: 'user' }, text: '要朗读的文本' },
    });
    const audio = result.outputs.find((item) => item.kind === 'audio');
    assert.ok(audio);
    assert.equal(audio.meta.spokenText, '要朗读的文本');
    assert.equal(audio.meta.preferredVoice, true);
    assert.equal(audio.meta.voiceRequested, true);
    assert.equal(audio.meta.sourceCapability, 'tts.speak');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('auto TTS: existing audio in ReplyPlan suppresses a second synthesized voice', async () => {
  const ctx = { chatType: 'private', userId: '1' };
  let voiceCalls = 0;
  let sentPlan = null;
  const engine = {
    async replyPlan(_ctx, plan) { sentPlan = plan; return { success: true, messageIds: [], attempts: [] }; },
  };
  const plan = {
    groups: [{ mode: 'direct', messageCount: 1, outputs: [
      { kind: 'text', text: '这是一段歌曲说明', priority: 10, mergeable: true },
      { kind: 'audio', url: 'song.mp3', priority: 10, mergeable: false, meta: { sourceCapability: 'audio.music.generate' } },
    ] }],
    messageCount: 1,
  };
  await sendResult(engine, ctx, { kind: 'audio.music.generate', handled: true, audio: ['song.mp3'], replyPlan: plan }, async () => {
    voiceCalls += 1;
    return 'tts.mp3';
  }, async () => true, {}, async () => {});
  assert.equal(voiceCalls, 0);
  assert.ok(sentPlan);
  assert.deepEqual(allReplyPlanOutputs(sentPlan).map((output) => output.kind).sort(), ['audio', 'text']);
});

test('suno composer: configured default gender and language are applied', async () => {
  const cfg = createDefaultConfig();
  cfg.orchestration.suno.defaultVocalGender = 'm';
  cfg.orchestration.suno.defaultLanguage = '粤语';
  cfg.orchestration.suno.composerMaxTokens = 7000;
  cfg.orchestration.suno.composerTemperature = 0.4;
  let composerPayload;
  const composer = new SunoPromptComposer({
    async chat(_node, payload) { composerPayload = payload;
      return { text: JSON.stringify({ customMode: true, instrumental: false, title: '粤语情歌', musicBrief: 'Cantopop love song', style: 'cantopop, romantic', lyrics: '[Verse]\n夜半歌声轻轻唱\n[Chorus]\n仍然想你到天光', model: 'V6' }) };
    },
  }, () => cfg);
  const spec = await composer.compose({ request: '来一首粤语情歌' }, {
    requestId: 'r', chat: { type: 'private', userId: '1' }, user: { qq: '1', role: 'user' }, text: '来一首粤语情歌',
    attachments: [], receivedAt: new Date().toISOString(),
  });
  assert.equal(spec.customMode, true);
  assert.equal(spec.vocalGender, 'm');
  assert.equal(spec.language, '粤语');
  assert.match(spec.lyrics, /夜半歌声/, '歌词由模型写出');
  assert.equal(composerPayload.maxTokens, 7000);
  assert.equal(composerPayload.temperature, 0.4);
});

test('suno handler: configured defaults reach generation input and language hint', async () => {
  const cfg = createDefaultConfig();
  cfg.orchestration.suno.enabled = true;
  cfg.orchestration.suno.defaultVocalGender = 'f';
  cfg.orchestration.suno.defaultLanguage = 'Japanese';
  let captured = null;
  const handler = new SunoCapabilityHandler({
    getConfig: () => cfg,
    compose: async () => ({ customMode: true, instrumental: false, style: 'city pop', lyrics: '[Verse] test', model: 'V6' }),
    createClient: () => ({
      async create(input) { captured = input; return { id: 'task', raw: {} }; },
      async wait() { return { id: 'task', status: 'success', outputs: [{ url: 'song.mp3' }], raw: {} }; },
    }),
  });
  const result = await handler.execute({
    request: { requestId: 'r', chat: { type: 'private' }, user: { qq: '1', role: 'user' }, text: '歌' },
    plan: { planId: 'p', requestId: 'r', goal: 'music', steps: [] },
    step: { id: 's1', capability: 'audio.music.generate', args: { request: '女声歌曲' } },
    dependencyResults: {},
  });
  assert.equal(result.status, 'success');
  assert.equal(captured.customMode, true);
  assert.equal(captured.vocalGender, 'f');
  assert.match(captured.style, /language: Japanese/i);
});

test('auto TTS plan path: synthesis failure keeps the original text in ReplyPlan', async () => {
  const ctx = { chatType: 'private', userId: '1' };
  let sentPlan = null;
  const engine = {
    async replyPlan(_ctx, plan) { sentPlan = plan; return { success: true, messageIds: [], attempts: [] }; },
  };
  const plan = { groups: [{ mode: 'direct', messageCount: 1, outputs: [{ kind: 'text', text: '合成失败时保留这段文字', priority: 10, mergeable: true }] }], messageCount: 1 };
  await sendResult(engine, ctx, { replyPlan: plan }, async () => { throw new Error('synthesis down'); }, async () => true, {}, async () => {});
  assert.ok(sentPlan);
  const outputs = allReplyPlanOutputs(sentPlan);
  assert.equal(outputs.some((output) => output.kind === 'text' && output.text === '合成失败时保留这段文字'), true);
});
test('orchestration: music plans drop sibling text outputs so only the song is sent', async () => {
  const cfg = createDefaultConfig();
  cfg.orchestration.enabled = true;
  cfg.orchestration.mode = 'enforce';
  cfg.orchestration.suno.enabled = true;
  cfg.orchestration.externalProviders = { enabled: false, allowlist: ['suno-official'] };
  const enforcer = new OrchestrationEnforcer({
    getConfig: () => cfg,
    app: { sessions: { clear() {} }, engine: {}, handle: async () => ({}) },
    client: { async chat() { throw new Error('should not call model'); } },
    handlers: new Map([
      ['chat.reply', { async execute({ step }) { return { jobId: 'text', stepId: step.id, status: 'success', outputs: [{ kind: 'text', text: '这是另外生成的歌词说明', priority: 10, mergeable: true }] }; } }],
      ['audio.music.generate', { async execute({ step }) { return { jobId: 'music', stepId: step.id, status: 'success', outputs: [{ kind: 'audio', url: 'song.mp3', priority: 10, mergeable: false }] }; } }],
    ]),
  });
  const plan = {
    planId: 'music-with-narration', requestId: 'r', goal: '写歌',
    understanding: { goal: '写歌', desiredOutcome: 'generate', constraints: [], missingInformation: [], confidence: 1 },
    steps: [
      { id: 'text', capability: 'chat.reply', args: { prompt: '写歌词' } },
      { id: 'music', capability: 'audio.music.generate', args: { request: '写歌' } },
    ],
    budget: { maxSteps: 2 }, needsClarification: false,
    confidence: 1, source: 'model',
  };
  const result = await enforcer.handle({ text: '写一首歌', chatType: 'private', userId: '1', plan });
  assert.equal(result.handled, true);
  assert.equal(result.result.text, undefined);
  assert.deepEqual(result.result.audio, ['song.mp3']);
  assert.deepEqual(allReplyPlanOutputs(result.result.replyPlan).map((output) => output.kind), ['audio']);
});
test('orchestration: sendLyricsWithMusic forwards actual Suno lyrics and keeps audio', async () => {
  const cfg = createDefaultConfig();
  cfg.orchestration.enabled = true;
  cfg.orchestration.mode = 'enforce';
  cfg.orchestration.suno.enabled = true;
  cfg.orchestration.suno.sendLyricsWithMusic = true;
  cfg.orchestration.externalProviders = { enabled: false, allowlist: ['suno-official'] };
  cfg.orchestration.reply.maxMessages = 3;
  cfg.orchestration.reply.maxResultItems = 20;
  const enforcer = new OrchestrationEnforcer({
    getConfig: () => cfg,
    app: { sessions: { clear() {} }, engine: {}, handle: async () => ({}) },
    client: { async chat() { throw new Error('should not call model'); } },
    handlers: new Map([['audio.music.generate', { async execute({ step }) {
      return { jobId: 'music', stepId: step.id, status: 'success', outputs: [{ kind: 'audio', url: 'song.mp3', priority: 10, mergeable: false, meta: { title: '真实歌名', lyrics: '第一句真实歌词\n第二句真实歌词' } }] };
    } }]]),
  });
  const plan = {
    planId: 'music-with-lyrics', requestId: 'r', goal: '写歌',
    understanding: { goal: '写歌', desiredOutcome: 'generate', constraints: [], missingInformation: [], confidence: 1 },
    steps: [{ id: 'music', capability: 'audio.music.generate', args: { request: '写歌' } }],
    budget: { maxSteps: 1 }, needsClarification: false,
    confidence: 1, source: 'model',
  };
  const result = await enforcer.handle({ text: '写一首歌', chatType: 'private', userId: '1', plan });
  assert.equal(result.handled, true);
  const outputs = allReplyPlanOutputs(result.result.replyPlan);
  const lyrics = outputs.find((output) => output.kind === 'text');
  const audio = outputs.find((output) => output.kind === 'audio');
  assert.ok(lyrics);
  assert.ok(audio);
  assert.match(lyrics.text, /真实歌名/);
  assert.match(lyrics.text, /第一句真实歌词/);
  assert.equal(lyrics.meta.skipTts, true);
  const forwardGroup = result.result.replyPlan.groups.find((group) => group.outputs.some((output) => output.kind === 'text'));
  assert.ok(forwardGroup);
  assert.notEqual(forwardGroup.mode, 'direct');
});

test('legacy chat.reply bypasses auto intent routing on internal prompt text', async () => {
  let autoHandleCalls = 0;
  let explicitKind = null;
  let explicitPrompt = null;
  const handler = new ModelCapabilityHandler({
    async handle() { autoHandleCalls += 1; return { kind: 'image.generate', handled: true, images: ['wrong.png'] }; },
    engine: {
      async handleExplicit(kind, _input, params) {
        explicitKind = kind;
        explicitPrompt = params.prompt;
        return { kind: 'chat', handled: true, text: '我是 Miobot。', decision: { kind: 'chat', source: 'signal', confidence: 1, reason: 'explicit-command', params: { prompt: params.prompt, tokens: [] }, usedPlanner: false } };
      },
    },
    sessions: { clear() {} },
  }, 'chat.reply');
  const result = await handler.execute({
    plan: { planId: 'chat-plan' },
    step: { id: 'chat', capability: 'chat.reply', args: { prompt: '用户问你是谁，请介绍自己并说明可以生成图片和音乐。' } },
    request: { text: '你是谁啊', chat: { type: 'private', userId: '1' }, user: { qq: '1', role: 'user' }, attachments: [] },
  });
  assert.equal(autoHandleCalls, 0);
  assert.equal(explicitKind, 'chat');
  assert.match(explicitPrompt, /生成图片/);
  assert.equal(result.status, 'success');
  assert.equal(result.outputs[0].text, '我是 Miobot。');
});

test('reply plan T0.7: 超长文本拆块 + 保底首段直发，转发失败不丢核心内容', () => {
  const longText = ('第一段内容。'.repeat(120)) + '\n' + ('第二段内容。'.repeat(120)) + '\n' + ('第三段内容。'.repeat(120));
  const outputs = [
    { kind: 'text', text: longText, priority: 10, mergeable: true },
    { kind: 'image', url: 'https://x/1.png', priority: 5, mergeable: true },
  ];
  const plan = buildReplyPlan(outputs, { maxMessages: 3, textMaxChars: 1800, textFallback: 'always' });
  const first = plan.groups[0];
  assert.equal(first.mode, 'direct');
  assert.equal(first.outputs[0].kind, 'text');
  assert.ok(first.outputs[0].text.length <= 1800);
  assert.equal(first.outputs[0].meta.leadText, true);
  const forward = plan.groups.find((group) => group.mode !== 'direct');
  assert.ok(forward);
  for (const output of [first.outputs[0], ...forward.outputs.filter((item) => item.kind === 'text')]) {
    assert.ok(output.text.length <= 1800, '所有文本块都必须 ≤ textMaxChars');
  }
  assert.ok(forward.outputs.some((item) => item.kind === 'image'));
});

test('reply plan T0.7: 单条短文本保持原行为，不额外剥离直发', () => {
  const plan = buildReplyPlan([{ kind: 'text', text: '短回复', priority: 10, mergeable: true }], { maxMessages: 3, textMaxChars: 1800, textFallback: 'always' });
  assert.equal(plan.groups.length, 1);
  assert.notEqual(plan.groups[0].mode, 'direct');
});

test('reply plan T0.7: textFallback=off 时不做首段直发剥离', () => {
  const outputs = [
    { kind: 'text', text: '摘要内容', priority: 10, mergeable: true },
    { kind: 'image', url: 'https://x/1.png', priority: 5, mergeable: true },
  ];
  const plan = buildReplyPlan(outputs, { maxMessages: 3, textFallback: 'off' });
  assert.ok(plan.groups.every((group) => group.mode !== 'direct'));
});

test('reply plan T0.7: overflowPolicy=forward 超预算内容进多个转发组，不结构性丢弃', () => {
  const images = Array.from({ length: 45 }, (_, i) => ({ kind: 'image', url: 'https://x/' + i + '.png', priority: 1, mergeable: true }));
  const plan = buildReplyPlan(images, { maxMessages: 3, maxResultItems: 20, nestedMaxNodes: 20, overflowPolicy: 'forward' });
  assert.equal(plan.truncated.length, 0);
  const forwardGroups = plan.groups.filter((group) => group.mode !== 'direct');
  assert.equal(forwardGroups.length, 3);
  const total = forwardGroups.reduce((sum, group) => sum + group.outputs.length, 0);
  assert.equal(total, 45);
});

test('reply plan T0.7: 确定性任务摘要覆盖成功/失败/跳过步骤', () => {
  const summary = buildDeterministicPlanSummary(
    { steps: [
      { id: 's1', capability: 'web.search' },
      { id: 's2', capability: 'image.generate' },
      { id: 's3', capability: 'tts.speak' },
    ] },
    { s1: { status: 'success' }, s2: { status: 'failed' }, s3: { status: 'skipped' } },
    (id) => ({ 'web.search': '网页搜索', 'image.generate': '图片生成', 'tts.speak': '语音合成' })[id] || id,
  );
  assert.match(summary.text, /网页搜索 ✓/);
  assert.match(summary.text, /图片生成 ✗/);
  assert.match(summary.text, /语音合成 ∅/);
  assert.equal(summary.kind, 'text');
});

test('orchestration T0.1: 同会话并发请求串行化，能力不被并发重入双执行', async () => {
  const cfg = createDefaultConfig();
  cfg.orchestration.enabled = true;
  cfg.orchestration.mode = 'enforce';
  cfg.orchestration.planner.nodeIndex = 1;
  cfg.orchestration.planner.model = 'planner-test';
  const fakeApp = {
    handle: async () => ({ kind: 'chat', handled: true, text: 'chat', decision: { kind: 'chat', source: 'fallback', confidence: 1, reason: '', params: { prompt: '', tokens: [] }, usedPlanner: false } }),
    engine: { handleExplicit: async () => null },
    sessions: { clear() {} },
    registry: () => ({}),
    client: {},
  };
  const fakeClient = {
    async chat() {
      return { text: JSON.stringify({ planId: 'p1', requestId: 'r1', goal: 'generate', steps: [{ id: 's1', capability: 'image.generate', args: { prompt: 'cat' } }], confidence: 0.9 }) };
    },
  };
  let active = 0;
  let maxActive = 0;
  let calls = 0;
  const handler = {
    async execute() {
      calls += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 30));
      active -= 1;
      return { jobId: 'j1', stepId: 's1', status: 'success', outputs: [{ kind: 'image', url: 'data:image/png;base64,AA' }] };
    },
  };
  const enforcer = new OrchestrationEnforcer({ getConfig: () => cfg, app: fakeApp, client: fakeClient, handlers: new Map([['image.generate', handler]]) });
  const [r1, r2] = await Promise.all([
    enforcer.handle({ text: '画一只猫', chatType: 'private', userId: '9' , plan: {"planId":"p1","requestId":"r1","goal":"generate","steps":[{"id":"s1","capability":"image.generate","args":{"prompt":"cat"}}],"confidence":0.9,"budget":{"maxSteps":1},"needsClarification":false,"source":"command"} }),
    enforcer.handle({ text: '再画一只狗', chatType: 'private', userId: '9' , plan: {"planId":"p1","requestId":"r1","goal":"generate","steps":[{"id":"s1","capability":"image.generate","args":{"prompt":"cat"}}],"confidence":0.9,"budget":{"maxSteps":1},"needsClarification":false,"source":"command"} }),
  ]);
  assert.equal(maxActive, 1, '同会话两个请求必须串行执行，不得并发 dispatch 同一能力');
  assert.equal(calls, 2, '两个独立请求各执行一次（顺序执行而非合并）');
  assert.equal(r1.handled, true);
  assert.equal(r2.handled, true);
});

test('orchestration T0.2: dispatcher 执行前统一过限流闸，限流触发为不可重试失败且不执行 handler', async () => {
  const registry = new CapabilityRegistry();
  registry.replaceAll([{ id: 'image.generate', version: '1.0.0', name: '图片生成', provider: 'test', enabled: true, effect: 'generate', riskLevel: 'medium', inputSchema: { type: 'object', properties: { prompt: { type: 'string' } }, additionalProperties: true } }]);
  const acquireCalls = [];
  let releases = 0;
  let handlerCalls = 0;
  let gateShouldThrow = false;
  const gate = {
    async acquire(ctx) {
      acquireCalls.push(ctx);
      if (gateShouldThrow) throw new Error('操作太快');
      return () => { releases += 1; };
    },
  };
  const dispatcher = new CapabilityDispatcher(registry, createDefaultPermissionPolicy(), gate);
  dispatcher.registerHandler('image.generate', {
    async execute() {
      handlerCalls += 1;
      return { jobId: 'j', stepId: 's1', status: 'success', outputs: [{ kind: 'image', url: 'data:image/png;base64,AA' }] };
    },
  });
  const request = { requestId: 'r1', chat: { type: 'group', groupId: '100', userId: 'u1' }, user: { qq: 'u1', role: 'user' }, text: '画猫' };
  const plan = { planId: 'p1', requestId: 'r1', goal: 'g', steps: [{ id: 's1', capability: 'image.generate', args: { prompt: 'cat' } }] };
  const ok = await dispatcher.dispatch(request, plan, plan.steps[0]);
  assert.equal(ok.result.status, 'success');
  assert.equal(handlerCalls, 1);
  assert.equal(releases, 1);
  assert.equal(acquireCalls[0].featureId, 'image.generate');
  assert.equal(acquireCalls[0].userId, 'u1');
  gateShouldThrow = true;
  const limited = await dispatcher.dispatch(request, plan, plan.steps[0]);
  assert.equal(limited.result.status, 'failed');
  assert.equal(limited.result.error, 'feature_rate_limited:image.generate');
  assert.equal(limited.result.retryable, false);
  assert.equal(handlerCalls, 1, '限流触发后 handler 不得执行');
});

test('orchestration T1.1: renderStepReferences 递归渲染与缺失收集', () => {
  const deps = {
    s1: { jobId: 'j', stepId: 's1', status: 'success', outputs: [{ kind: 'text', text: '宁波今天多云 22 度' }, { kind: 'image', url: 'https://x/1.png' }] },
  };
  const rendered = renderStepReferences({
    prompt: '根据 {{steps.s1.outputs[0].text}} 写成文案',
    image: '{{steps.s1.outputs[1].url}}',
    list: ['{{steps.s1.outputs[0].text}}', 'plain'],
    keep: 42,
  }, deps);
  assert.equal(rendered.missing.length, 0);
  assert.match(rendered.value.prompt, /根据 宁波今天多云 22 度 写成文案/);
  assert.equal(rendered.value.image, 'https://x/1.png');
  assert.equal(rendered.value.list[0], '宁波今天多云 22 度');
  assert.equal(rendered.value.keep, 42);
  const broken = renderStepReferences({ prompt: '{{steps.sX.outputs[0].text}} 续写' }, deps);
  assert.equal(broken.missing.length, 1);
  assert.match(broken.missing[0], /steps\.sX\.outputs\[0\]\.text/);
});

test('orchestration T1.1: dispatcher 渲染依赖输出引用，缺失时 needs_input 且不执行 handler', async () => {
  const registry = new CapabilityRegistry();
  registry.replaceAll([
    { id: 'web.search', version: '1.0.0', name: '网页搜索', provider: 'search', enabled: true, effect: 'retrieve', riskLevel: 'low', outputKinds: ['text'], inputSchema: { type: 'object', properties: { query: { type: 'string' } }, additionalProperties: true } },
    { id: 'chat.reply', version: '1.0.0', name: '自然语言对话', provider: 'model', enabled: true, effect: 'answer', riskLevel: 'low', mergeable: true, outputKinds: ['text'], inputSchema: { type: 'object', properties: { prompt: { type: 'string' } }, additionalProperties: true } },
  ]);
  let chatPrompt = '';
  let chatCalls = 0;
  const dispatcher = new CapabilityDispatcher(registry, createDefaultPermissionPolicy());
  dispatcher.registerHandler('web.search', {
    async execute() {
      return { jobId: 'j', stepId: 's1', status: 'success', outputs: [{ kind: 'text', text: '搜索结果：台风路径预报' }] };
    },
  });
  dispatcher.registerHandler('chat.reply', {
    async execute(invocation) {
      chatCalls += 1;
      chatPrompt = String(invocation.step.args.prompt || '');
      return { jobId: 'j', stepId: 's2', status: 'success', outputs: [{ kind: 'text', text: '写好的文案' }] };
    },
  });
  const request = { requestId: 'r1', chat: { type: 'private', userId: 'u1' }, user: { qq: 'u1', role: 'user' }, text: '搜台风然后写成文案' };
  const plan = { planId: 'p1', requestId: 'r1', goal: 'g', steps: [
    { id: 's1', capability: 'web.search', args: { query: '台风' } },
    { id: 's2', capability: 'chat.reply', args: { prompt: '把 {{steps.s1.outputs[0].text}} 改写成一段朋友圈文案' }, dependsOn: ['s1'] },
  ] };
  // 先执行 s1，再把结果作为依赖传给 s2 —— 引用被渲染成真实文本。
  const s1 = await dispatcher.dispatch(request, plan, plan.steps[0]);
  const s2 = await dispatcher.dispatch(request, plan, plan.steps[1], { s1: s1.result });
  assert.equal(s2.result.status, 'success');
  assert.equal(chatCalls, 1);
  assert.match(chatPrompt, /搜索结果：台风路径预报/);
  // 引用不存在的步骤：needs_input 结构化事实，handler 不执行。
  const missing = await dispatcher.dispatch(request, plan, plan.steps[1], {});
  assert.equal(missing.result.status, 'needs_input');
  const issues = missing.result.diagnostics.validationIssues;
  assert.equal(issues[0].code, 'missing_step_reference');
  assert.equal(chatCalls, 1);
});

test('orchestration C2: PendingJobStore.move 迁移键并应用补丁，listActive 覆盖 job: 键', () => {
  const now = new Date().toISOString();
  const store = new PendingJobStore();
  store.set({
    key: 'private:9', originalText: '生成视频', question: '', attempts: 0,
    createdAt: now, updatedAt: now, expiresAt: new Date(Date.now() + 600000).toISOString(),
    schemaVersion: 2,
  });
  const moved = store.move('private:9', 'job:job_move_1', { status: 'waiting_approval' });
  assert.equal(moved?.key, 'job:job_move_1');
  assert.equal(moved?.status, 'waiting_approval');
  assert.equal(store.get('private:9'), undefined, '旧会话键应已释放');
  assert.equal(store.get('job:job_move_1')?.status, 'waiting_approval');
  assert.ok(store.listActive().some((job) => job.key === 'job:job_move_1'), 'listActive 必须覆盖 job: 键记录');
  assert.equal(store.move('private:not-exist', 'job:x'), undefined, '不存在的键返回 undefined');
});

test('orchestration C2: 审批等待释放会话闸——新消息即时应答，审批通过后原任务续跑', async () => {
  const cfg = createDefaultConfig();
  cfg.orchestration.enabled = true;
  cfg.orchestration.mode = 'enforce';
  cfg.orchestration.planner.nodeIndex = 1;
  cfg.orchestration.planner.model = 'planner-test';
  cfg.orchestration.approval.enabled = true;
  cfg.orchestration.approval.adminQqIds = ['900', '901'];
  const fakeApp = {
    handle: async () => ({ kind: 'chat', handled: true, text: '今天晴天', decision: { kind: 'chat', source: 'fallback', confidence: 1, reason: '', params: { prompt: '', tokens: [] }, usedPlanner: false } }),
    engine: { handleExplicit: async () => null },
    sessions: { clear() {} },
    registry: () => ({}),
    client: {},
  };
  let plannerCalls = 0;
  const fakeClient = {
    async chat() {
      plannerCalls += 1;
      if (plannerCalls === 1) {
        return { text: JSON.stringify({ planId: 'p1', requestId: 'r1', goal: 'generate', steps: [{ id: 's1', capability: 'video.generate', args: { prompt: 'cat video' } }], confidence: 0.9 }) };
      }
      return { text: JSON.stringify({ planId: 'p2', requestId: 'r2', goal: 'answer', steps: [{ id: 's1', capability: 'chat.reply', args: { prompt: '今天天气怎么样' } }], confidence: 0.9 }) };
    },
  };
  let handlerCalls = 0;
  const handler = {
    async execute() {
      handlerCalls += 1;
      return { jobId: 'j1', stepId: 's1', status: 'success', outputs: [{ kind: 'video', url: 'data:video/mp4;base64,AA' }] };
    },
  };
  const pendingJobs = new PendingJobStore();
  const approvalRuntime = new ApprovalRuntime({
    adminQqIds: () => ['900', '901'],
    allowGroupReply: () => true,
    allowedGroupIds: () => [],
    sendPrivate: async () => ({ success: true }),
    sendGroup: async () => ({ success: true }),
  });
  const enforcer = new OrchestrationEnforcer({
    getConfig: () => cfg, app: fakeApp, client: fakeClient,
    handlers: new Map([['video.generate', handler]]),
    approvalRuntime, pendingJobs,
  });
  // 请求者是管理员 901：默认策略对 admin 的高风险动作是 ask_admin（user 是 deny），审批人 900 与请求者分离
  const first = enforcer.handle({ text: '生成一个视频', chatType: 'private', userId: '900' , plan: {"planId":"p1","requestId":"r1","goal":"generate","steps":[{"id":"s1","capability":"video.generate","args":{"prompt":"cat video"}}],"confidence":0.9,"budget":{"maxSteps":1},"needsClarification":false,"source":"command"} });
  await new Promise((resolve) => setTimeout(resolve, 80));
  const pendingApproval = approvalRuntime.getBroker().list('pending')[0];
  assert.ok(pendingApproval, '高风险视频步骤应已创建审批请求');
  const waitingJob = pendingJobs.listActive().find((job) => job.status === 'waiting_approval');
  assert.ok(waitingJob, '等待审批的任务应有持久化记录');
  assert.ok(waitingJob.key.startsWith('job:'), '等待审批记录应挪到 job: 键');
  assert.equal(pendingJobs.get('private:901'), undefined, '会话键应已释放，新消息不被排队');
  // 同会话新消息在审批等待期必须立即应答（C2 解锁验收）
  const second = await Promise.race([
    enforcer.handle({ text: '今天天气怎么样', chatType: 'private', userId: '901' , plan: {"planId":"c2-immediate","requestId":"ignored","goal":"immediate-reply","steps":[{"id":"r1","capability":"chat.reply","args":{"prompt":"今天天气怎么样"}}],"budget":{"maxSteps":1},"needsClarification":false,"confidence":1,"source":"command"} }),
    new Promise((_, reject) => setTimeout(() => reject(new Error('C2 回归：等待期新消息仍被审批闸阻塞')), 3000)),
  ]);
  assert.equal(second.handled, true, '等待期新消息应正常处理');
  assert.equal(handlerCalls, 0, '新消息不应执行原视频任务的能力');
  const stillWaiting = pendingJobs.listActive().find((job) => job.status === 'waiting_approval');
  assert.ok(stillWaiting && stillWaiting.key.startsWith('job:'), '原任务 job: 记录不应被新请求覆盖');
  approvalRuntime.decideFromPanel(pendingApproval.code, 'approve');
  const firstResult = await Promise.race([
    first,
    new Promise((_, reject) => setTimeout(() => reject(new Error('C2 回归：审批通过后原任务未续跑')), 3000)),
  ]);
  assert.equal(firstResult.handled, true);
  assert.equal(handlerCalls, 1, '审批通过后原任务能力恰好执行一次');
  const leftovers = pendingJobs.listActive().filter((job) => job.status === 'waiting_approval' || job.status === 'running');
  assert.equal(leftovers.length, 0, '任务完成后记录应清理');
});

test('orchestration C2: job: 键的等待审批记录经恢复流程挪回会话键续跑', async () => {
  const now = new Date().toISOString();
  const store = new PendingJobStore();
  store.set({
    key: 'job:job_recovery_1',
    originalText: '生成视频', question: '', attempts: 0,
    createdAt: now, updatedAt: now, expiresAt: new Date(Date.now() + 600000).toISOString(),
    schemaVersion: 2, jobId: 'job_recovery_1', requestId: 'req_1',
    status: 'waiting_approval',
    originalRequest: { requestId: 'req_1', chat: { type: 'private', userId: '9' }, user: { qq: '9', role: 'user' }, text: '生成视频' },
    approvalId: 'appr_1',
  });
  const runtime = new ApprovalRuntime({
    adminQqIds: () => ['900'],
    allowGroupReply: () => true,
    allowedGroupIds: () => [],
    sendPrivate: async () => ({ success: true }),
    sendGroup: async () => ({ success: true }),
  });
  let resumed = null;
  const service = new JobRecoveryService({ jobs: store, approvals: runtime, resume: async (job) => { resumed = job; } });
  service.onDecision({ approvalId: 'appr_1', status: 'approved' });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.ok(resumed, '恢复回调应被调用');
  assert.equal(resumed.key, 'private:9', '恢复前记录应挪回会话键（合成消息按会话键查找）');
  assert.equal(store.get('job:job_recovery_1'), undefined, 'job: 键应已释放');
  assert.ok(store.get('private:9'), '会话键应有等待审批记录');
});

test('orchestration T2.8: 崩溃恢复对账——远端已成功则补投递，不重放', async () => {
  const cfg = createDefaultConfig();
  cfg.orchestration.enabled = true;
  cfg.orchestration.mode = 'enforce';
  const fakeApp = {
    handle: async () => ({ kind: 'chat', handled: true, text: 'chat', decision: { kind: 'chat', source: 'fallback', confidence: 1, reason: '', params: { prompt: '', tokens: [] }, usedPlanner: false } }),
    engine: { handleExplicit: async () => null },
    sessions: { clear() {} }, registry: () => ({}), client: {},
  };
  const fakeClient = { async chat() { throw new Error('resume 不应调用 planner'); } };
  let handlerCalls = 0;
  const handler = { async execute() { handlerCalls += 1; return { jobId: 'j1', stepId: 's1', status: 'success', outputs: [] }; } };
  const now = new Date().toISOString();
  const pendingJobs = new PendingJobStore();
  // 模拟"提交后、轮询中"崩溃：running 记录 + 已上报的 ComfyUI prompt_id，无已结算步骤
  pendingJobs.set({
    key: 'private:9', originalText: '画一只猫', question: '', attempts: 0,
    createdAt: now, updatedAt: now, expiresAt: new Date(Date.now() + 600000).toISOString(),
    schemaVersion: 2, jobId: 'job_rc_1', requestId: 'req_rc_1', status: 'running',
    originalRequest: { requestId: 'req_rc_1', chat: { type: 'private', userId: '9' }, user: { qq: '9', role: 'user' }, text: '画一只猫' },
    plan: { planId: 'p1', requestId: 'req_rc_1', goal: 'generate', steps: [{ id: 's1', capability: 'image.generate', args: { prompt: 'cat' } }], confidence: 0.9 },
    results: {}, order: ['s1'], approvedStepIds: [],
    externalTasks: { s1: { capability: 'image.generate', taskId: 'prompt-abc', reportedAt: now } },
  });
  const enforcer = new OrchestrationEnforcer({
    getConfig: () => cfg, app: fakeApp, client: fakeClient,
    handlers: new Map([['image.generate', handler]]),
    pendingJobs,
    externalTaskProbe: async ({ taskId }) => taskId === 'prompt-abc'
      ? { status: 'success', outputs: [{ kind: 'image', url: 'data:image/png;base64,RECONCILED' }] }
      : undefined,
  });
  const result = await enforcer.handle({ text: '继续', chatType: 'private', userId: '9' });
  assert.equal(handlerCalls, 0, '对账成功后不得重放能力（防双计费）');
  assert.equal(result.handled, true);
  const urls = [...(result.result?.images || []), ...((result.result?.replyPlan?.groups || []).flatMap((group) => group.outputs.map((item) => item.url)))];
  assert.ok(urls.includes('data:image/png;base64,RECONCILED'), '远端取回的图片应补投递：' + JSON.stringify(urls));
  assert.equal(pendingJobs.get('private:9'), undefined, '恢复完成后记录应清理');
});

test('orchestration T2.8: 崩溃恢复对账——远端未完成/失败维持 interrupted，不重放', async () => {
  const cfg = createDefaultConfig();
  cfg.orchestration.enabled = true;
  cfg.orchestration.mode = 'enforce';
  const fakeApp = {
    handle: async () => ({ kind: 'chat', handled: true, text: 'chat', decision: { kind: 'chat', source: 'fallback', confidence: 1, reason: '', params: { prompt: '', tokens: [] }, usedPlanner: false } }),
    engine: { handleExplicit: async () => null },
    sessions: { clear() {} }, registry: () => ({}), client: {},
  };
  const fakeClient = { async chat() { throw new Error('resume 不应调用 planner'); } };
  let handlerCalls = 0;
  const handler = { async execute() { handlerCalls += 1; return { jobId: 'j1', stepId: 's1', status: 'success', outputs: [] }; } };
  const now = new Date().toISOString();
  const pendingJobs = new PendingJobStore();
  pendingJobs.set({
    key: 'private:9', originalText: '画一只猫', question: '', attempts: 0,
    createdAt: now, updatedAt: now, expiresAt: new Date(Date.now() + 600000).toISOString(),
    schemaVersion: 2, jobId: 'job_rc_2', requestId: 'req_rc_2', status: 'running',
    originalRequest: { requestId: 'req_rc_2', chat: { type: 'private', userId: '9' }, user: { qq: '9', role: 'user' }, text: '画一只猫' },
    plan: { planId: 'p1', requestId: 'req_rc_2', goal: 'generate', steps: [{ id: 's1', capability: 'image.generate', args: { prompt: 'cat' } }], confidence: 0.9 },
    results: {}, order: ['s1'], approvedStepIds: [],
    externalTasks: { s1: { capability: 'image.generate', taskId: 'prompt-still-running', reportedAt: now } },
  });
  const enforcer = new OrchestrationEnforcer({
    getConfig: () => cfg, app: fakeApp, client: fakeClient,
    handlers: new Map([['image.generate', handler]]),
    pendingJobs,
    externalTaskProbe: async () => ({ status: 'running' }),
  });
  const result = await enforcer.handle({ text: '继续', chatType: 'private', userId: '9' });
  assert.equal(handlerCalls, 0, '远端未完成时同样不得重放（防双计费）');
  assert.equal(result.handled, true);
  assert.ok(result.problem, '维持 interrupted 应带 problem 上报：' + JSON.stringify(result.problem || null));
});

test('orchestration T2.8: handler 提交外部任务后 taskId 立即落盘进 Job 记录', async () => {
  const cfg = createDefaultConfig();
  cfg.orchestration.enabled = true;
  cfg.orchestration.mode = 'enforce';
  cfg.orchestration.planner.nodeIndex = 1;
  cfg.orchestration.planner.model = 'planner-test';
  const fakeApp = {
    handle: async () => ({ kind: 'chat', handled: true, text: 'chat', decision: { kind: 'chat', source: 'fallback', confidence: 1, reason: '', params: { prompt: '', tokens: [] }, usedPlanner: false } }),
    engine: { handleExplicit: async () => null },
    sessions: { clear() {} }, registry: () => ({}), client: {},
  };
  const fakeClient = {
    async chat() {
      return { text: JSON.stringify({ planId: 'p1', requestId: 'r1', goal: 'generate', steps: [{ id: 's1', capability: 'image.generate', args: { prompt: 'cat' } }], confidence: 0.9 }) };
    },
  };
  const handler = {
    async execute(invocation) {
      invocation.reportExternalTask?.('task-pipe-9');
      await new Promise((resolve) => setTimeout(resolve, 120));
      return { jobId: 'j1', stepId: 's1', status: 'success', outputs: [{ kind: 'image', url: 'data:image/png;base64,CC' }] };
    },
  };
  const pendingJobs = new PendingJobStore();
  const enforcer = new OrchestrationEnforcer({
    getConfig: () => cfg, app: fakeApp, client: fakeClient,
    handlers: new Map([['image.generate', handler]]),
    pendingJobs,
  });
  const running = enforcer.handle({ text: '画一只猫', chatType: 'private', userId: '9' , plan: {"planId":"p1","requestId":"r1","goal":"generate","steps":[{"id":"s1","capability":"image.generate","args":{"prompt":"cat"}}],"confidence":0.9,"budget":{"maxSteps":1},"needsClarification":false,"source":"command"} });
  let reported = null;
  for (let i = 0; i < 40 && !reported; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    const record = pendingJobs.get('private:9');
    reported = record?.externalTasks?.s1 || null;
  }
  assert.equal(reported?.taskId, 'task-pipe-9', '提交后 taskId 应立即落盘（不等轮询完成）');
  assert.equal(reported?.capability, 'image.generate');
  const result = await running;
  assert.equal(result.handled, true);
  assert.equal(pendingJobs.get('private:9'), undefined, '完成后记录清理');
});

test('orchestration T3.6: 每条 trace 附带模型用量快照（2026-11-06 清理后命令链零模型调用）', async () => {
  const cfg = createDefaultConfig();
  cfg.orchestration.enabled = true;
  cfg.orchestration.mode = 'enforce';
  cfg.orchestration.planner.nodeIndex = 1;
  cfg.orchestration.planner.model = 'planner-test';
  const fakeApp = {
    handle: async () => ({ kind: 'chat', handled: true, text: 'chat', decision: { kind: 'chat', source: 'fallback', confidence: 1, reason: '', params: { prompt: '', tokens: [] }, usedPlanner: false } }),
    engine: { handleExplicit: async () => ({ kind: 'image.generate', handled: true, images: ['data:image/png;base64,AA'], decision: { kind: 'image.generate', source: 'signal', confidence: 1, reason: '', params: { prompt: 'cat', tokens: [] }, usedPlanner: false } }) },
    sessions: { clear() {} }, registry: () => ({}), client: {},
  };
  const fakeClient = {
    async chat() {
      return { text: JSON.stringify({ planId: 'p1', requestId: 'r1', goal: 'generate', steps: [{ id: 's1', capability: 'image.generate', args: { prompt: 'cat' } }], confidence: 0.9 }), usage: { promptTokens: 120, completionTokens: 60, totalTokens: 180, cost: 0.015 } };
    },
  };
  const traces = [];
  const enforcer = new OrchestrationEnforcer({
    getConfig: () => cfg, app: fakeApp, client: fakeClient,
    trace: (t) => traces.push(t),
  });
  const result = await enforcer.handle({ text: '画一只猫', chatType: 'private', userId: '1' , plan: {"planId":"p1","requestId":"r1","goal":"generate","steps":[{"id":"s1","capability":"image.generate","args":{"prompt":"cat"}}],"confidence":0.9,"budget":{"maxSteps":1},"needsClarification":false,"source":"command"} });
  assert.equal(result.handled, true);
  const replyTrace = traces.filter((t) => t.stage === 'reply').pop();
  assert.ok(replyTrace?.data?.usage, '最终 reply trace 应带 usage 快照');
  // 2026-11-06 清理：自然语言规划分支删除后，精确命令链零模型调用（确定性 plan）。
  assert.equal(replyTrace.data.usage.modelCalls, 0, '确定性命令链不应有模型调用');
  assert.equal(replyTrace.data.usage.totalTokens, 0);
  assert.equal(replyTrace.data.usage.cost, 0);
});

test('orchestration T3.6 span: request→plan→execute→reply 全链同 requestId，execute 级 trace 存在', async () => {
  const cfg = createDefaultConfig();
  cfg.orchestration.enabled = true;
  cfg.orchestration.mode = 'enforce';
  cfg.orchestration.planner.nodeIndex = 1;
  cfg.orchestration.planner.model = 'planner-test';
  const fakeApp = {
    handle: async () => ({ kind: 'chat', handled: true, text: 'chat', decision: { kind: 'chat', source: 'fallback', confidence: 1, reason: '', params: { prompt: '', tokens: [] }, usedPlanner: false } }),
    engine: { handleExplicit: async () => null },
    sessions: { clear() {} }, registry: () => ({}), client: {},
  };
  const fakeClient = {
    async chat() {
      return { text: JSON.stringify({ planId: 'p-span-1', requestId: 'r-span', goal: 'answer', steps: [
        { id: 's1', capability: 'chat.reply', args: { prompt: '搜索猫的资料' } },
        { id: 's2', capability: 'chat.reply', args: { prompt: '总结' }, dependsOn: ['s1'] },
      ], confidence: 0.9 }) };
    },
  };
  const handler = {
    async execute(invocation) {
      return { jobId: 'j', stepId: invocation.step.id, status: 'success', outputs: [{ kind: 'text', text: 'out-' + invocation.step.id }] };
    },
  };
  const traces = [];
  const enforcer = new OrchestrationEnforcer({
    getConfig: () => cfg, app: fakeApp, client: fakeClient,
    handlers: new Map([['chat.reply', handler]]),
    trace: (t) => traces.push(t),
  });
  const result = await enforcer.handle({ text: '搜索猫的资料并总结', chatType: 'private', userId: '1' , plan: {"planId":"p-span-1","requestId":"r-span","goal":"answer","steps":[{"id":"s1","capability":"chat.reply","args":{"prompt":"搜索猫的资料"}},{"id":"s2","capability":"chat.reply","args":{"prompt":"总结"},"dependsOn":["s1"]}],"confidence":0.9,"budget":{"maxSteps":2},"needsClarification":false,"source":"command"} });
  assert.equal(result.handled, true);
  const requestIds = new Set(traces.map((t) => t.requestId));
  assert.equal(requestIds.size, 1, '全部 trace 必须同 requestId 串联');
  const stages = new Set(traces.map((t) => t.stage));
  assert.ok(stages.has('request') && stages.has('plan') && stages.has('execute') && stages.has('reply'), '阶段覆盖: ' + [...stages].join(','));
  const executeTraces = traces.filter((t) => t.stage === 'execute');
  assert.ok(executeTraces.length >= 2, '两步计划应有步骤级 checkpoint trace');
  const last = executeTraces[executeTraces.length - 1].data;
  assert.equal(last?.total, 2);
  assert.ok(Number(last?.completed) >= 1);
  const withPlanId = traces.filter((t) => t.planId === 'p-span-1');
  assert.ok(withPlanId.length >= 1, 'execute/reply 级 trace 应带 planId');
});

test('orchestration T3.3 iterate: 失败步骤回炉局部重规划后重跑成功', async () => {
  const cfg = createDefaultConfig();
  cfg.orchestration.enabled = true;
  cfg.orchestration.mode = 'enforce';
  cfg.orchestration.planner.nodeIndex = 1;
  cfg.orchestration.planner.model = 'planner-test';
  cfg.orchestration.execution.maxModelRounds = 10;
  const fakeApp = {
    handle: async () => ({ kind: 'chat', handled: true, text: 'chat', decision: { kind: 'chat', source: 'fallback', confidence: 1, reason: '', params: { prompt: '', tokens: [] }, usedPlanner: false } }),
    engine: { handleExplicit: async () => null },
    sessions: { clear() {} }, registry: () => ({}), client: {},
  };
  let chatCalls = 0;
  const fakeClient = {
    async chat() {
      chatCalls += 1;
      // 2026-11-06 清理：自然语言规划已删，plan 由测试直接注入；
      // 第一次 chat 调用即 iterate 修复——直接返回修复计划。
      return { text: JSON.stringify({ planId: 'p2', requestId: 'r1', goal: 'answer', steps: [{ id: 's1', capability: 'chat.reply', args: { prompt: '改写后的查询' }, iterate: true }], confidence: 0.9 }) };
    },
  };
  const calls = [];
  const handler = {
    async execute(invocation) {
      calls.push(String(invocation.step.args.prompt || ''));
      if (String(invocation.step.args.prompt || '').includes('改写后')) {
        return { jobId: 'j', stepId: invocation.step.id, status: 'success', outputs: [{ kind: 'text', text: '命中结果' }] };
      }
      return { jobId: 'j', stepId: invocation.step.id, status: 'failed', outputs: [], error: 'search_empty', diagnostics: { provider: 'test' } };
    },
  };
  const traces = [];
  const enforcer = new OrchestrationEnforcer({
    getConfig: () => cfg, app: fakeApp, client: fakeClient,
    handlers: new Map([['chat.reply', handler]]),
    trace: (t) => traces.push(t),
  });
  const result = await enforcer.handle({ text: '查一下', chatType: 'private', userId: '1' , plan: {"planId":"p1","requestId":"r1","goal":"answer","steps":[{"id":"s1","capability":"chat.reply","args":{"prompt":"查询一"},"iterate":true}],"confidence":0.9,"budget":{"maxSteps":1},"needsClarification":false,"source":"command"} });
  assert.equal(result.handled, true);
  assert.deepEqual(calls, ['查询一', '改写后的查询'], '失败步应恰好重跑一次（用修复后的 args）');
  assert.ok(traces.some((t) => t.summary.includes('回炉局部重规划')), '应有回炉 trace');
  assert.ok(traces.some((t) => t.summary.includes('确定性围栏')), '应有围栏通过 trace');
  const text = (result.result?.text || '') + JSON.stringify(result.result?.replyPlan?.groups || []);
  assert.ok(text.includes('命中结果'), '最终应投递重跑成功的结果');
});

test('orchestration T3.3 iterate: 重规划改动上游步骤即越界拒绝，维持失败', async () => {
  const cfg = createDefaultConfig();
  cfg.orchestration.enabled = true;
  cfg.orchestration.mode = 'enforce';
  cfg.orchestration.planner.nodeIndex = 1;
  cfg.orchestration.planner.model = 'planner-test';
  cfg.orchestration.execution.maxModelRounds = 10;
  const fakeApp = {
    handle: async () => ({ kind: 'chat', handled: true, text: 'chat', decision: { kind: 'chat', source: 'fallback', confidence: 1, reason: '', params: { prompt: '', tokens: [] }, usedPlanner: false } }),
    engine: { handleExplicit: async () => null },
    sessions: { clear() {} }, registry: () => ({}), client: {},
  };
  let chatCalls = 0;
  const fakeClient = {
    async chat() {
      chatCalls += 1;
      // 2026-11-06 清理：plan 由测试注入；第一次 chat 调用即越界修复——改了上游 s1 的 args。
      return { text: JSON.stringify({ planId: 'p2', requestId: 'r1', goal: 'answer', steps: [
        { id: 's1', capability: 'chat.reply', args: { prompt: '上游被改' } },
        { id: 's2', capability: 'chat.reply', args: { prompt: '下游重写' }, dependsOn: ['s1'], iterate: true },
      ], confidence: 0.9 }) };
    },
  };
  let s1Calls = 0;
  const handler = {
    async execute(invocation) {
      if (invocation.step.id === 's1') {
        s1Calls += 1;
        return { jobId: 'j', stepId: 's1', status: 'success', outputs: [{ kind: 'text', text: '上游产出' }] };
      }
      return { jobId: 'j', stepId: 's2', status: 'failed', outputs: [], error: 'search_empty' };
    },
  };
  const traces = [];
  const enforcer = new OrchestrationEnforcer({
    getConfig: () => cfg, app: fakeApp, client: fakeClient,
    handlers: new Map([['chat.reply', handler]]),
    trace: (t) => traces.push(t),
  });
  const result = await enforcer.handle({ text: '查一下', chatType: 'private', userId: '1', plan: { planId: 'p1', requestId: 'r1', goal: 'answer', steps: [
          { id: 's1', capability: 'chat.reply', args: { prompt: '上游固定' } },
          { id: 's2', capability: 'chat.reply', args: { prompt: '下游失败' }, dependsOn: ['s1'], iterate: true },
        ], budget: { maxSteps: 2 }, needsClarification: false, confidence: 0.9, source: 'command' } });
  assert.equal(s1Calls, 1, '上游步骤不得因越界重规划被重跑');
  assert.ok(traces.some((t) => t.summary.includes('越界')), '应有越界拒绝 trace');
  assert.ok(result.problem, '越界拒绝后应维持失败并上报 problem');
});

test('orchestration T3.3 iterate: 重规划次数上限 maxReplan=2，超限后放弃', async () => {
  const cfg = createDefaultConfig();
  cfg.orchestration.enabled = true;
  cfg.orchestration.mode = 'enforce';
  cfg.orchestration.planner.nodeIndex = 1;
  cfg.orchestration.planner.model = 'planner-test';
  cfg.orchestration.execution.maxModelRounds = 20;
  const fakeApp = {
    handle: async () => ({ kind: 'chat', handled: true, text: 'chat', decision: { kind: 'chat', source: 'fallback', confidence: 1, reason: '', params: { prompt: '', tokens: [] }, usedPlanner: false } }),
    engine: { handleExplicit: async () => null },
    sessions: { clear() {} }, registry: () => ({}), client: {},
  };
  let chatCalls = 0;
  const fakeClient = {
    async chat() {
      chatCalls += 1;
      return { text: JSON.stringify({ planId: 'p' + chatCalls, requestId: 'r1', goal: 'answer', steps: [{ id: 's1', capability: 'chat.reply', args: { prompt: '查询-' + chatCalls }, iterate: true }], confidence: 0.9 }) };
    },
  };
  let handlerCalls = 0;
  const handler = {
    async execute() {
      handlerCalls += 1;
      return { jobId: 'j', stepId: 's1', status: 'failed', outputs: [], error: 'always_empty' };
    },
  };
  const traces = [];
  const enforcer = new OrchestrationEnforcer({
    getConfig: () => cfg, app: fakeApp, client: fakeClient,
    handlers: new Map([['chat.reply', handler]]),
    trace: (t) => traces.push(t),
  });
  const result = await enforcer.handle({ text: '查一下', chatType: 'private', userId: '1', plan: { planId: 'p1', requestId: 'r1', goal: 'answer', steps: [{ id: 's1', capability: 'chat.reply', args: { prompt: '查询-1' }, iterate: true }], budget: { maxSteps: 1 }, needsClarification: false, confidence: 0.9, source: 'command' } });
  const replanTraces = traces.filter((t) => t.summary.includes('回炉局部重规划'));
  assert.equal(replanTraces.length, 2, '最多重规划 2 次');
  assert.equal(handlerCalls, 3, '1 次原始执行 + 2 次重跑');
  assert.ok(result.problem, '超限后应维持失败并上报');
});

test('orchestration 事故修复: 失败摘要禁止自动 TTS（不念"任务已结束 ✗"）', () => {
  const summary = buildDeterministicPlanSummary(
    { steps: [{ id: 's1', capability: 'chat.reply' }] },
    { s1: { status: 'failed' } },
    (id) => '自然语言对话',
  );
  assert.equal(summary.meta.skipTts, true);
  assert.equal(summary.meta.disableVoice, true);
});

test('orchestration A: parseIntentPlan 捕获与忽略 directReply', () => {
  const req = { requestId: 'r', chat: { type: 'private' }, user: { qq: 'u', role: 'user' }, text: 'hi' };
  const plan = parseIntentPlan(JSON.stringify({ planId: 'p', goal: 'g', directReply: '  你好呀  ', steps: [{ id: 's1', capability: 'chat.reply', args: {} }], confidence: 0.9 }), req);
  assert.equal(plan.directReply, '你好呀');
  const noReply = parseIntentPlan(JSON.stringify({ planId: 'p', goal: 'g', steps: [{ id: 's1', capability: 'chat.reply', args: {} }], confidence: 0.9 }), req);
  assert.equal(noReply.directReply, undefined);
  const empty = parseIntentPlan(JSON.stringify({ planId: 'p', goal: 'g', directReply: '   ', steps: [{ id: 's1', capability: 'chat.reply', args: {} }], confidence: 0.9 }), req);
  assert.equal(empty.directReply, undefined, '空白字符串视为缺失');
});

test('orchestration auth: dependency values are schema-validated after reference rendering', async () => {
  const registry = new CapabilityRegistry();
  registry.register({
    id: 'ref.checked', version: '1', name: 'checked', provider: 'test', enabled: true,
    effect: 'retrieve', riskLevel: 'low',
    inputSchema: { type: 'object', properties: { query: { type: 'string', maxLength: 4 } }, required: ['query'], additionalProperties: false },
  });
  const dispatcher = new CapabilityDispatcher(registry, createDefaultPermissionPolicy());
  let calls = 0;
  dispatcher.registerHandler('ref.checked', { async execute() { calls += 1; return { status: 'success', outputs: [] }; } });
  const request = { requestId: 'r-ref-auth', chat: { type: 'private' }, user: { qq: 'u', role: 'user' }, text: 'retrieve' };
  const plan = { planId: 'p-ref-auth', requestId: request.requestId, goal: 'retrieve', steps: [{ id: 'target', capability: 'ref.checked', args: { query: '{{steps.source.outputs[0].text}}' }, dependsOn: ['source'] }] };
  const result = await dispatcher.dispatch(request, plan, plan.steps[0], {
    source: { jobId: 'j', stepId: 'source', status: 'success', outputs: [{ kind: 'text', text: 'too long' }] },
  });
  assert.equal(result.result.status, 'needs_input');
  assert.equal(result.result.diagnostics.validationIssues[0].path, '$.query');
  assert.equal(calls, 0, 'invalid rendered arguments must not reach the capability handler');
});

test('orchestration auth: revoked permission during rate-gate wait is checked again before execution', async () => {
  const registry = new CapabilityRegistry();
  registry.register({ id: 'queued.read', version: '1', name: 'queued read', provider: 'test', enabled: true, effect: 'retrieve', riskLevel: 'low' });
  let releaseGate;
  let releases = 0;
  const gate = { acquire: () => new Promise((resolve) => { releaseGate = resolve; }) };
  const dispatcher = new CapabilityDispatcher(registry, createDefaultPermissionPolicy(), gate);
  let calls = 0;
  dispatcher.registerHandler('queued.read', { async execute() { calls += 1; return { status: 'success', outputs: [] }; } });
  const request = { requestId: 'r-revoke', chat: { type: 'private' }, user: { qq: '2', role: 'user' }, text: 'read' };
  const plan = { planId: 'p-revoke', requestId: request.requestId, goal: 'read', steps: [{ id: 's', capability: 'queued.read', args: {} }] };
  const pending = dispatcher.dispatch(request, plan, plan.steps[0]);
  assert.equal(typeof releaseGate, 'function');
  dispatcher.setPermissionPolicy({ version: 'revoked-v2', rules: [{ id: 'revoke-user', scope: 'user', qq: '2', mode: 'deny', priority: 100 }] });
  releaseGate(() => { releases += 1; });
  const result = await pending;
  assert.equal(result.result.status, 'denied');
  assert.equal(result.permission.policyVersion, 'revoked-v2');
  assert.equal(calls, 0);
  assert.equal(releases, 1);
});

test('orchestration auth: reauthorization preserves literal reference text from dependency output', async () => {
  const registry = new CapabilityRegistry();
  registry.register({
    id: 'ref.queued', version: '1', name: 'queued reference', provider: 'test', enabled: true,
    effect: 'retrieve', riskLevel: 'low',
    inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false },
  });
  let releaseGate;
  const dispatcher = new CapabilityDispatcher(
    registry,
    createDefaultPermissionPolicy(),
    { acquire: () => new Promise((resolve) => { releaseGate = resolve; }) },
  );
  let observed;
  dispatcher.registerHandler('ref.queued', { async execute({ step }) {
    observed = step.args.query;
    return { status: 'success', outputs: [] };
  } });
  const request = { requestId: 'r-ref-queued', chat: { type: 'private' }, user: { qq: 'u', role: 'user' }, text: 'retrieve' };
  const plan = {
    planId: 'p-ref-queued', requestId: request.requestId, goal: 'retrieve',
    steps: [{ id: 'target', capability: 'ref.queued', args: { query: '{{steps.source.outputs[0].text}}' }, dependsOn: ['source'] }],
  };
  const literal = '{{steps.other.outputs[0].text}}';
  const pending = dispatcher.dispatch(request, plan, plan.steps[0], {
    source: { jobId: 'j', stepId: 'source', status: 'success', outputs: [{ kind: 'text', text: literal }] },
  });
  assert.equal(typeof releaseGate, 'function');
  releaseGate(() => {});
  const result = await pending;
  assert.equal(result.result.status, 'success');
  assert.equal(observed, literal, 'a literal token from an upstream result must remain data');
});

test('orchestration auth: an already-aborted dispatch never acquires a slot or invokes a handler', async () => {
  const registry = new CapabilityRegistry();
  registry.register({ id: 'cancel.read', version: '1', name: 'cancel read', provider: 'test', enabled: true, effect: 'retrieve', riskLevel: 'low' });
  let acquired = 0;
  let calls = 0;
  const dispatcher = new CapabilityDispatcher(registry, createDefaultPermissionPolicy(), { async acquire() { acquired += 1; return () => {}; } });
  dispatcher.registerHandler('cancel.read', { async execute() { calls += 1; return { status: 'success', outputs: [] }; } });
  const controller = new AbortController();
  controller.abort();
  const request = { requestId: 'r-cancel', chat: { type: 'private' }, user: { qq: '2', role: 'user' }, text: 'read' };
  const plan = { planId: 'p-cancel', requestId: request.requestId, goal: 'read', steps: [{ id: 's', capability: 'cancel.read', args: {} }] };
  const result = await dispatcher.dispatch(request, plan, plan.steps[0], {}, { signal: controller.signal });
  assert.equal(result.result.error, 'cancelled');
  assert.equal(acquired, 0);
  assert.equal(calls, 0);
});

test('orchestration retry: retryable handler failures never replay side-effect capabilities', async () => {
  const registry = new CapabilityRegistry();
  registry.register({ id: 'state.write', version: '1', name: 'write', provider: 'test', enabled: true, effect: 'mutate', sideEffects: ['modifies_state'], riskLevel: 'low', maxRetries: 3 });
  registry.register({ id: 'data.read', version: '1', name: 'read', provider: 'test', enabled: true, effect: 'retrieve', riskLevel: 'low', maxRetries: 1 });
  const dispatcher = new CapabilityDispatcher(registry, createDefaultPermissionPolicy());
  let writeCalls = 0;
  let readCalls = 0;
  dispatcher.registerHandler('state.write', { async execute() { writeCalls += 1; throw new Error('reply lost after remote write'); } });
  dispatcher.registerHandler('data.read', { async execute({ step }) { readCalls += 1; return readCalls === 1
    ? { jobId: 'j', stepId: step.id, status: 'failed', outputs: [], error: 'temporary read failure', retryable: true }
    : { jobId: 'j', stepId: step.id, status: 'success', outputs: [] }; } });
  const request = { requestId: 'r-retry', chat: { type: 'private' }, user: { qq: '2', role: 'user' }, text: 'run' };
  const writePlan = { planId: 'p-write-once', requestId: request.requestId, goal: 'write', steps: [{ id: 's', capability: 'state.write', args: {}, maxRetries: 5 }] };
  const writeResult = await executeIntentPlan(request, writePlan, { dispatcher });
  assert.equal(writeResult.results.s.status, 'failed');
  assert.equal(writeResult.results.s.diagnostics.retrySuppressed, 'capability_may_have_side_effects');
  assert.equal(writeCalls, 1);

  const readPlan = { planId: 'p-read-retry', requestId: request.requestId, goal: 'read', steps: [{ id: 's', capability: 'data.read', args: {} }] };
  const readResult = await executeIntentPlan(request, readPlan, { dispatcher });
  assert.equal(readResult.results.s.status, 'success');
  assert.equal(readCalls, 2, 'declared read-only work may still use its retry budget');
});

test('orchestration review: queued dispatch observes capability, schema, approval and handler changes', async (t) => {
  for (const change of ['disabled', 'removed', 'schema', 'approval', 'handler removed', 'handler replaced']) {
    await t.test(change, async () => {
      const registry = new CapabilityRegistry();
      const descriptor = {
        id: 'queued.change', version: '1', name: 'change', provider: 'test', enabled: true,
        effect: 'retrieve', riskLevel: 'low',
        inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
      };
      registry.register(descriptor);
      let openGate;
      let releases = 0;
      const dispatcher = new CapabilityDispatcher(registry, createDefaultPermissionPolicy(), {
        acquire: () => new Promise((resolve) => { openGate = resolve; }),
      });
      const executed = [];
      dispatcher.registerHandler(descriptor.id, { async execute() {
        executed.push('original');
        return { status: 'success', outputs: [] };
      } });
      const request = { requestId: 'queued-change', chat: { type: 'private' }, user: { qq: '2', role: 'admin' }, text: 'read' };
      const step = { id: 's', capability: descriptor.id, args: { query: 'long query' } };
      const plan = { planId: 'queued-change', requestId: request.requestId, goal: 'read', steps: [step] };
      const pending = dispatcher.dispatch(request, plan, step);
      assert.equal(typeof openGate, 'function');
      if (change === 'disabled') registry.setEnabled(descriptor.id, false);
      if (change === 'removed') registry.unregister(descriptor.id);
      if (change === 'schema') registry.replaceAll([{ ...descriptor, inputSchema: {
        ...descriptor.inputSchema, properties: { query: { type: 'string', maxLength: 3 } },
      } }]);
      if (change === 'approval') registry.replaceAll([{ ...descriptor, approvalRequired: true }]);
      if (change === 'handler removed') dispatcher.unregisterHandler(descriptor.id);
      if (change === 'handler replaced') dispatcher.registerHandler(descriptor.id, { async execute() {
        executed.push('replacement');
        return { status: 'success', outputs: [] };
      } });
      openGate(() => { releases += 1; });
      const result = await pending;
      const status = change === 'schema' ? 'needs_input' : change === 'approval' ? 'waiting_approval'
        : change === 'handler replaced' ? 'success' : 'failed';
      assert.equal(result.result.status, status);
      assert.deepEqual(executed, change === 'handler replaced' ? ['replacement'] : []);
      assert.equal(releases, 1);
    });
  }
});

test('orchestration review: cancellation finishes a queued dispatch and releases a late permit once', async () => {
  const registry = new CapabilityRegistry();
  registry.register({ id: 'queue.cancel', version: '1', name: 'cancel', provider: 'test', enabled: true, effect: 'retrieve', riskLevel: 'low' });
  let openGate;
  let releases = 0;
  let calls = 0;
  const dispatcher = new CapabilityDispatcher(registry, createDefaultPermissionPolicy(), {
    acquire: () => new Promise((resolve) => { openGate = resolve; }),
  });
  dispatcher.registerHandler('queue.cancel', { async execute() { calls += 1; return { status: 'success', outputs: [] }; } });
  const request = { requestId: 'queued-cancel', chat: { type: 'private' }, user: { qq: '2', role: 'user' }, text: 'read' };
  const step = { id: 's', capability: 'queue.cancel', args: {} };
  const plan = { planId: 'queued-cancel', requestId: request.requestId, goal: 'read', steps: [step] };
  const controller = new AbortController();
  let watchdog;
  try {
    const pending = dispatcher.dispatch(request, plan, step, {}, { signal: controller.signal });
    controller.abort();
    const result = await Promise.race([
      pending,
      new Promise((resolve) => { watchdog = setTimeout(() => resolve(undefined), 500); }),
    ]);
    assert.ok(result, 'cancellation must not wait for the gate to grant a permit');
    assert.equal(result.result.error, 'cancelled');
    assert.equal(result.result.retryable, false);
    assert.equal(calls, 0);
    openGate(() => { releases += 1; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(releases, 1);
    assert.equal(calls, 0);
  } finally {
    clearTimeout(watchdog);
  }
});

test('orchestration review: cancellation thrown by a handler is terminal and reports current authorization', async () => {
  const registry = new CapabilityRegistry();
  registry.register({ id: 'read.cancel', version: '1', name: 'cancel', provider: 'test', enabled: true, effect: 'retrieve', riskLevel: 'low' });
  const currentPolicy = createDefaultPermissionPolicy('current');
  let dispatcher;
  dispatcher = new CapabilityDispatcher(registry, createDefaultPermissionPolicy('old'), {
    async acquire() { dispatcher.setPermissionPolicy(currentPolicy); return () => {}; },
  });
  dispatcher.registerHandler('read.cancel', { async execute() {
    throw Object.assign(new Error('cancelled by caller'), { name: 'AbortError', retryable: true });
  } });
  const request = { requestId: 'handler-cancel', chat: { type: 'private' }, user: { qq: '2', role: 'user' }, text: 'read' };
  const plan = { planId: 'handler-cancel', requestId: request.requestId, goal: 'read', steps: [{ id: 's', capability: 'read.cancel', args: {} }] };
  const result = await dispatcher.dispatch(request, plan, plan.steps[0]);
  assert.equal(result.result.error, 'cancelled');
  assert.equal(result.result.retryable, false);
  assert.equal(result.permission.policyVersion, 'current');
});

test('orchestration review: retry policy follows the capability executed after a rate-gate wait', async () => {
  const registry = new CapabilityRegistry();
  const descriptor = { id: 'change.effect', version: '1', name: 'change', provider: 'test', enabled: true, effect: 'retrieve', riskLevel: 'low', maxRetries: 3 };
  registry.register(descriptor);
  let calls = 0;
  const dispatcher = new CapabilityDispatcher(registry, createDefaultPermissionPolicy(), {
    async acquire() {
      registry.replaceAll([{ ...descriptor, version: '2', effect: 'mutate', sideEffects: ['modifies_state'] }]);
      return () => {};
    },
  });
  dispatcher.registerHandler(descriptor.id, { async execute() { calls += 1; throw new Error('remote write completed, response lost'); } });
  const request = { requestId: 'changed-effect', chat: { type: 'private' }, user: { qq: '2', role: 'user' }, text: 'run' };
  const plan = { planId: 'changed-effect', requestId: request.requestId, goal: 'run', steps: [{ id: 's', capability: descriptor.id, args: {} }] };
  const result = await executeIntentPlan(request, plan, { dispatcher, loopDetection: false });
  assert.equal(result.results.s.status, 'failed');
  assert.equal(result.results.s.diagnostics.retrySuppressed, 'capability_may_have_side_effects');
  assert.equal(calls, 1, 'the capability actually executed has side effects and cannot be replayed');
});

test('orchestration review: rendered references enforce anyOf and const before acquiring permits', async () => {
  const registry = new CapabilityRegistry();
  registry.register({
    id: 'ref.conditions', version: '1', name: 'conditions', provider: 'test', enabled: true, effect: 'retrieve', riskLevel: 'low',
    inputSchema: {
      type: 'object', properties: { action: { type: 'string' }, scope: { const: 'local' } }, required: ['scope'],
      anyOf: [{ properties: { action: { const: 'read' } }, required: ['action'] }], additionalProperties: false,
    },
  });
  let acquired = 0;
  let calls = 0;
  const dispatcher = new CapabilityDispatcher(registry, createDefaultPermissionPolicy(), { async acquire() { acquired += 1; return () => {}; } });
  dispatcher.registerHandler('ref.conditions', { async execute() { calls += 1; return { status: 'success', outputs: [] }; } });
  const request = { requestId: 'reference-conditions', chat: { type: 'private' }, user: { qq: '2', role: 'user' }, text: 'read' };
  const step = { id: 's', capability: 'ref.conditions', args: { action: '{{steps.source.outputs[0].text}}', scope: '{{steps.source.outputs[1].text}}' } };
  const plan = { planId: 'reference-conditions', requestId: request.requestId, goal: 'read', steps: [step] };
  const deps = (action, scope) => ({ source: { jobId: 'j', status: 'success', outputs: [{ kind: 'text', text: action }, { kind: 'text', text: scope }] } });
  const invalid = await dispatcher.dispatch(request, plan, step, deps('delete', 'remote'));
  assert.equal(invalid.result.status, 'needs_input');
  assert.ok(invalid.result.diagnostics.validationIssues.some((issue) => issue.code === 'anyOf'));
  assert.ok(invalid.result.diagnostics.validationIssues.some((issue) => issue.path === '$.scope' && issue.code === 'enum'));
  assert.equal(acquired, 0);
  assert.equal(calls, 0);
  const valid = await dispatcher.dispatch(request, plan, step, deps('read', 'local'));
  assert.equal(valid.result.status, 'success');
  assert.equal(calls, 1);
});

function reviewedTool(extra = {}, options = {}) {
  const registry = new ToolRegistry();
  const spec = registry.register({
    name: 'review.tool', title: 'Review tool', description: 'Review tool', riskLevel: 'low', exposure: 'core',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }, ...extra,
  });
  return {
    executor: new ToolExecutor({ registry, ...options }), spec,
    call: { id: 'review-call', name: spec.name, arguments: {} },
    context: { turnId: 'review-turn', sessionKey: 'private:review' },
  };
}

test('tool-runtime review: side-effect handlers without declared idempotency do not retry uncertain failures', async (t) => {
  for (const failure of ['returned', 'thrown']) {
    await t.test(failure, async () => {
      const { executor, spec, call, context } = reviewedTool({ sideEffects: ['modifies_state'], idempotency: 'none', maxRetries: 2 });
      let calls = 0;
      executor.registerHandler(spec.name, async () => {
        calls += 1;
        const error = makeToolError({ code: 'tool_execution_failed', message: 'write happened, response lost', retryable: true });
        if (failure === 'thrown') throw error;
        return { ok: false, error };
      });
      const result = await executor.execute(call, context);
      assert.equal(result.ok, false);
      assert.equal(calls, 1, 'an undeclared side effect must not be replayed by the local retry budget');
    });
  }
});

test('tool-runtime review: deadline is rechecked before each retry', async (t) => {
  let clock = 1000;
  t.mock.method(Date, 'now', () => clock);
  const { executor, spec, call, context } = reviewedTool({ maxRetries: 2 });
  let calls = 0;
  executor.registerHandler(spec.name, async () => {
    calls += 1;
    clock = 1100;
    return { ok: false, error: makeToolError({ code: 'tool_execution_failed', message: 'temporary', retryable: true }) };
  });
  const result = await executor.execute(call, { ...context, deadlineAt: 1050 });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'timeout');
  assert.equal(calls, 1);
});

test('tool-runtime review: an expired deadline before the handler microtask leaves no idempotency marker', async (t) => {
  let clock = 1000;
  t.mock.method(Date, 'now', () => clock);
  const store = new InMemoryToolIdempotencyStore();
  const { executor, spec, call, context } = reviewedTool({ idempotency: 'payload' }, { idempotencyStore: store });
  let calls = 0;
  executor.registerHandler(spec.name, async () => { calls += 1; return { ok: true, content: 'done' }; });
  const pending = executor.execute(call, { ...context, deadlineAt: 1050 });
  clock = 1100;
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'timeout');
  assert.equal(calls, 0);
  assert.equal(store.snapshot().length, 0);
  assert.equal((await executor.execute(call, { ...context, deadlineAt: 1200 })).ok, true);
  assert.equal(calls, 1);
});

test('tool-runtime review: cancellation settles even when an untimed handler ignores abort', async () => {
  const { executor, spec, call, context } = reviewedTool({ maxRetries: 2 });
  let started;
  let handlerSignal;
  const ready = new Promise((resolve) => { started = resolve; });
  executor.registerHandler(spec.name, async (_call, _spec, ctx) => {
    handlerSignal = ctx.signal;
    started();
    return new Promise(() => {});
  });
  const controller = new AbortController();
  let watchdog;
  try {
    const pending = executor.execute(call, { ...context, signal: controller.signal });
    await ready;
    controller.abort();
    const result = await Promise.race([
      pending,
      new Promise((resolve) => { watchdog = setTimeout(() => resolve(undefined), 500); }),
    ]);
    assert.ok(result, 'an uncooperative handler must not keep cancellation pending forever');
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'cancelled');
    assert.equal(Boolean(result.error.retryable), false);
    assert.equal(result.meta.attempts, 1);
    assert.equal(handlerSignal.aborted, true);
  } finally {
    clearTimeout(watchdog);
  }
});

test('tool-runtime review: timeout cannot reopen a local idempotency key while its side effect still runs', async () => {
  const { executor, spec, call, context } = reviewedTool({ sideEffects: ['creates_artifact'], idempotency: 'turn', timeoutMs: 20, maxRetries: 3 });
  let calls = 0;
  executor.registerHandler(spec.name, async () => { calls += 1; return new Promise(() => {}); });
  const keepAlive = setTimeout(() => {}, 1000);
  try {
    const result = await executor.execute(call, context);
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'timeout');
    assert.equal(calls, 1);
    const replay = await executor.execute(call, context);
    assert.equal(replay.ok, false);
    assert.equal(calls, 1, 'the timed out invocation may still be performing the side effect');
  } finally {
    clearTimeout(keepAlive);
  }
});
