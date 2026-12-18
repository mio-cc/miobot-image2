import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentHost } from '../dist/apps/bot/src/agent-host.js';
import { createAgentToolPreflight } from '../dist/apps/bot/src/agent-tool-policy.js';
import { createDefaultConfig } from '../dist/packages/config/src/index.js';
import { hashApprovalPayload } from '../dist/packages/orchestration/src/index.js';
import { normalizeToolSpec } from '../dist/packages/tool-runtime/src/index.js';
import { InMemoryAgentSessionManager } from '../dist/packages/agent-runtime/src/index.js';

test('agent-access R5: read-only tool result returns to the same model and only final text is handed off', async () => {
  const cfg = createDefaultConfig();
  cfg.agent.enabled = true;
  cfg.agent.mode = 'enforce';
  cfg.agent.mainModel = 'gpt-4o-mini';
  cfg.freeMode.enabled = false;
  const requests = [];
  let step = 0;
  const client = {
    async chat(_nodeIndex, request) {
      requests.push(request);
      step += 1;
      if (step === 1) {
        return {
          text: '',
          raw: {},
          toolCalls: [{ id: 'search_1', name: 'web.search', arguments: { query: '猫' } }],
          finishReason: 'tool_calls',
        };
      }
      return { text: '根据搜索结果，猫在这里。', raw: {}, usage: { completionTokens: 5 } };
    },
  };
  const searchSpec = normalizeToolSpec({
    name: 'web.search',
    title: '网页搜索',
    description: '搜索网页',
    inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false },
    riskLevel: 'low',
    outputKinds: ['text'],
    exposure: 'core',
  });
  let handlerCalls = 0;
  const host = createAgentHost({
    getConfig: () => cfg,
    client,
    toolBindings: () => [{
      spec: searchSpec,
      handler: async () => {
        handlerCalls += 1;
        return { ok: true, content: '猫在窗台上', outputs: [{ kind: 'text', text: '猫在窗台上' }] };
      },
    }],
    preflightToolCall: () => ({ allowed: true }),
    isReadOnlyTool: (name) => name === 'web.search',
  });
  const outcome = await host({ text: '帮我查一下猫', chatType: 'private', userId: '1', sessionId: 'private:1' });
  assert.equal(handlerCalls, 1);
  assert.equal(requests.length, 2);
  assert.ok(requests[1].messages.some((message) => message.role === 'tool' && message.toolCallId === 'search_1'));
  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.handled, true);
  assert.equal(outcome.text, '根据搜索结果，猫在这里。');
  assert.equal(outcome.turn.usage.toolRounds, 1);
});

test('agent-host: session.clear called inside a turn is re-entrant and does not restore the cleared turn', async () => {
  const cfg = createDefaultConfig();
  cfg.agent.enabled = true;
  cfg.agent.mode = 'enforce';
  cfg.agent.mainModel = 'gpt-4o-mini';
  const sessions = new InMemoryAgentSessionManager({});
  let host;
  let modelRound = 0;
  const clearSpec = normalizeToolSpec({
    name: 'session.clear',
    title: '清理会话',
    description: '清理当前会话上下文',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    riskLevel: 'low',
    exposure: 'core',
  });
  host = createAgentHost({
    getConfig: () => cfg,
    sessions,
    client: { async chat() {
      modelRound += 1;
      return modelRound === 1
        ? { text: '', raw: {}, finishReason: 'tool_calls', toolCalls: [{ id: 'clear-1', name: 'session.clear', arguments: {} }] }
        : { text: '已开启新对话。', raw: {}, finishReason: 'stop' };
    } },
    toolBindings: () => [{ spec: clearSpec, handler: async () => {
      await host.clearSession('private:1');
      return { ok: true, content: '会话已清理' };
    } }],
    preflightToolCall: () => ({ allowed: true }),
  });
  const outcome = await host({ text: '清空上下文', chatType: 'private', userId: '1', sessionId: 'private:1' });
  assert.equal(outcome.status, 'completed');
  assert.equal(sessions.load('private:1'), undefined, 'AgentRuntime 结束时不得把本轮状态重新写回');
});

test('agent-host: clear requests after close cannot mutate the final session snapshot', async () => {
  const cfg = createDefaultConfig();
  cfg.agent.enabled = true;
  cfg.agent.mode = 'enforce';
  cfg.agent.mainModel = 'gpt-4o-mini';
  const sessions = new InMemoryAgentSessionManager({});
  sessions.save({
    sessionKey: 'private:shutdown',
    turnId: 'shutdown-test',
    messages: [{ role: 'user', content: 'keep this persisted' }],
    pinnedFacts: {},
    artifacts: [],
    configRevision: '',
    runtimeVersion: 'r1-contract',
  });
  const host = createAgentHost({
    getConfig: () => cfg,
    sessions,
    client: { async chat() { return { text: 'unused', raw: {} }; } },
  });

  await host.close();
  await host.clearSession('private:shutdown');

  assert.equal(sessions.load('private:shutdown')?.messages?.[0]?.content, 'keep this persisted');
});

