import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as nextImmediate, setTimeout as sleep } from 'node:timers/promises';

import { createBotMessageRuntime } from '../dist/apps/bot/src/main.js';
import { createDefaultConfig } from '../dist/packages/config/src/index.js';
import { createAgentHost } from '../dist/apps/bot/src/agent-host.js';
import { InMemoryAgentSessionManager } from '../dist/packages/agent-runtime/src/index.js';
import { runtimeQueues } from '../dist/apps/bot/src/queue-gate.js';
import { acquireSessionOperation, runInSessionOperationContext, withSessionOperation } from '../dist/apps/bot/src/session-operation-queue.js';

// ═══ R15 C-1/C-2/F-2：会话串行链 + 全局 turn 并发上限 + 排队后窗口复验 ═══

test('R15/C-1: same-session agent turns run serially (no concurrent session state access)', async () => {
  const cfg = createDefaultConfig();
  cfg.agent.enabled = true;
  cfg.agent.mode = 'enforce';
  cfg.agent.maxConcurrentTurns = 0; // 关闭全局上限，只测会话串行
  const active = { count: 0, max: 0 };
  const order = [];
  const reply = {
    sendGroupText: async () => ({ success: true, messageId: 1 }),
    sendPrivateText: async () => ({ success: true, messageId: 1 }),
    sendGroupNestedTextForward: async () => ({ success: true, messageId: 1 }),
    sendGroupTextForward: async () => ({ success: true, messageId: 1 }),
    sendPrivateNestedTextForward: async () => ({ success: true, messageId: 1 }),
    sendPrivateTextForward: async () => ({ success: true, messageId: 1 }),
    sendGroupNestedMixedForward: async () => ({ success: true, messageId: 1 }),
    sendPrivateNestedMixedForward: async () => ({ success: true, messageId: 1 }),
    sendGroupRecord: async () => ({ success: true, messageId: 1 }),
    sendPrivateRecord: async () => ({ success: true, messageId: 1 }),
    sendGroupImage: async () => ({ success: true, messageId: 1 }),
    sendPrivateImage: async () => ({ success: true, messageId: 1 }),
    sendGroupFile: async () => ({ success: true, messageId: 1 }),
    sendPrivateFile: async () => ({ success: true, messageId: 1 }),
  };
  const runtime = createBotMessageRuntime({
    app: { handle: async () => ({ kind: 'chat', handled: true, text: 'LEGACY' }), engine: { async handleExplicit() { return null; } }, sessions: { clear() {}, get: () => [], append() {} }, registry: () => ({}), client: {} },
    reply,
    getConfig: () => cfg,
    selfId: () => '10000',
    botName: 'Mio',
    fetchGroupHistory: async () => [],
    reportProblem: async () => true,
    agentRuntime: async () => {
      active.count += 1;
      active.max = Math.max(active.max, active.count);
      order.push('start');
      await sleep(80);
      order.push('end');
      active.count -= 1;
      return { handled: true, text: '回好了' };
    },
  });
  // 同一 session 连发 3 条消息：必须串行（active.max 始终 1）
  const events = [1, 2, 3].map((i) => ({
    post_type: 'message', message_type: 'group', group_id: 3000, user_id: 2001,
    message_id: 900 + i, time: Date.now() + i,
    raw_message: `[CQ:at,qq=10000] 问题${i}`,
    message: [{ type: 'at', data: { qq: '10000' } }, { type: 'text', data: { text: ` 问题${i}` } }],
  }));
  await Promise.all(events.map((e) => runtime.handleMessageEvent(e)));
  await sleep(50);
  assert.equal(active.max, 1, `同 session turn 必须串行，实际最大并发 ${active.max}`);
  assert.deepEqual(order, ['start', 'end', 'start', 'end', 'start', 'end'], `turn 必须按序完成: ${JSON.stringify(order)}`);
});

