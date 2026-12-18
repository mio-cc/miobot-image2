import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const panelRoot = fileURLToPath(new URL('../web-panel/', import.meta.url));
const panelRequire = createRequire(new URL('../web-panel/package.json', import.meta.url));

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((done, fail) => {
        resolve = done;
        reject = fail;
    });
    return { promise, resolve, reject };
}

function installBrowserGlobals() {
    const globals = {
        window: { location: { origin: 'http://panel.test' } },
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

function deferredTransport(client) {
    const requests = [];
    const originalAdapter = client.defaults.adapter;
    client.defaults.adapter = config => {
        const response = deferred();
        const request = {
            method: String(config.method || 'get').toUpperCase(),
            url: config.url,
            body: config.data ? JSON.parse(config.data) : undefined,
            respond(data, status = 200, headers = {}) {
                response.resolve({ data, status, statusText: status === 304 ? 'Not Modified' : 'OK', headers, config });
            },
            fail(error = new Error('simulated request failure')) {
                response.reject(error);
            },
        };
        requests.push(request);
        return response.promise;
    };
    return {
        requests,
        async requestAt(index) {
            while (requests.length <= index) await nextTurn();
            return requests[index];
        },
        restore() {
            client.defaults.adapter = originalAdapter;
        },
    };
}

test('web-panel capabilities ignores stale async responses', { timeout: 30_000 }, async t => {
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
    const [piniaModule, capabilitiesModule, apiModule] = await Promise.all([
        server.ssrLoadModule('pinia'),
        server.ssrLoadModule('/src/stores/capabilities.ts'),
        server.ssrLoadModule('/src/api/client.ts'),
    ]);
    const { createPinia, setActivePinia, disposePinia } = piniaModule;

    function setup(subtest) {
        const pinia = createPinia();
        setActivePinia(pinia);
        const store = capabilitiesModule.useCapabilityStore(pinia);
        const transport = deferredTransport(apiModule.default);
        subtest.after(() => {
            store.reset();
            disposePinia(pinia);
            setActivePinia(undefined);
            transport.restore();
        });
        return { store, ...transport };
    }

    await t.test('reset invalidates old health, registry and resolve responses', async subtest => {
        const { store, requests, requestAt } = setup(subtest);
        const oldHealth = store.refresh(true);
        const oldRegistry = store.refreshRegistry(true);
        const oldResolve = store.resolve(0, 'old-session-model');
        const [healthRequest, registryRequest, resolveRequest] = await Promise.all([
            requestAt(0), requestAt(1), requestAt(2),
        ]);

        store.reset();
        healthRequest.respond({
            bindings: [{ key: 'stale', model: 'old-session-model', operations: ['stale'], enabled: true, ok: true }],
            labels: { stale: '旧会话' },
        });
        registryRequest.respond({
            capabilities: [{ id: 'stale.registry', name: '旧注册表', provider: 'stale' }],
        });
        resolveRequest.respond({ resolved: { operations: ['stale.resolve'] } });

        assert.equal(await oldHealth, undefined);
        assert.equal(await oldRegistry, undefined);
        assert.equal(await oldResolve, undefined);
        assert.deepEqual(store.bindings, []);
        assert.deepEqual(store.labels, {});
        assert.deepEqual(store.registry, []);
        assert.deepEqual(store.capabilitiesOf('old-session-model'), []);
        assert.equal(store.lastCheckedAt, '');
        assert.equal(store.error, '');
        assert.equal(store.registryError, '');
        assert.equal(store.loading, false);
        assert.equal(store.registryLoading, false);
    });

    await t.test('later requests win and stale errors do not clear or replace them', async subtest => {
        const { store, requests, requestAt } = setup(subtest);

        const oldHealth = store.refresh(true);
        const newHealth = store.refresh(true);
        const oldHealthRequest = await requestAt(0);
        const newHealthRequest = await requestAt(1);
        newHealthRequest.respond({
            bindings: [{ key: 'new', model: 'new-model', operations: ['chat'], enabled: true, ok: true }],
            labels: { chat: '对话' },
        });
        await newHealth;
        assert.equal(store.bindings[0].key, 'new');
        assert.deepEqual(store.capabilitiesOf('new-model'), ['chat']);
        oldHealthRequest.fail(new Error('stale health failure'));
        await oldHealth;
        assert.equal(store.error, '');
        assert.equal(store.bindings[0].key, 'new');
        assert.ok(requests.length >= 2);

        const oldRegistry = store.refreshRegistry(true);
        const newRegistry = store.refreshRegistry(true);
        const oldRegistryRequest = await requestAt(2);
        const newRegistryRequest = await requestAt(3);
        newRegistryRequest.respond({
            capabilities: [{ id: 'new.registry', name: '新注册表', provider: 'test' }],
        }, 200, { etag: 'new-etag' });
        await newRegistry;
        assert.deepEqual(store.registry.map(item => item.id), ['new.registry']);
        oldRegistryRequest.fail(new Error('stale registry failure'));
        await oldRegistry;
        assert.equal(store.registryError, '');
        assert.deepEqual(store.registry.map(item => item.id), ['new.registry']);

        const oldResolve = store.resolve(0, 'same-model');
        const newResolve = store.resolve(1, 'same-model');
        const oldResolveRequest = await requestAt(4);
        const newResolveRequest = await requestAt(5);
        newResolveRequest.respond({ resolved: { operations: ['latest'] } });
        assert.deepEqual(await newResolve, ['latest']);
        oldResolveRequest.respond({ resolved: { operations: ['stale'] } });
        assert.equal(await oldResolve, undefined);
        assert.deepEqual(store.capabilitiesOf('same-model'), ['latest']);
    });

    await t.test('different models may resolve concurrently without cross-talk', async subtest => {
        const { store, requestAt } = setup(subtest);
        const first = store.resolve(0, 'model-a');
        const second = store.resolve(0, 'model-b');
        const firstRequest = await requestAt(0);
        const secondRequest = await requestAt(1);
        secondRequest.respond({ resolved: { operations: ['image.generate'] } });
        firstRequest.respond({ resolved: { operations: ['chat'] } });
        assert.deepEqual(await Promise.all([first, second]), [['chat'], ['image.generate']]);
        assert.deepEqual(store.capabilitiesOf('model-a'), ['chat']);
        assert.deepEqual(store.capabilitiesOf('model-b'), ['image.generate']);
    });
});
