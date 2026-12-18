import test from 'node:test';
import assert from 'node:assert/strict';

import { ReplyStrategyEngine } from '../dist/packages/reply/src/index.js';

const groupContext = { chatType: 'group', groupId: 1000, botName: 'Bot' };
const privateContext = { chatType: 'private', userId: 2000, botName: 'Bot' };

class VideoFallbackClient {
  calls = [];
  videoResult = { success: false, error: 'video is too large', oversized: true, suggestFileSend: true };
  fileResult = { success: true, messageId: 'file-message-1' };

  sendGroupVideo(groupId, fileUrl) {
    this.calls.push({ method: 'sendGroupVideo', args: { groupId, fileUrl } });
    return Promise.resolve(this.videoResult);
  }

  sendPrivateVideo(userId, fileUrl) {
    this.calls.push({ method: 'sendPrivateVideo', args: { userId, fileUrl } });
    return Promise.resolve(this.videoResult);
  }

  sendGroupFile(groupId, fileUrl, fileName) {
    this.calls.push({ method: 'sendGroupFile', args: { groupId, fileUrl, fileName } });
    return Promise.resolve(this.fileResult);
  }

  sendPrivateFile(userId, fileUrl, fileName) {
    this.calls.push({ method: 'sendPrivateFile', args: { userId, fileUrl, fileName } });
    return Promise.resolve(this.fileResult);
  }
}

test('replyVideo: suggestFileSend 触发一次文件发送并返回文件发送的最终结果', async () => {
  const client = new VideoFallbackClient();
  const engine = new ReplyStrategyEngine(client);
  const video = 'https://cdn.example/large.mp4';

  const result = await engine.replyVideo(groupContext, video);

  assert.equal(result.success, true);
  assert.equal(result.messageId, 'file-message-1');
  assert.deepEqual(result.sentVideos, [video]);
  assert.deepEqual(result.attempts.map((attempt) => [attempt.method, attempt.success]), [
    ['sendGroupVideo', false],
    ['sendGroupFile', true],
  ]);
  assert.deepEqual(client.calls, [
    { method: 'sendGroupVideo', args: { groupId: 1000, fileUrl: video } },
    { method: 'sendGroupFile', args: { groupId: 1000, fileUrl: video, fileName: undefined } },
  ]);
});

test('replyVideo: 私聊也沿用 replyFiles 的 file 字段，文件失败后不会再次重试', async () => {
  const client = new VideoFallbackClient();
  client.fileResult = { success: false, error: 'file send failed' };
  const engine = new ReplyStrategyEngine(client);
  const video = 'file:///tmp/large.mp4';

  const result = await engine.replyVideo(privateContext, video);

  assert.equal(result.success, false);
  assert.equal(result.error, 'file send failed');
  assert.deepEqual(result.attempts.map((attempt) => attempt.method), ['sendPrivateVideo', 'sendPrivateFile']);
  assert.deepEqual(client.calls, [
    { method: 'sendPrivateVideo', args: { userId: 2000, fileUrl: video } },
    { method: 'sendPrivateFile', args: { userId: 2000, fileUrl: video, fileName: undefined } },
  ]);
});

test('replyVideo: 没有明确文件降级信号时保持原视频发送结果', async () => {
  const client = new VideoFallbackClient();
  client.videoResult = { success: false, error: 'codec rejected' };
  const engine = new ReplyStrategyEngine(client);

  const result = await engine.replyVideo(groupContext, 'https://cdn.example/codec.mp4');

  assert.equal(result.success, false);
  assert.equal(result.error, 'codec rejected');
  assert.deepEqual(client.calls.map((call) => call.method), ['sendGroupVideo']);
  assert.deepEqual(result.attempts.map((attempt) => attempt.method), ['sendGroupVideo']);
});