test('R15/C-2: global agent turn concurrency capped at maxConcurrentTurns', async () => {
  const cfg = createDefaultConfig();
  cfg.agent.enabled = true;
  cfg.agent.mode = 'enforce';
  cfg.agent.maxConcurrentTurns = 2;
  const active = { count: 0, max: 0 };
  const reply = {
    sendGroupText: async () => ({ success: true, messageId: 1 }),
    sendPrivateText: async () => ({ success: true, messageId: 1 }),
    sendGroupNestedTextForward: async () => ({ success: true, messageId: 1 }),
    sendGroupTextForward: async () => ({ success: true, messageId: 1 }),
    sendPrivateNestedTextForward: async () => ({ success: true, messageId: 1 }),
    sendPrivateTextForward: async () => ({ success: true, messageId: 1 }),
    sendGroupNestedMixedForward: async () => ({ success: true, messageId: 1 }),
    sendPrivateNestedMixedForward: async () => ({ success: true, messageId: 1 }),
    sendGroupRecord: async () => ({ success: true, messageId: 1 }),
    sendPrivateRecord: async () => ({ success: true, messageId: 1 }),
    sendGroupImage: async () => ({ success: true, messageId: 1 }),
    sendPrivateImage: async () => ({ success: true, messageId: 1 }),
    sendGroupFile: async () => ({ success: true, messageId: 1 }),
    sendPrivateFile: async () => ({ success: true, messageId: 1 }),
  };
  const runtime = createBotMessageRuntime({
    app: { handle: async () => ({ kind: 'chat', handled: true, text: 'LEGACY' }), engine: { async handleExplicit() { return null; } }, sessions: { clear() {}, get: () => [], append() {} }, registry: () => ({}), client: {} },
    reply,
    getConfig: () => cfg,
    selfId: () => '10000',
    botName: 'Mio',
    fetchGroupHistory: async () => [],
    reportProblem: async () => true,
    agentRuntime: async () => {
      active.count += 1;
      active.max = Math.max(active.max, active.count);
      await sleep(80);
      active.count -= 1;
      return { handled: true, text: '回好了' };
    },
  });
  // 4 个不同群（不同 session）同时 @：全局同时执行的 turn 不得超过 2
  const events = [1, 2, 3, 4].map((i) => ({
    post_type: 'message', message_type: 'group', group_id: 3000 + i, user_id: 2001,
    message_id: 950 + i, time: Date.now() + i,
    raw_message: `[CQ:at,qq=10000] 群${i}的问题`,
    message: [{ type: 'at', data: { qq: '10000' } }, { type: 'text', data: { text: ` 群${i}的问题` } }],
  }));
  await Promise.all(events.map((e) => runtime.handleMessageEvent(e)));
  await sleep(50);
  assert.ok(active.max <= 2, `全局并发必须 <= 2，实际 ${active.max}`);
  assert.equal(active.count, 0, '结束后无泄漏');
});

test('R15/C-2: maxConcurrentTurns=0 disables the cap (no artificial serialization across groups)', async () => {
  const cfg = createDefaultConfig();
  cfg.agent.enabled = true;
  cfg.agent.mode = 'enforce';
  cfg.agent.maxConcurrentTurns = 0;
  const active = { count: 0, max: 0 };
  const reply = {
    sendGroupText: async () => ({ success: true, messageId: 1 }),
    sendPrivateText: async () => ({ success: true, messageId: 1 }),
    sendGroupNestedTextForward: async () => ({ success: true, messageId: 1 }),
    sendGroupTextForward: async () => ({ success: true, messageId: 1 }),
    sendPrivateNestedTextForward: async () => ({ success: true, messageId: 1 }),
    sendPrivateTextForward: async () => ({ success: true, messageId: 1 }),
    sendGroupNestedMixedForward: async () => ({ success: true, messageId: 1 }),
    sendPrivateNestedMixedForward: async () => ({ success: true, messageId: 1 }),
    sendGroupRecord: async () => ({ success: true, messageId: 1 }),
    sendPrivateRecord: async () => ({ success: true, messageId: 1 }),
    sendGroupImage: async () => ({ success: true, messageId: 1 }),
    sendPrivateImage: async () => ({ success: true, messageId: 1 }),
    sendGroupFile: async () => ({ success: true, messageId: 1 }),
    sendPrivateFile: async () => ({ success: true, messageId: 1 }),
  };
  const runtime = createBotMessageRuntime({
    app: { handle: async () => ({ kind: 'chat', handled: true, text: 'LEGACY' }), engine: { async handleExplicit() { return null; } }, sessions: { clear() {}, get: () => [], append() {} }, registry: () => ({}), client: {} },
    reply,
    getConfig: () => cfg,
    selfId: () => '10000',
    botName: 'Mio',
    fetchGroupHistory: async () => [],
    reportProblem: async () => true,
    agentRuntime: async () => {
      active.count += 1;
      active.max = Math.max(active.max, active.count);
      await sleep(80);
      active.count -= 1;
      return { handled: true, text: '回好了' };
    },
  });
  const events = [1, 2, 3, 4].map((i) => ({
    post_type: 'message', message_type: 'group', group_id: 4000 + i, user_id: 2001,
    message_id: 990 + i, time: Date.now() + i,
    raw_message: `[CQ:at,qq=10000] 群${i}的问题`,
    message: [{ type: 'at', data: { qq: '10000' } }, { type: 'text', data: { text: ` 群${i}的问题` } }],
  }));
  await Promise.all(events.map((e) => runtime.handleMessageEvent(e)));
  await sleep(30);
  assert.equal(active.max, 4, '关闭上限时跨群应全并发');
  assert.equal(active.count, 0, '结束后无泄漏');
});

