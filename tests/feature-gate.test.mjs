import test from 'node:test';
import assert from 'node:assert/strict';

import { createDefaultConfig, normalizeConfig } from '../dist/packages/config/src/index.js';
import { FeatureGate, FeatureLimitError } from '../dist/apps/bot/src/feature-gate.js';

test('feature gate: prompt limit, cooldown, and daily quota', async () => {
  let now = 1_000_000;
  const cfg = normalizeConfig(createDefaultConfig());
  cfg.bot.features['image.generate'].limits = {
    cooldownSec: 2, userDailyLimit: 2, groupDailyLimit: 2, maxPromptChars: 5, sendDelayMs: 123, concurrency: 0,
  };
  const gate = new FeatureGate({ getConfig: () => cfg, now: () => now });
  assert.equal(gate.sendDelayMs('image.generate'), 123);
  const release = await gate.acquire({ featureId: 'image.generate', chatType: 'group', groupId: '1', userId: '2', promptChars: 5 });
  release();
  await assert.rejects(() => gate.acquire({ featureId: 'image.generate', chatType: 'group', groupId: '1', userId: '2', promptChars: 6 }), /输入太长/);
  await assert.rejects(() => gate.acquire({ featureId: 'image.generate', chatType: 'group', groupId: '1', userId: '2', promptChars: 5 }), /操作太快/);
  now += 3000;
  const second = await gate.acquire({ featureId: 'image.generate', chatType: 'group', groupId: '1', userId: '2', promptChars: 5 });
  second();
  now += 3000;
  await assert.rejects(() => gate.acquire({ featureId: 'image.generate', chatType: 'group', groupId: '1', userId: '2', promptChars: 5 }), /用户上限/);
});

test('feature gate: concurrency waits for release', async () => {
  const cfg = normalizeConfig(createDefaultConfig());
  cfg.bot.features['image.generate'].limits = {
    cooldownSec: 0, userDailyLimit: 0, groupDailyLimit: 0, maxPromptChars: 0, sendDelayMs: 0, concurrency: 1,
  };
  const gate = new FeatureGate({ getConfig: () => cfg });
  const first = await gate.acquire({ featureId: 'image.generate', chatType: 'private', userId: '2' });
  let secondResolved = false;
  const secondPromise = gate.acquire({ featureId: 'image.generate', chatType: 'private', userId: '2' }).then((release) => { secondResolved = true; release(); });
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(secondResolved, false);
  first();
  await secondPromise;
  assert.equal(secondResolved, true);
});

test('feature gate: FeatureLimitError carries feature id', async () => {
  const cfg = normalizeConfig(createDefaultConfig());
  cfg.bot.features['help'].limits.maxPromptChars = 1;
  const gate = new FeatureGate({ getConfig: () => cfg });
  await assert.rejects(
    () => gate.acquire({ featureId: 'help', chatType: 'private', userId: '1', promptChars: 2 }),
    (error) => error instanceof FeatureLimitError && error.featureId === 'help',
  );
});

test('feature gate T0.2: 未配置能力回退默认配额，显式配置优先', async () => {
  let now = 1000;
  const cfg = normalizeConfig(createDefaultConfig());
  delete cfg.bot.features['image.generate'];
  const gate = new FeatureGate({
    getConfig: () => cfg,
    now: () => now,
    resolveDefaultSetting: (featureId) => featureId === 'image.generate'
      ? { enabled: true, aliases: [], scopes: ['private', 'group'], groupActivation: 'mention-or-reply', naturalLanguage: true, limits: { cooldownSec: 30, userDailyLimit: 1, groupDailyLimit: 5 } }
      : undefined,
  });
  const release = await gate.acquire({ featureId: 'image.generate', chatType: 'private', userId: 'u9' });
  release();
  await assert.rejects(() => gate.acquire({ featureId: 'image.generate', chatType: 'private', userId: 'u9' }), /操作太快/);
  now += 31000; // 越过冷却后，日限（1 次）应拦截
  await assert.rejects(() => gate.acquire({ featureId: 'image.generate', chatType: 'private', userId: 'u9' }), /用户上限/);
  // answer 类能力（chat.reply）无默认配额，不受限。
  const chatRelease = await gate.acquire({ featureId: 'chat.reply', chatType: 'private', userId: 'u9' });
  chatRelease();
  const again = await gate.acquire({ featureId: 'chat.reply', chatType: 'private', userId: 'u9' });
  again();
});

test('feature gate: queued requests reserve daily quota before waiting for concurrency', async () => {
  const cfg = normalizeConfig(createDefaultConfig());
  cfg.bot.features['image.generate'].limits = {
    cooldownSec: 0, userDailyLimit: 2, groupDailyLimit: 0, maxPromptChars: 0, sendDelayMs: 0, concurrency: 1,
  };
  const gate = new FeatureGate({ getConfig: () => cfg });
  const first = await gate.acquire({ featureId: 'image.generate', chatType: 'private', userId: 'quota-user' });
  const secondPromise = gate.acquire({ featureId: 'image.generate', chatType: 'private', userId: 'quota-user' });
  await assert.rejects(
    () => gate.acquire({ featureId: 'image.generate', chatType: 'private', userId: 'quota-user' }),
    /用户上限/,
    '第三个并发请求不能绕过前两个已占用的每日配额',
  );
  first();
  const second = await secondPromise;
  second();
});

test('feature gate: daily counters roll over and expired per-user cooldown keys are reclaimed', async () => {
  let now = new Date(2026, 0, 1, 12).getTime();
  const cfg = normalizeConfig(createDefaultConfig());
  cfg.bot.features['image.generate'].limits = {
    cooldownSec: 2, userDailyLimit: 1, groupDailyLimit: 0, maxPromptChars: 0, sendDelayMs: 0, concurrency: 0,
  };
  const gate = new FeatureGate({ getConfig: () => cfg, now: () => now });

  const first = await gate.acquire({ featureId: 'image.generate', chatType: 'private', userId: 'day-one-user' });
  first();
  assert.equal(gate.daily.size, 1);
  assert.equal(gate.cooldowns.size, 1);

  now = new Date(2026, 0, 2, 12).getTime();
  const second = await gate.acquire({ featureId: 'image.generate', chatType: 'private', userId: 'day-two-user' });
  second();
  assert.equal(gate.daily.size, 1, 'the previous day’s quota entries should be discarded');

  now += 65_000;
  const third = await gate.acquire({ featureId: 'image.generate', chatType: 'private', userId: 'day-three-user' });
  third();
  assert.equal(gate.cooldowns.size, 1, 'expired cooldown keys should be swept before adding the next one');
});
