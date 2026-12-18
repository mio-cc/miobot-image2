import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { ToolJobRuntime } from '../dist/apps/bot/src/tool-job-runtime.js';
import { shouldRetainAgentJobForRecovery } from '../dist/apps/bot/src/start.js';
import {
  AgentRuntime,
  InMemoryAgentSessionManager,
} from '../dist/packages/agent-runtime/src/index.js';
import { hashApprovalPayload } from '../dist/packages/orchestration/src/index.js';
import {
  ToolExecutor,
  ToolRegistry,
  normalizeToolSpec,
} from '../dist/packages/tool-runtime/src/index.js';

test('agent recovery retains an unconfirmed succeeded job across restart', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'miobot-agent-recovery-'));
  const filePath = path.join(directory, 'jobs.json');
  try {
    const firstRuntime = new ToolJobRuntime({ filePath });
    const created = firstRuntime.create({
      toolName: 'image.generate',
      callId: 'call-image-1',
      sessionKey: 'private:recovery-user',
    });
    await firstRuntime.run(created.jobId, Promise.resolve({
      ok: true,
      callId: created.callId,
      toolName: created.toolName,
      content: 'image ready',
    }));

    // Delivery failed after the tool completed, so deliveredAt was never set.
    const restarted = new ToolJobRuntime({ filePath });
    const pendingDelivery = restarted.get(created.jobId);
    assert.equal(pendingDelivery?.status, 'succeeded');
    assert.equal(pendingDelivery?.deliveredAt, undefined);
    assert.equal(shouldRetainAgentJobForRecovery(pendingDelivery), true);

    // Once the outbound path confirms delivery, the same record is removable.
    restarted.markDelivered(created.jobId);
    const deliveredAfterRestart = new ToolJobRuntime({ filePath }).get(created.jobId);
    assert.equal(shouldRetainAgentJobForRecovery(deliveredAfterRestart), false);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('approval resume keeps its internal notification out of user history and leaves other jobs untouched', async () => {
  const approvalCall = {
    id: 'approval-call-1',
    name: 'config.update',
    arguments: { ownerAction: 'ttsOn' },
  };
  const unrelatedJobCall = {
    id: 'job-call-1',
    name: 'image.generate',
    arguments: { prompt: '猫' },
  };
  const spec = normalizeToolSpec({
    name: 'config.update',
    title: '修改配置',
    description: '修改配置',
    inputSchema: { type: 'object', properties: {}, additionalProperties: true },
    riskLevel: 'high',
    sideEffects: ['modifies_state'],
    exposure: 'core',
  });
  const registry = new ToolRegistry();
  registry.register(spec);
  const executor = new ToolExecutor({ registry });
  let executions = 0;
  executor.registerHandler('config.update', async () => {
    executions += 1;
    return { ok: true, content: 'configured' };
  });

  const notice = '审批结果已确定，请根据工具结果继续完成原操作。';
  const sessionKey = 'private:approval-history';
  const sessions = new InMemoryAgentSessionManager({
    initialSessions: [{
      sessionKey,
      turnId: 'turn-before-approval',
      messages: [
        { role: 'user', content: '打开语音' },
        { role: 'assistant', content: '', toolCalls: [approvalCall, unrelatedJobCall] },
      ],
      pendingToolCalls: [approvalCall, unrelatedJobCall],
      pendingApprovals: [{
        approvalId: 'approval-1',
        status: 'pending',
        toolName: approvalCall.name,
        callId: approvalCall.id,
        payloadHash: hashApprovalPayload(approvalCall.arguments),
        createdAt: '2026-12-18T10:00:00.000Z',
      }],
      pendingJobs: [{
        jobId: 'job-unrelated',
        status: 'running',
        toolName: unrelatedJobCall.name,
        callId: unrelatedJobCall.id,
        createdAt: '2026-12-18T10:00:00.000Z',
      }],
      pinnedFacts: {},
      artifacts: [],
      configRevision: 'rev',
      runtimeVersion: 'r5-agent-loop',
    }],
  });
  let resolveJobCalls = 0;
  const modelRequests = [];
  const runtime = new AgentRuntime({
    model: {
      async chat(request) {
        modelRequests.push(request);
        return { assistant: { text: '已完成。' } };
      },
    },
    sessions,
    mainModel: 'test-model',
    featureFlag: { enabled: true, mode: 'enforce' },
    toolRegistry: registry,
    toolExecutor: executor,
    resolveApproval: (record) => ({
      approvalId: record.approvalId,
      status: 'approved',
      payloadHash: record.payloadHash,
    }),
    resolveJob: () => {
      resolveJobCalls += 1;
      throw new Error('approval resume must not resolve an unrelated async job');
    },
  });

  const result = await runtime.runTurn({
    sessionKey,
    turnId: 'turn-after-approval',
    userText: notice,
    configRevision: 'rev',
    runtimeVersion: 'r5-agent-loop',
    metadata: {
      resumeJob: true,
      resumeJobId: 'approval:approval-1',
      notices: [notice],
    },
  });

  assert.equal(result.status, 'completed');
  assert.equal(executions, 1);
  assert.equal(resolveJobCalls, 0);
  assert.ok(modelRequests[0].messages.some((message) => message.role === 'system' && message.content.includes(notice)));

  const saved = sessions.load(sessionKey);
  const userMessages = (saved?.messages || []).filter((message) => message.role === 'user');
  assert.deepEqual(userMessages.map((message) => message.content), ['打开语音']);
  assert.equal(JSON.stringify(saved?.messages || []).includes(notice), false);
  assert.ok(saved?.pendingJobs?.some((job) => job.jobId === 'job-unrelated'));
});