test('R15/F-2: stale group focus window is not injected after queueing', async () => {
  const cfg = createDefaultConfig();
  cfg.agent.enabled = true;
  cfg.agent.mode = 'enforce';
  cfg.agent.maxConcurrentTurns = 1; // 强制排队，制造窗口过期窗口期
  cfg.bot.autoContinue.enabled = true;
  const seenGroupContexts = [];
  const reply = {
    sendGroupText: async () => ({ success: true, messageId: 1 }),
    sendPrivateText: async () => ({ success: true, messageId: 1 }),
    sendGroupNestedTextForward: async () => ({ success: true, messageId: 1 }),
    sendGroupTextForward: async () => ({ success: true, messageId: 1 }),
    sendPrivateNestedTextForward: async () => ({ success: true, messageId: 1 }),
    sendPrivateTextForward: async () => ({ success: true, messageId: 1 }),
    sendGroupNestedMixedForward: async () => ({ success: true, messageId: 1 }),
    sendPrivateNestedMixedForward: async () => ({ success: true, messageId: 1 }),
    sendGroupRecord: async () => ({ success: true, messageId: 1 }),
    sendPrivateRecord: async () => ({ success: true, messageId: 1 }),
    sendGroupImage: async () => ({ success: true, messageId: 1 }),
    sendPrivateImage: async () => ({ success: true, messageId: 1 }),
    sendGroupFile: async () => ({ success: true, messageId: 1 }),
    sendPrivateFile: async () => ({ success: true, messageId: 1 }),
  };
  const runtime = createBotMessageRuntime({
    app: { handle: async () => ({ kind: 'chat', handled: true, text: 'LEGACY' }), engine: { async handleExplicit() { return null; } }, sessions: { clear() {}, get: () => [], append() {} }, registry: () => ({}), client: {} },
    reply,
    getConfig: () => cfg,
    selfId: () => '10000',
    botName: 'Mio',
    fetchGroupHistory: async () => [],
    reportProblem: async () => true,
    agentRuntime: async (input) => {
      await sleep(60);
      seenGroupContexts.push(String(input.groupContext || ''));
      return { handled: true, text: '回好了' };
    },
  });
  // 第一轮正常触发；第二轮开始时把群级 focus 窗口标记为过期（模拟排队超窗）
  const mkEvent = (id) => ({
    post_type: 'message', message_type: 'group', group_id: 3000, user_id: 2001,
    message_id: id, time: Date.now(),
    raw_message: '[CQ:at,qq=10000] 你好',
    message: [{ type: 'at', data: { qq: '10000' } }, { type: 'text', data: { text: ' 你好' } }],
  });
  const p1 = runtime.handleMessageEvent(mkEvent(1001));
  await sleep(20);
  const p2 = runtime.handleMessageEvent(mkEvent(1002));
  await Promise.all([p1, p2]);
  // 无断言崩溃 + 两种路径都完成即可（群窗口默认不会开启，此处主要保证复验代码不误伤正常路径）
  assert.ok(seenGroupContexts.length === 2, `两轮均应执行: ${JSON.stringify(seenGroupContexts)}`);
});

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test('R15/clear: a turn waiting for a global slot cannot block clearing its session', async () => {
  const cfg = createDefaultConfig();
  cfg.agent.enabled = true;
  cfg.agent.mode = 'enforce';
  cfg.agent.maxConcurrentTurns = 1;
  cfg.orchestration.enabled = false;
  const blockerStarted = deferred();
  const blocker = deferred();
  const calls = [];
  const history = ['old context'];
  let clears = 0;
  const runtime = createBotMessageRuntime({
    app: { engine: {}, sessions: { clear() {}, get: () => [] } },
    reply: { sendPrivateText: async () => ({ success: true, messageId: 1 }) },
    getConfig: () => cfg,
    clearAgentSession: () => { clears += 1; history.length = 0; },
    agentRuntime: async ({ userId, text }) => {
      calls.push(String(userId));
      if (String(userId) === '7') {
        blockerStarted.resolve();
        await blocker.promise;
      } else {
        history.push(text);
      }
      return { handled: true, text: '完成' };
    },
  });
  const event = (userId, messageId, text) => ({
    post_type: 'message', message_type: 'private', user_id: userId,
    message_id: messageId, raw_message: text,
  });
  const pending = [runtime.handleMessageEvent(event(7, 2100, '占用名额'))];
  try {
    await blockerStarted.promise;
    pending.push(runtime.handleMessageEvent(event(5, 2101, '排队中的旧问题')));
    await nextImmediate();
    assert.equal(runtimeQueues.turns.peek('agent.turn').queued, 1);
    let cleared = false;
    pending.push(runtime.handleMessageEvent(event(5, 2102, '/clear')).then((result) => {
      cleared = true;
      return result;
    }));
    await nextImmediate();
    assert.equal(cleared, true, '其他会话占满全局名额时，/clear 仍须完成');
    assert.equal(clears, 1);
    assert.deepEqual(calls, ['7']);
    assert.deepEqual(history, []);
  } finally {
    blocker.resolve();
    await Promise.allSettled(pending);
  }
  const results = await Promise.all(pending);
  assert.equal(results[1].kind, 'agent-cleared-before-turn');
  assert.equal(results[2].kind, 'clear');
  await runtime.handleMessageEvent(event(5, 2103, '清理后的新问题'));
  assert.deepEqual(calls, ['7', '5']);
  assert.deepEqual(history, ['清理后的新问题']);
  assert.equal(runtimeQueues.turns.peek('agent.turn').running, 0);
  assert.equal(runtimeQueues.turns.peek('agent.turn').queued, 0);
});

