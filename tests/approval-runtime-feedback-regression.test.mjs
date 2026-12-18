import assert from 'node:assert/strict';
import test from 'node:test';

import { ApprovalRuntime } from '../dist/apps/bot/src/approval-runtime.js';

function makeRuntime({
  admins = ['900'],
  allowGroupReply = true,
  allowedGroupIds = ['200'],
  sendPrivate,
  sendGroup,
} = {}) {
  return new ApprovalRuntime({
    adminQqIds: () => admins,
    allowGroupReply: () => allowGroupReply,
    allowedGroupIds: () => allowedGroupIds,
    sendPrivate: sendPrivate || (async () => ({ success: true })),
    sendGroup: sendGroup || (async () => ({ success: true })),
  });
}

async function createPending(runtime, overrides = {}) {
  const proposed = await runtime.propose({
    requestId: 'feedback-request',
    jobId: 'feedback-job',
    capability: 'config.update',
    riskLevel: 'critical',
    requesterQq: '100',
    groupId: '200',
    payload: { enabled: true },
    ttlMs: 60_000,
    ...overrides,
  });
  const approval = proposed.approval;
  assert.ok(approval);
  return { approval };
}

test('approval feedback: unauthorized reply informs requester without exposing approval details', async () => {
  const privateMessages = [];
  const runtime = makeRuntime({
    sendPrivate: async (qq, text) => { privateMessages.push({ qq, text }); return { success: true }; },
  });
  const { approval } = await createPending(runtime);
  privateMessages.length = 0;

  const result = await runtime.handleReply({ text: `同意 ${approval.code}`, userId: '777', chatType: 'private' });

  assert.equal(result.handled, true);
  assert.equal(result.reason, 'not_an_approval_admin');
  assert.deepEqual(privateMessages, [{ qq: '100', text: '该审批回复未处理：当前账号无权审批。' }]);
  assert.doesNotMatch(privateMessages[0].text, new RegExp(approval.code));
  assert.doesNotMatch(privateMessages[0].text, /config.update|enabled/);
});

test('approval feedback: group restrictions inform requester privately', async () => {
  const privateMessages = [];
  const groupMessages = [];
  const runtime = makeRuntime({
    allowGroupReply: false,
    sendPrivate: async (qq, text) => { privateMessages.push({ qq, text }); return { success: true }; },
    sendGroup: async (groupId, text) => { groupMessages.push({ groupId, text }); return { success: true }; },
  });
  const { approval } = await createPending(runtime);
  privateMessages.length = 0;

  const result = await runtime.handleReply({ text: `同意 ${approval.code}`, userId: '900', groupId: '200', chatType: 'group' });

  assert.equal(result.handled, true);
  assert.equal(result.reason, 'group_approval_disabled');
  assert.deepEqual(privateMessages, [{ qq: '100', text: '该审批回复未处理：群聊审批已关闭，请改用私聊。' }]);
  assert.deepEqual(groupMessages, []);

  const restrictedPrivateMessages = [];
  const restricted = makeRuntime({
    allowedGroupIds: ['300'],
    sendPrivate: async (qq, text) => { restrictedPrivateMessages.push({ qq, text }); return { success: true }; },
  });
  const { approval: restrictedApproval } = await createPending(restricted);
  restrictedPrivateMessages.length = 0;
  const restrictedResult = await restricted.handleReply({ text: `拒绝 ${restrictedApproval.code}`, userId: '900', groupId: '200', chatType: 'group' });
  assert.equal(restrictedResult.handled, true);
  assert.equal(restrictedResult.reason, 'approval_group_not_allowed');
  assert.deepEqual(restrictedPrivateMessages, [{ qq: '100', text: '该审批回复未处理：当前群不在审批白名单内。' }]);
});

test('approval feedback: expired approval informs requester and does not claim it is still pending', async () => {
  const privateMessages = [];
  const groupMessages = [];
  const runtime = makeRuntime({
    sendPrivate: async (qq, text) => { privateMessages.push({ qq, text }); return { success: true }; },
    sendGroup: async (groupId, text) => { groupMessages.push({ groupId, text }); return { success: true }; },
  });
  const approval = runtime.getBroker().create({
    requestId: 'expired-request',
    jobId: 'expired-job',
    capability: 'config.update',
    riskLevel: 'critical',
    requesterQq: '100',
    groupId: '200',
    payload: { enabled: true },
    adminQqIds: ['900'],
    ttlMs: 1_000,
    now: new Date(Date.now() - 10_000),
  });

  const result = await runtime.handleReply({ text: `同意 ${approval.code}`, userId: '900', chatType: 'private' });

  assert.equal(result.handled, true);
  assert.equal(result.reason, 'approval_expired');
  assert.equal(result.approval?.status, 'expired');
  assert.deepEqual(privateMessages, [{ qq: '100', text: '审批已过期，原操作未执行。' }]);
  assert.deepEqual(groupMessages, []);
});

test('approval feedback: unknown code only replies to an authorized current session', async () => {
  const privateMessages = [];
  const runtime = makeRuntime({
    sendPrivate: async (qq, text) => { privateMessages.push({ qq, text }); return { success: true }; },
  });

  const unauthorized = await runtime.handleReply({ text: '同意 A7K2Q9', userId: '777', chatType: 'private' });
  assert.equal(unauthorized.handled, true);
  assert.equal(unauthorized.reason, 'not_an_approval_admin');
  assert.deepEqual(privateMessages, []);

  const authorized = await runtime.handleReply({ text: '同意 A7K2Q9', userId: '900', chatType: 'private' });
  assert.equal(authorized.handled, true);
  assert.equal(authorized.reason, 'approval_not_found');
  assert.deepEqual(privateMessages, [{ qq: '900', text: '未找到对应的审批记录，可能已过期，请重新发起。' }]);
});

test('approval feedback: final rejection informs requester once and keeps admin confirmation', async () => {
  const privateMessages = [];
  const groupMessages = [];
  const runtime = makeRuntime({
    sendPrivate: async (qq, text) => { privateMessages.push({ qq, text }); return { success: true }; },
    sendGroup: async (groupId, text) => { groupMessages.push({ groupId, text }); return { success: true }; },
  });
  const { approval } = await createPending(runtime);
  privateMessages.length = 0;
  groupMessages.length = 0;

  const first = await runtime.handleReply({ text: `拒绝 ${approval.code}`, userId: '900', groupId: '200', chatType: 'group' });
  await new Promise((resolve) => setImmediate(resolve));
  const second = await runtime.handleReply({ text: `拒绝 ${approval.code}`, userId: '900', groupId: '200', chatType: 'group' });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(first.handled, true);
  assert.equal(first.approval?.status, 'rejected');
  assert.equal(second.handled, true);
  assert.equal(second.reason, 'approval_already_decided');
  assert.deepEqual(privateMessages, [{ qq: '100', text: '审批已拒绝，原操作未执行。' }]);
  assert.deepEqual(groupMessages, [{ groupId: '200', text: `已拒绝 ${approval.code}` }]);
});
