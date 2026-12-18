import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  createAgentJobResumeRetryController,
  getAgentJobResumeRetryDelay,
} from '../dist/apps/bot/src/start.js';

const flushMicrotasks = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

test('agent job resume retries definite failures with bounded exponential backoff', async () => {
  const timers = [];
  let exhausted;
  let attempts = 0;
  const controller = createAgentJobResumeRetryController({
    maxAttempts: 3,
    baseDelayMs: 100,
    maxDelayMs: 250,
    setTimeout(callback, delayMs) {
      const timer = { callback, delayMs, cancelled: false };
      timers.push(timer);
      return timer;
    },
    clearTimeout(timer) { timer.cancelled = true; },
    onExhausted: (input) => { exhausted = input; },
  });
  const operation = async () => {
    attempts += 1;
    return 'retryable';
  };

  assert.equal(controller.run('job-retry', operation), true);
  await flushMicrotasks();
  assert.equal(attempts, 1);
  assert.deepEqual(timers.map((timer) => timer.delayMs), [100]);
  assert.equal(controller.snapshot('job-retry')?.inFlight, false);

  timers.shift().callback();
  await flushMicrotasks();
  assert.equal(attempts, 2);
  assert.deepEqual(timers.map((timer) => timer.delayMs), [200]);

  timers.shift().callback();
  await flushMicrotasks();
  assert.equal(attempts, 3);
  assert.deepEqual(exhausted, { jobId: 'job-retry', attempts: 3 });
  assert.equal(controller.snapshot('job-retry')?.exhausted, true);
  assert.equal(controller.run('job-retry', operation), false, 'exhausted jobs must not loop forever');
  assert.equal(attempts, 3);
});

test('adapter wait does not consume retry budget, while uncertain delivery stays locked', async () => {
  const controller = createAgentJobResumeRetryController({ maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1 });
  let attempts = 0;
  assert.equal(controller.run('job-wait', async () => {
    attempts += 1;
    return 'waiting';
  }), true);
  await flushMicrotasks();
  assert.equal(attempts, 1);
  assert.deepEqual(controller.snapshot('job-wait'), {
    attempts: 0, inFlight: false, retryScheduled: false, exhausted: false, uncertain: false,
  });

  assert.equal(controller.run('job-wait', async () => {
    attempts += 1;
    return 'delivered';
  }), true);
  await flushMicrotasks();
  assert.equal(attempts, 2);
  assert.equal(controller.has('job-wait'), false);

  assert.equal(controller.run('job-uncertain', async () => 'uncertain'), true);
  await flushMicrotasks();
  assert.equal(controller.snapshot('job-uncertain')?.uncertain, true);
  assert.equal(controller.run('job-uncertain', async () => 'delivered'), false, 'uncertain transport results must not be replayed');
});

test('resume retry delay is capped and start.ts rescans on every adapter open', () => {
  assert.equal(getAgentJobResumeRetryDelay(1, 100, 250), 100);
  assert.equal(getAgentJobResumeRetryDelay(2, 100, 250), 200);
  assert.equal(getAgentJobResumeRetryDelay(8, 100, 250), 250);

  const source = fs.readFileSync(path.resolve(process.cwd(), 'apps/bot/src/start.ts'), 'utf8');
  assert.match(source, /const resumedAgentJobs = createAgentJobResumeRetryController\(/);
  assert.doesNotMatch(source, /const resumedAgentJobs = new Set/);
  assert.match(source, /current\.deliveredAt \|\| current\.status === 'cancelled'/);
  assert.match(source, /adapter\.on\('open',[\s\S]*requestAgentJobRecoveryScan\(false, true\)/);
  assert.match(source, /requestAgentJobRecoveryScan\(true\)/);
});
