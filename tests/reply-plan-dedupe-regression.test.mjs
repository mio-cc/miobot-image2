import test from 'node:test';
import assert from 'node:assert/strict';

import { ReplyStrategyEngine } from '../dist/packages/reply/src/index.js';

const group = (outputs, mode = 'direct') => ({ mode, outputs, messageCount: outputs.length });

async function deliver(groups) {
  const calls = [];
  const record = (kind, value) => {
    calls.push({ kind, value });
    return Promise.resolve({ success: true, messageId: calls.length });
  };
  const engine = new ReplyStrategyEngine({
    sendPrivateText: (_userId, text) => record('text', text),
    sendPrivateRecord: (_userId, url) => record('audio', url),
    sendPrivateMixedForward: (_userId, items) => record('forward', items),
    sendPrivateNestedMixedForward: (_userId, items) => record('nested_forward', items),
  }, { text: 'plain' });
  const result = await engine.replyPlan({ chatType: 'private', userId: 'reply-regression' }, {
    groups,
    messageCount: groups.reduce((sum, item) => sum + item.messageCount, 0),
  }, { maxMessages: 20 });
  assert.equal(result.success, true);
  assert.equal(result.budgetEnforced, false);
  return calls;
}

test('reply plan dedupe: distinct text survives while exact duplicates across groups collapse', async () => {
  const texts = ['1.0', '10', 'Result', 'result', 'a:b', 'ab', 'a b'];
  const calls = await deliver([
    group(texts.map((text) => ({ kind: 'text', text }))),
    group(texts.map((text, index) => ({ kind: 'text', text, id: 'duplicate-' + index }))),
  ]);
  assert.deepEqual(calls, texts.map((value) => ({ kind: 'text', value })));
});

for (const kind of ['link', 'card']) {
  test('reply plan dedupe: ' + kind + ' keeps distinct labels and targets and sends each URL', async () => {
    const firstUrl = 'https://example.test/Report?version=1.0';
    const secondUrl = 'https://example.test/report?version=10';
    const first = { kind, text: '下载', url: firstUrl };
    const calls = await deliver([
      group([
        first,
        { kind, text: '下载', url: secondUrl },
        { kind, text: '说明', url: firstUrl },
        { kind, url: firstUrl, meta: { title: '备用入口' } },
        { kind, url: firstUrl, meta: { title: '另一入口' } },
      ]),
      group([{ ...first, id: 'duplicate' }]),
    ]);
    assert.deepEqual(calls, [
      '下载\n' + firstUrl,
      '下载\n' + secondUrl,
      '说明\n' + firstUrl,
      '备用入口\n' + firstUrl,
      '另一入口\n' + firstUrl,
    ].map((value) => ({ kind: 'text', value })));
  });
}

test('reply plan links: direct and forwarded output do not append an already included URL', async () => {
  const outputs = [
    { kind: 'link', text: '下载 https://example.test/one', url: 'https://example.test/one' },
    { kind: 'card', text: '[文档](https://example.test/two)', url: 'https://example.test/two' },
    { kind: 'link', meta: { title: 'https://example.test/three' }, url: 'https://example.test/three' },
    { kind: 'card', url: 'https://example.test/four' },
    { kind: 'link', text: '新链接', url: 'https://example.test/five' },
    { kind: 'card', text: '新卡片', url: 'https://example.test/six' },
  ];
  const expected = [
    outputs[0].text,
    outputs[1].text,
    outputs[2].url,
    outputs[3].url,
    '新链接\n' + outputs[4].url,
    '新卡片\n' + outputs[5].url,
  ];
  for (const mode of ['direct', 'flat_forward', 'nested_forward']) {
    const calls = await deliver([group(outputs, mode)]);
    const texts = calls.flatMap(({ kind, value }) => {
      if (kind === 'text') return [value];
      const items = kind === 'nested_forward' ? value.flat() : value;
      return items.map((item) => item.text);
    });
    assert.deepEqual(texts, expected, mode);
  }
});

test('reply plan voice: explicit speech suppresses overlapping text and auto audio but preserves links', async () => {
  for (const explicit of [{ preferredVoice: true }, { voiceRequested: true }, { sourceCapability: 'tts.speak' }]) {
    const text = '你好，世界！';
    const calls = await deliver([group([
      { kind: 'text', text },
      { kind: 'audio', url: 'auto.mp3', meta: { spokenText: '你好 世界' } },
      { kind: 'audio', url: 'explicit.mp3', meta: { spokenText: '你好 世界', ...explicit } },
      { kind: 'link', text, url: 'https://example.test/link' },
      { kind: 'card', text, url: 'https://example.test/card' },
    ])]);
    assert.deepEqual(calls, [
      { kind: 'audio', value: 'explicit.mp3' },
      { kind: 'text', value: text + '\nhttps://example.test/link' },
      { kind: 'text', value: text + '\nhttps://example.test/card' },
    ]);
  }
});

test('reply plan voice: audio without explicit voice intent does not suppress text', async () => {
  const calls = await deliver([group([
    { kind: 'text', text: '保留文本' },
    { kind: 'audio', url: 'audio.mp3', meta: { spokenText: '保留文本' } },
  ])]);
  assert.deepEqual(calls, [
    { kind: 'text', value: '保留文本' },
    { kind: 'audio', value: 'audio.mp3' },
  ]);
});