test('agent-host: an in-flight turn can finish its own clear during shutdown', async () => {
  const cfg = createDefaultConfig();
  cfg.agent.enabled = true;
  cfg.agent.mode = 'enforce';
  cfg.agent.mainModel = 'gpt-4o-mini';
  const sessions = new InMemoryAgentSessionManager({});
  let host;
  let signalToolStarted;
  const toolStarted = new Promise((resolve) => { signalToolStarted = resolve; });
  let releaseTool;
  const toolGate = new Promise((resolve) => { releaseTool = resolve; });
  const clearSpec = normalizeToolSpec({
    name: 'session.clear',
    title: '清理会话',
    description: '清理当前会话上下文',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    riskLevel: 'low',
    exposure: 'core',
  });
  host = createAgentHost({
    getConfig: () => cfg,
    sessions,
    client: { async chat() {
      return { text: '', raw: {}, finishReason: 'tool_calls', toolCalls: [{ id: 'clear-shutdown', name: 'session.clear', arguments: {} }] };
    } },
    toolBindings: () => [{ spec: clearSpec, handler: async () => {
      signalToolStarted();
      await toolGate;
      await host.clearSession('private:clear-shutdown');
      return { ok: true, content: '会话已清理' };
    } }],
    preflightToolCall: () => ({ allowed: true }),
  });
  const turn = host({ text: '清空上下文', chatType: 'private', userId: 'clear-shutdown', sessionId: 'private:clear-shutdown' });
  await toolStarted;
  const closing = host.close();
  releaseTool();
  await turn;
  await closing;

  assert.equal(sessions.load('private:clear-shutdown'), undefined);
});

test('agent-tool-policy R5: user high-risk call is denied by the config permission matrix', async () => {
  const cfg = createDefaultConfig();
  cfg.orchestration.approval.enabled = true;
  const spec = normalizeToolSpec({
    name: 'file.delete',
    title: '删除文件',
    description: '删除文件',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    riskLevel: 'high',
    sideEffects: ['deletes_data'],
  });
  let approvalCalls = 0;
  const preflight = createAgentToolPreflight({
    getConfig: () => cfg,
    resolveRole: () => 'user',
    approvalRuntime: { async request() { approvalCalls += 1; return { status: 'failed' }; } },
  });
  const decision = await preflight({
    call: { id: 'c1', name: 'file.delete', arguments: {} },
    spec,
    turnId: 't1',
    sessionKey: 'private:1',
    mode: 'enforce',
    metadata: { userRole: 'user', userId: '1', chatType: 'private' },
  });
  assert.equal(decision.allowed, false);
  assert.equal(decision.error.code, 'permission_denied');
  assert.equal(approvalCalls, 0);
});

test('agent-tool-policy R5: admin high-risk approval validates payloadHash before allowing', async () => {
  const cfg = createDefaultConfig();
  cfg.orchestration.approval.enabled = true;
  const spec = normalizeToolSpec({
    name: 'file.delete',
    title: '删除文件',
    description: '删除文件',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
    riskLevel: 'high',
    sideEffects: ['deletes_data'],
  });
  let seenInput;
  const preflight = createAgentToolPreflight({
    getConfig: () => cfg,
    resolveRole: () => 'admin',
    approvalRuntime: {
      async request(input) {
        seenInput = input;
        return {
          status: 'approved',
          approval: {
            approvalId: 'a1',
            payloadHash: hashApprovalPayload(input.payload),
          },
        };
      },
    },
  });
  const decision = await preflight({
    call: { id: 'c1', name: 'file.delete', arguments: { path: '/tmp/a' } },
    spec,
    turnId: 't1',
    sessionKey: 'private:9000',
    mode: 'enforce',
    metadata: { userRole: 'admin', userId: '9000', chatType: 'private', requestId: 'req-1' },
  });
  assert.equal(decision.allowed, true);
  assert.equal(seenInput.capability, 'file.delete');
  assert.equal(seenInput.requesterQq, '9000');
  assert.equal(seenInput.payload.path, '/tmp/a');
});

test('agent-tool-policy R5: approval rejection never allows execution', async () => {
  const cfg = createDefaultConfig();
  cfg.orchestration.approval.enabled = true;
  const spec = normalizeToolSpec({
    name: 'file.delete',
    title: '删除文件',
    description: '删除文件',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    riskLevel: 'high',
    sideEffects: ['deletes_data'],
  });
  const preflight = createAgentToolPreflight({
    getConfig: () => cfg,
    resolveRole: () => 'admin',
    approvalRuntime: { async request() { return { status: 'rejected' }; } },
  });
  const decision = await preflight({
    call: { id: 'c1', name: 'file.delete', arguments: {} },
    spec,
    turnId: 't1',
    sessionKey: 'private:9000',
    mode: 'enforce',
    metadata: { userRole: 'admin', userId: '9000', chatType: 'private' },
  });
  assert.equal(decision.allowed, false);
  assert.equal(decision.error.code, 'permission_denied');
});