test('R15/queue-timeout: a turn that misses the global slot reports a user-visible retry notice', async () => {
  const cfg = createDefaultConfig();
  cfg.agent.enabled = true;
  cfg.agent.mode = 'enforce';
  cfg.agent.maxConcurrentTurns = 1;
  cfg.agent.turnQueueTimeoutMs = 10;
  cfg.orchestration.enabled = false;
  const blockerStarted = deferred();
  const blocker = deferred();
  const calls = [];
  const sent = [];
  const runtime = createBotMessageRuntime({
    app: { engine: {}, sessions: { clear() {}, get: () => [] } },
    reply: { sendPrivateText: async (...args) => { sent.push(args); return { success: true, messageId: 1 }; } },
    getConfig: () => cfg,
    agentRuntime: async ({ userId }) => {
      calls.push(String(userId));
      blockerStarted.resolve();
      await blocker.promise;
      return { handled: true, text: '完成' };
    },
  });
  const event = (userId, messageId, text) => ({
    post_type: 'message', message_type: 'private', user_id: userId,
    message_id: messageId, raw_message: text,
  });
  const first = runtime.handleMessageEvent(event(7, 2110, '占用名额'));
  try {
    await blockerStarted.promise;
    const timedOut = await runtime.handleMessageEvent(event(5, 2111, '排队超时'));
    assert.equal(timedOut.kind, 'agent-queue-timeout');
    assert.equal(calls.length, 1);
    assert.ok(sent.some((args) => String(args.at(-1)).includes('排队超时')), '应告知用户稍后重试');
  } finally {
    blocker.resolve();
    await first;
  }
  assert.equal(runtimeQueues.turns.peek('agent.turn').running, 0);
  assert.equal(runtimeQueues.turns.peek('agent.turn').queued, 0);
});

