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

function deferredTransport(client) {
    const requests = [];
    const originalAdapter = client.defaults.adapter;
    client.defaults.adapter = config => {
        const response = deferred();
        requests.push({
            method: String(config.method || 'get').toUpperCase(),
            url: config.url,
            respond(data) {
                response.resolve({ data, status: 200, statusText: 'OK', headers: {}, config });
            },
            fail(error = new Error('simulated request failure')) {
                response.reject(error);
            },
        });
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

function serverConfig(llmModel, botMode, panelTitle) {
    return {
        llm: { chatModel: llmModel },
        bot: { replyMode: botMode },
        panel: { title: panelTitle },
    };
}

test('web-panel config refresh preserves edits that were already dirty', { timeout: 30_000 }, async t => {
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
        store.applyServerConfig({
            config: serverConfig('initial-model', 'initial-mode', 'initial-title'),
            revision: 1,
            auth: { token: 'initial-token', usingDefaultPassword: false },
        });
        return { store, auth, ...transport };
    }

    await t.test('keeps the dirty section even when the refresh has no intervening edit', async subtest => {
        const { store, auth, requestAt } = setup(subtest);
        store.config.llm.chatModel = 'local-unsaved-model';
        assert.equal(store.dirty, true);

        const refreshing = store.fetchConfig();
        const request = await requestAt(0);
        request.respond({
            config: serverConfig('server-model', 'server-mode', 'server-title'),
            revision: 2,
            auth: { token: 'refreshed-token', usingDefaultPassword: true },
        });

        await refreshing;
        assert.equal(store.config.llm.chatModel, 'local-unsaved-model');
        assert.equal(store.config.bot.replyMode, 'server-mode');
        assert.equal(store.config.panel.title, 'server-title');
        assert.deepEqual(store.dirtySections, ['模型']);
        assert.equal(store.revision, 2);
        assert.equal(auth.token, 'refreshed-token');
        assert.equal(auth.usingDefaultPassword, true);
    });

    await t.test('keeps the existing full refresh when no edit was dirty at request start', async subtest => {
        const { store, requestAt } = setup(subtest);
        const refreshing = store.fetchConfig();
        const request = await requestAt(0);
        request.respond({
            config: serverConfig('server-model', 'server-mode', 'server-title'),
            revision: 2,
        });

        await refreshing;
        assert.equal(store.config.llm.chatModel, 'server-model');
        assert.equal(store.config.bot.replyMode, 'server-mode');
        assert.equal(store.config.panel.title, 'server-title');
        assert.equal(store.revision, 2);
        assert.equal(store.dirty, false);
    });

    await t.test('still protects an edit made while a clean refresh is in flight', async subtest => {
        const { store, requestAt } = setup(subtest);
        const refreshing = store.fetchConfig();
        const request = await requestAt(0);
        store.config.llm.chatModel = 'typed-during-refresh';
        request.respond({
            config: serverConfig('server-model', 'server-mode', 'server-title'),
            revision: 2,
        });

        await refreshing;
        assert.equal(store.config.llm.chatModel, 'typed-during-refresh');
        assert.equal(store.revision, 1);
        assert.equal(store.dirty, true);
    });

    await t.test('keeps later concurrent refresh responses authoritative', async subtest => {
        const { store, requestAt } = setup(subtest);
        const stale = store.fetchConfig();
        const staleRequest = await requestAt(0);
        const latest = store.fetchConfig();
        const latestRequest = await requestAt(1);

        latestRequest.respond({
            config: serverConfig('latest-model', 'latest-mode', 'latest-title'),
            revision: 3,
        });
        await latest;
        assert.equal(store.config.llm.chatModel, 'latest-model');
        assert.equal(store.revision, 3);

        staleRequest.respond({
            config: serverConfig('stale-model', 'stale-mode', 'stale-title'),
            revision: 2,
        });
        await assert.rejects(stale, error => error?.name === 'AbortError');
        assert.equal(store.config.llm.chatModel, 'latest-model');
        assert.equal(store.config.bot.replyMode, 'latest-mode');
        assert.equal(store.revision, 3);
        assert.equal(store.dirty, false);
    });
});
