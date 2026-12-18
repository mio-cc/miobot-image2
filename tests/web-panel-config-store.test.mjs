import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const panelRoot = fileURLToPath(new URL('../web-panel/', import.meta.url));
const panelRequire = createRequire(new URL('../web-panel/package.json', import.meta.url));

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function installBrowserGlobals() {
  const values = new Map([['miobot_autosave', '0']]);
  const globals = {
    window: { location: { origin: 'http://panel.test' }, setTimeout, clearTimeout },
    localStorage: {
      getItem: key => values.get(String(key)) ?? null,
      setItem: (key, value) => values.set(String(key), String(value)),
      removeItem: key => values.delete(String(key)),
    },
  };
  const descriptors = Object.entries(globals).map(([name, value]) => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    return [name, descriptor];
  });
  return () => {
    for (const [name, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  };
}

// Keep the real axios client, interceptors and JSON serialization. Only transport
// is replaced, so each response can be delivered in a deliberate order.
function deferredTransport(client) {
  const requests = [];
  let changed = deferred();
  const originalAdapter = client.defaults.adapter;
  client.defaults.adapter = config => {
    const response = deferred();
    requests.push({
      method: config.method,
      url: config.url,
      body: JSON.parse(config.data),
      respond(data) {
        response.resolve({ data, status: 200, statusText: 'OK', headers: {}, config });
      },
    });
    const previous = changed;
    changed = deferred();
    previous.resolve();
    return response.promise;
  };
  return {
    requests,
    async requestAt(index) {
      while (requests.length <= index) await changed.promise;
      return requests[index];
    },
    restore() { client.defaults.adapter = originalAdapter; },
  };
}

function savedResponse(request, revision, extra = {}) {
  return { config: request.body.config, revision, persisted: true, ...extra };
}

test('web-panel config store: runtime save lifecycle', { timeout: 30_000 }, async t => {
  const restoreGlobals = installBrowserGlobals();
  let server;
  t.after(async () => {
    try { await server?.close(); } finally { restoreGlobals(); }
  });

  const { createServer } = await import(pathToFileURL(panelRequire.resolve('vite')).href);
  server = await createServer({
    root: panelRoot,
    configFile: false,
    appType: 'custom',
    logLevel: 'error',
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  const [piniaModule, configModule, authModule, apiModule] = await Promise.all([
    server.ssrLoadModule('pinia'),
    server.ssrLoadModule('/src/stores/config.ts'),
    server.ssrLoadModule('/src/stores/auth.ts'),
    server.ssrLoadModule('/src/api/client.ts'),
  ]);
  const { createPinia, setActivePinia, disposePinia } = piniaModule;

  function setup(subtest) {
    const pinia = createPinia();
    setActivePinia(pinia);
    const store = configModule.useConfigStore(pinia);
    const auth = authModule.useAuthStore(pinia);
    const transport = deferredTransport(apiModule.default);
    subtest.after(() => {
      store.reset();
      disposePinia(pinia);
      setActivePinia(undefined);
      transport.restore();
    });
    store.applyServerConfig({ config: { llm: { chatModel: 'initial' } }, revision: 1 });
    return { store, auth, ...transport };
  }

  await t.test('concurrent saves share one request and both wait for its result', async subtest => {
    const { store, requests, requestAt } = setup(subtest);
    store.config.llm.chatModel = 'edited';
    const settled = [];
    const first = store.save().then(result => { settled.push('first'); return result; });
    const second = store.save().then(result => { settled.push('second'); return result; });
    const request = await requestAt(0);
    await nextTurn();

    assert.equal(requests.length, 1);
    assert.equal(request.method, 'post');
    assert.equal(request.url, '/config');
    assert.equal(request.body.revision, 1);
    assert.equal(request.body.config.llm.chatModel, 'edited');
    assert.deepEqual(settled, []);
    assert.equal(store.saving, true);
    assert.equal(store.dirty, true);

    request.respond(savedResponse(request, 2));
    const [firstResult, secondResult] = await Promise.all([first, second]);
    assert.equal(firstResult.ok, true);
    assert.strictEqual(firstResult, secondResult);
    assert.equal(requests.length, 1);
    assert.equal(store.revision, 2);
    assert.equal(store.saving, false);
    assert.equal(store.dirty, false);
  });

  await t.test('edits during a save are submitted again before any caller finishes', async subtest => {
    const { store, requests, requestAt } = setup(subtest);
    store.config.llm.chatModel = 'first-edit';
    const settled = [];
    const first = store.save().then(result => { settled.push('first'); return result; });
    const earlierRequest = await requestAt(0);

    store.config.llm.chatModel = 'edited-during-save';
    const second = store.save().then(result => { settled.push('second'); return result; });
    await nextTurn();
    assert.equal(requests.length, 1);
    assert.equal(earlierRequest.body.config.llm.chatModel, 'first-edit');
    earlierRequest.respond(savedResponse(earlierRequest, 2, { hotReload: { step: 'earlier' } }));

    const laterRequest = await requestAt(1);
    const flush = store.flushSave().then(result => { settled.push('flush'); return result; });
    await nextTurn();
    assert.equal(requests.length, 2);
    assert.equal(laterRequest.body.revision, 2);
    assert.equal(laterRequest.body.config.llm.chatModel, 'edited-during-save');
    assert.equal(store.config.llm.chatModel, 'edited-during-save');
    assert.equal(store.saving, true);
    assert.equal(store.dirty, true);
    assert.deepEqual(settled, []);

    laterRequest.respond(savedResponse(laterRequest, 3, { hotReload: { step: 'latest' } }));
    const results = await Promise.all([first, second, flush]);
    for (const result of results) {
      assert.equal(result.ok, true);
      assert.equal(result.hotReload.step, 'latest');
      assert.strictEqual(result, results[0]);
    }
    assert.equal(requests.length, 2);
    assert.equal(store.config.llm.chatModel, 'edited-during-save');
    assert.equal(store.revision, 3);
    assert.equal(store.saving, false);
    assert.equal(store.dirty, false);
  });

  await t.test('reset prevents an old response from overwriting or releasing a new save', async subtest => {
    const { store, auth, requests, requestAt } = setup(subtest);
    store.config.llm.chatModel = 'old-session-edit';
    const oldSave = store.save();
    const oldRequest = await requestAt(0);

    store.reset();
    assert.equal(store.config, null);
    assert.equal(store.revision, 0);
    assert.equal(store.saving, false);
    assert.equal(store.dirty, false);
    store.applyServerConfig({
      config: { llm: { chatModel: 'new-session' } },
      revision: 10,
      auth: { token: 'new-session-token' },
    });
    store.config.llm.chatModel = 'new-session-edit';
    const settled = [];
    const newSave = store.save().then(result => { settled.push('new'); return result; });
    const newRequest = await requestAt(1);
    assert.equal(newRequest.body.revision, 10);
    assert.equal(newRequest.body.config.llm.chatModel, 'new-session-edit');

    oldRequest.respond(savedResponse(oldRequest, 99, { auth: { token: 'stale-token' } }));
    assert.equal((await oldSave).ok, false);
    assert.equal(store.config.llm.chatModel, 'new-session-edit');
    assert.equal(store.revision, 10);
    assert.equal(auth.token, 'new-session-token');
    assert.equal(localStorage.getItem('miobot_token'), 'new-session-token');
    assert.equal(store.saving, true);
    assert.equal(store.saveTone, 'saving');
    assert.equal(store.dirty, true);

    const joinedSave = store.save().then(result => { settled.push('joined'); return result; });
    await nextTurn();
    assert.equal(requests.length, 2);
    assert.deepEqual(settled, []);
    newRequest.respond(savedResponse(newRequest, 11));
    const [newResult, joinedResult] = await Promise.all([newSave, joinedSave]);
    assert.equal(newResult.ok, true);
    assert.strictEqual(newResult, joinedResult);
    assert.equal(store.config.llm.chatModel, 'new-session-edit');
    assert.equal(store.revision, 11);
    assert.equal(store.saving, false);
    assert.equal(store.dirty, false);
    assert.equal(requests.length, 2);
  });
});
