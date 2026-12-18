import test from 'node:test';
import assert from 'node:assert/strict';

import { createBotMessageRuntime } from '../dist/apps/bot/src/main.js';
import { createDefaultConfig } from '../dist/packages/config/src/index.js';

function makeConfig() {
  const config = createDefaultConfig();
  config.bot.botQqId = '10000';
  config.agent.enabled = false;
  config.agent.mode = 'off';
  config.intentRecognition.enabled = false;
  config.bot.messageRateLimitPerMinute = 0;
  return config;
}

function chatResult(text = '收到') {
  return {
    kind: 'chat',
    handled: true,
    text,
    decision: { kind: 'chat', source: 'test', confidence: 1, params: { prompt: text, tokens: [] } },
  };
}

function makeApp(inputs, text = '收到') {
  return {
    sessions: { clear() {} },
    engine: {},
    handle: async (input) => {
      inputs.push(input);
      return chatResult(text);
    },
  };
}

function makeReply({ failText = false, uncertainText = false } = {}) {
  const sent = [];
  let nextMessageId = 1;
  const result = () => {
    if (uncertainText) return { success: false, uncertain: true, error: 'callback timeout', messageId: nextMessageId++ };
    if (failText) return { success: false, error: 'napcat rejected message' };
    return { success: true, messageId: nextMessageId++ };
  };
  return {
    sent,
    sendGroupText: async (groupId, text) => { sent.push(['groupText', groupId, String(text)]); return result(); },
    sendPrivateText: async (userId, text) => { sent.push(['privateText', userId, String(text)]); return result(); },
  };
}

function atBotEvent({ groupId = 100, userId = 7, messageId = 1, text = '继续聊' } = {}) {
  return {
    post_type: 'message',
    message_type: 'group',
    group_id: groupId,
    user_id: userId,
    message_id: messageId,
    raw_message: '[CQ:at,qq=10000] ' + text,
    message: [
      { type: 'at', data: { qq: '10000' } },
      { type: 'text', data: { text: ' ' + text } },
    ],
  };
}

function imageEvent({ groupId = 100, userId = 7, messageId = 2, addressBot = false } = {}) {
  const rawImage = '[CQ:image,file=https://img.example/qq-image.png]';
  return {
    post_type: 'message',
    message_type: 'group',
    group_id: groupId,
    user_id: userId,
    message_id: messageId,
    raw_message: addressBot ? '[CQ:at,qq=10000] ' + rawImage : rawImage,
    message: addressBot
      ? [{ type: 'at', data: { qq: '10000' } }, { type: 'image', data: { url: 'https://img.example/qq-image.png' } }]
      : [{ type: 'image', data: { url: 'https://img.example/qq-image.png' } }],
  };
}

test('图片准备结果为空时发送明确提示，并将提示发送结果映射到 handled', async () => {
  const config = makeConfig();
  const inputs = [];
  const reply = makeReply();
  const reports = [];
  const rt = createBotMessageRuntime({
    app: makeApp(inputs),
    reply,
    getConfig: () => config,
    prepareInputImages: async () => [],
    reportProblem: async (input) => { reports.push(input); },
  });

  const result = await rt.handleMessageEvent(imageEvent({ addressBot: true }));

  assert.equal(result.handled, true);
  assert.equal(result.kind, 'image-input-failed');
  assert.equal(inputs.length, 0, '图片全部不可读时不应继续调用模型');
  assert.equal(reply.sent.length, 1);
  assert.match(reply.sent[0][2], /图片/);
  assert.match(reply.sent[0][2], /没能读取|无法读取|读取失败/);
  assert.ok(reports.some((item) => item.kind === 'image-input-failed'));
});

test('图片准备器抛错时也发送可重试提示，而不是静默结束', async () => {
  const config = makeConfig();
  const reply = makeReply();
  const rt = createBotMessageRuntime({
    app: makeApp([]),
    reply,
    getConfig: () => config,
    prepareInputImages: async () => { throw new Error('image downloader unavailable'); },
  });

  const result = await rt.handleMessageEvent(imageEvent({ messageId: 3, addressBot: true }));

  assert.equal(result.handled, true);
  assert.equal(result.kind, 'image-input-failed');
  assert.equal(reply.sent.length, 1);
  assert.match(reply.sent[0][2], /重新发送图片/);
});