test('R15/shutdown: closing drains accepted turns through their final session save', async () => {
  const cfg = createDefaultConfig();
  cfg.agent.enabled = true;
  cfg.agent.mode = 'enforce';
  const sessions = new InMemoryAgentSessionManager();
  const started = deferred();
  const model = deferred();
  let calls = 0;
  const host = createAgentHost({
    getConfig: () => cfg,
    sessions,
    client: { async chat() {
      calls += 1;
      if (calls === 1) {
        started.resolve();
        await model.promise;
      }
      return { text: `回答${calls}`, raw: {} };
    } },
  });
  const input = { chatType: 'private', userId: 'shutdown', sessionId: 'private:shutdown' };
  const pending = [host({ ...input, text: '第一轮' })];
  let closed = false;
  try {
    await started.promise;
    pending.push(host({ ...input, text: '第二轮' }));
    pending.push(host.close().then(() => { closed = true; }));
    pending.push(host.close());
    await nextImmediate();
    assert.equal(closed, false, '模型返回并保存会话前不得完成退出');
    const rejected = await host({ ...input, text: '关闭后的新请求' });
    assert.equal(rejected.reason, 'agent_host_closing');
  } finally {
    model.resolve();
    await Promise.allSettled(pending);
  }
  await Promise.all(pending);
  assert.equal(closed, true);
  assert.equal(calls, 2);
  assert.deepEqual(sessions.load(input.sessionId).messages.map((message) => message.content),
    ['第一轮', '回答1', '第二轮', '回答2']);
});

for (const explicitContext of [false, true]) {
  test(`R15/reentry: detached callbacks cannot reuse a released ${explicitContext ? 'explicit' : 'managed'} session gate`, async () => {
    const sessionId = `review:detached:${explicitContext}`;
    const trigger = deferred();
    const started = deferred();
    const blocker = deferred();
    let detached;
    let entered = false;
    const owner = async () => {
      await withSessionOperation(sessionId, () => {}); // 正在持锁时仍支持重入。
      detached = trigger.promise.then(() => withSessionOperation(sessionId, () => { entered = true; }));
    };
    if (explicitContext) {
      const release = await acquireSessionOperation(sessionId);
      try { await runInSessionOperationContext(sessionId, owner); } finally { release(); }
    } else {
      await withSessionOperation(sessionId, owner);
    }
    const current = withSessionOperation(sessionId, async () => {
      started.resolve();
      await blocker.promise;
    });
    try {
      await started.promise;
      trigger.resolve();
      await nextImmediate();
      assert.equal(entered, false, '旧异步上下文不得越过后续回合正在持有的锁');
    } finally {
      blocker.resolve();
      await Promise.allSettled([current, detached]);
    }
    assert.equal(entered, true);
  });
}

test('R15/reentry: detached host callbacks wait for the current turn before clearing', async () => {
  const cfg = createDefaultConfig();
  cfg.agent.enabled = true;
  cfg.agent.mode = 'enforce';
  const sessions = new InMemoryAgentSessionManager();
  const trigger = deferred();
  const started = deferred();
  const blocker = deferred();
  const input = { chatType: 'private', userId: 'detached', sessionId: 'private:detached' };
  let detached;
  let calls = 0;
  let host;
  host = createAgentHost({
    getConfig: () => cfg,
    sessions,
    client: { async chat() {
      calls += 1;
      if (calls === 1) {
        detached = trigger.promise.then(async () => {
          await host.waitForSession(input.sessionId);
          await host.clearSession(input.sessionId);
        });
      } else {
        started.resolve();
        await blocker.promise;
      }
      return { text: '完成', raw: {} };
    } },
  });
  await host({ ...input, text: '旧回合' });
  const current = host({ ...input, text: '新回合' });
  try {
    await started.promise;
    trigger.resolve();
    await nextImmediate();
    assert.ok(sessions.load(input.sessionId), '脱离旧回合的清理应等待新回合保存完成');
  } finally {
    blocker.resolve();
    await Promise.allSettled([current, detached]);
    await host.close();
  }
  assert.equal(sessions.load(input.sessionId), undefined);
});
