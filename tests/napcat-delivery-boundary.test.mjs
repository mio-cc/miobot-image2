import test from 'node:test';
import assert from 'node:assert/strict';
import { NapcatAdapter } from '../dist/packages/napcat/src/index.js';

class FakeSocket {
  readyState = 1;
  sent = [];
  handlers = new Map();

  on(event, handler) {
    this.handlers.set(event, handler);
  }

  send(payload, callback) {
    this.sent.push(JSON.parse(payload));
    callback?.();
  }

  message(response) {
    this.handlers.get('message')?.(JSON.stringify(response));
  }

  close() {
    this.readyState = 3;
  }

  removeAllListeners() {
    this.handlers.clear();
  }
}

function harness(t, options = {}) {
  const socket = new FakeSocket();
  const adapter = new NapcatAdapter({
    wsUrl: 'ws://localhost:3001',
    autoReconnect: false,
    fileSendTimeoutMs: 15,
    fileSendRetryCount: 2,
    fileSendRetryDelayMs: 0,
    requestIdFactory: () => `echo_${socket.sent.length}`,
    socketFactory: () => socket,
    ...options,
  });
  adapter.connect();
  t.after(() => adapter.disconnect());
  return { adapter, socket };
}

for (const method of ['sendGroupFile', 'sendPrivateFile']) {
  test(`napcat delivery: ${method} does not resend after its local response timeout`, async (t) => {
    const { adapter, socket } = harness(t);
    const result = await adapter[method](42, 'https://example.test/song.mp3', 'song.mp3');
    assert.equal(result.success, false);
    assert.equal(result.timedOut, true);
    assert.equal(result.uncertain, true, 'a missing response does not prove that the file was not delivered');
    assert.equal(socket.sent.length, 1);
    assert.equal(result.attempts.length, 1);
    assert.equal(adapter.getConnectionSnapshot().pendingActions, 0);
  });
}

test('napcat delivery: connection loss after a file write preserves uncertain delivery', async (t) => {
  const { adapter, socket } = harness(t);
  const pending = adapter.sendGroupFile(42, 'https://example.test/song.mp3', 'song.mp3');
  socket.readyState = 3;
  socket.handlers.get('close')?.(1006, 'network lost');
  const result = await pending;
  assert.equal(result.uncertain, true);
  assert.equal(result.attempts.length, 1);
  assert.equal(socket.sent.length, 1);
});

test('napcat delivery: an unavailable connection before sending is a definite failure', async (t) => {
  const { adapter, socket } = harness(t, { fileSendRetryCount: 0 });
  adapter.disconnect();
  const result = await adapter.sendGroupFile(42, 'https://example.test/song.mp3');
  assert.equal(result.success, false);
  assert.notEqual(result.uncertain, true);
  assert.equal(socket.sent.length, 0);
});

for (const streaming of [false, true]) {
  test(`napcat delivery: synchronous ${streaming ? 'stream' : 'action'} write errors release pending resources`, async (t) => {
    const { adapter, socket } = harness(t);
    socket.send = () => { throw new Error('write failed synchronously'); };
    const pending = streaming
      ? adapter.sendStreamAction('download_file_stream', {}, () => {}, 1000)
      : adapter.callAction('get_msg', {}, 1000);
    await assert.rejects(pending, /write failed synchronously/);
    assert.equal(adapter.getConnectionSnapshot().pendingActions, 0);
  });
}

test('napcat delivery: a stream consumer error clears its timer and stops receiving packets', async (t) => {
  const { adapter, socket } = harness(t);
  const clearTimer = t.mock.method(globalThis, 'clearTimeout');
  let packets = 0;
  const pending = adapter.sendStreamAction('download_file_stream', {}, () => {
    packets += 1;
    throw new Error('consumer failed');
  }, 1000);
  const response = { echo: socket.sent[0].echo, status: 'ok', retcode: 0, data: { type: 'stream', data_type: 'file_chunk' } };
  socket.message(response);
  await assert.rejects(pending, /consumer failed/);
  assert.equal(adapter.getConnectionSnapshot().pendingActions, 0);
  assert.equal(clearTimer.mock.calls.length, 1, 'the stream timer must be released on callback failure');
  socket.message(response);
  assert.equal(packets, 1);
});

test('napcat delivery: disconnect clears the timer of a pending stream', async (t) => {
  const { adapter } = harness(t);
  const clearTimer = t.mock.method(globalThis, 'clearTimeout');
  const pending = adapter.sendStreamAction('download_file_stream', {}, () => {}, 1000);
  adapter.disconnect();
  await assert.rejects(pending, /disconnected/);
  assert.equal(clearTimer.mock.calls.length, 1);
  assert.equal(adapter.getConnectionSnapshot().pendingActions, 0);
});

test('napcat delivery: failed terminal stream responses reject instead of completing successfully', async (t) => {
  const { adapter, socket } = harness(t);
  const pending = adapter.sendStreamAction('download_file_stream', {}, () => {}, 1000);
  socket.message({ echo: socket.sent[0].echo, status: 'failed', retcode: 1400, wording: 'download denied', data: { type: 'response' } });
  await assert.rejects(pending, /download denied/);
  assert.equal(adapter.getConnectionSnapshot().pendingActions, 0);
});

test('napcat delivery: connection snapshots and connection logs hide URL credentials', (t) => {
  const records = [];
  const originalUrl = 'ws://reader:socket-password@localhost:3001/ws?access_token=socket-token&tenant=demo';
  let connectedUrl;
  const socket = new FakeSocket();
  const { adapter } = harness(t, {
    wsUrl: originalUrl,
    logger: { info: (message, data) => records.push({ message, data }), warn() {}, error() {} },
    socketFactory: (url) => { connectedUrl = url; return socket; },
  });
  socket.handlers.get('open')?.();
  const visible = JSON.stringify({ snapshot: adapter.getConnectionSnapshot(), records });
  assert.equal(connectedUrl, originalUrl, 'authentication on the actual connection must be preserved');
  assert.ok(!visible.includes('socket-password'));
  assert.ok(!visible.includes('socket-token'));
  assert.match(visible, /tenant=demo/);
});