test('普通回复确定发送失败返回 handled=false，并允许同一消息再次进入 runtime', async () => {
  const config = makeConfig();
  const inputs = [];
  const reply = makeReply({ failText: true });
  const reports = [];
  const rt = createBotMessageRuntime({
    app: makeApp(inputs),
    reply,
    getConfig: () => config,
    reportProblem: async (input) => { reports.push(input); },
  });
  const event = {
    post_type: 'message',
    message_type: 'private',
    user_id: 7,
    message_id: 40,
    raw_message: '你好',
    message: [{ type: 'text', data: { text: '你好' } }],
  };

  const first = await rt.handleMessageEvent(event);
  const retry = await rt.handleMessageEvent({ ...event });

  assert.equal(first.handled, false);
  assert.equal(first.kind, 'chat');
  assert.equal(first.reason, 'reply-send-failed');
  assert.equal(retry.handled, false);
  assert.equal(retry.reason, 'reply-send-failed');
  assert.equal(inputs.length, 2, '确定发送失败后应允许上层重新投递同一消息');
  assert.equal(reply.sent.length, 2);
  assert.equal(reports.filter((item) => item.kind === 'reply-send-failed').length, 2);
});

test('Napcat uncertain 发送结果按可能已送达处理，并阻止重复投递', async () => {
  const config = makeConfig();
  const inputs = [];
  const reply = makeReply({ uncertainText: true });
  const rt = createBotMessageRuntime({ app: makeApp(inputs), reply, getConfig: () => config });
  const event = {
    post_type: 'message',
    message_type: 'private',
    user_id: 8,
    message_id: 41,
    raw_message: '你好',
    message: [{ type: 'text', data: { text: '你好' } }],
  };

  const first = await rt.handleMessageEvent(event);
  const duplicate = await rt.handleMessageEvent({ ...event });

  assert.equal(first.handled, true);
  assert.equal(duplicate.handled, false);
  assert.equal(duplicate.reason, 'duplicate-message');
  assert.equal(inputs.length, 1);
  assert.equal(reply.sent.length, 1);
});

test('sendResult 返回 null 时不把引擎 handled 当成已发送，并允许重试', async () => {
  const config = makeConfig();
  const inputs = [];
  const reports = [];
  const reply = makeReply();
  const app = {
    sessions: { clear() {} },
    engine: {},
    handle: async (input) => {
      inputs.push(input);
      return { kind: 'chat', handled: true, decision: { kind: 'chat', source: 'test', params: { prompt: '', tokens: [] } } };
    },
  };
  const rt = createBotMessageRuntime({
    app,
    reply,
    getConfig: () => config,
    reportProblem: async (input) => { reports.push(input); },
  });
  const event = {
    post_type: 'message',
    message_type: 'private',
    user_id: 9,
    message_id: 42,
    raw_message: '没有产物',
    message: [{ type: 'text', data: { text: '没有产物' } }],
  };

  const first = await rt.handleMessageEvent(event);
  const retry = await rt.handleMessageEvent({ ...event });

  assert.equal(first.handled, false);
  assert.equal(first.reason, 'reply-send-empty');
  assert.equal(retry.handled, false);
  assert.equal(retry.reason, 'reply-send-empty');
  assert.equal(inputs.length, 2);
  assert.equal(reply.sent.length, 0);
  assert.equal(reports.filter((item) => item.kind === 'reply-send-empty').length, 2);
});

test('自动续话和群级关注窗口都接受纯图片后续消息', async () => {
  const config = makeConfig();
  config.bot.autoContinue = {
    ...config.bot.autoContinue,
    enabled: true,
    requireModelCheck: true,
    maxRounds: 3,
    focusMaxMessages: 3,
    windowMs: 60_000,
  };
  const inputs = [];
  const checks = [];
  const reply = makeReply();
  const rt = createBotMessageRuntime({
    app: makeApp(inputs, '收到图片'),
    reply,
    getConfig: () => config,
    prepareInputImages: async () => ['data:image/png;base64,AAAA'],
    triggerIntentChecker: {
      checkKeywordIntent: async () => false,
      checkContinueIntent: async (input) => { checks.push(input); return true; },
    },
  });

  await rt.handleMessageEvent(atBotEvent({ groupId: 200, userId: 10, messageId: 50, text: '先聊一下' }));
  const userContinuation = await rt.handleMessageEvent(imageEvent({ groupId: 200, userId: 10, messageId: 51 }));
  const groupFocusContinuation = await rt.handleMessageEvent(imageEvent({ groupId: 200, userId: 11, messageId: 52 }));

  assert.equal(userContinuation.handled, true);
  assert.equal(groupFocusContinuation.handled, true);
  assert.equal(inputs.length, 3);
  assert.deepEqual(inputs[1].images, ['data:image/png;base64,AAAA']);
  assert.deepEqual(inputs[2].images, ['data:image/png;base64,AAAA']);
  assert.ok(checks.some((input) => input.focusMode !== true && /图片/.test(input.userText)));
  assert.ok(checks.some((input) => input.focusMode === true && /图片/.test(input.userText)));
  assert.equal(reply.sent.length, 3);
});
