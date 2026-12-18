import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const panelRoot = fileURLToPath(new URL('../web-panel/', import.meta.url));
const panelRequire = createRequire(new URL('../web-panel/package.json', import.meta.url));

function installBrowserGlobals() {
    const values = new Map();
    const fetchCalls = [];
    let fetchImpl = async () => ({ ok: true, status: 200, statusText: 'OK' });
    const globals = {
        window: { location: { origin: 'http://panel.test' } },
        localStorage: {
            getItem: key => values.get(String(key)) ?? null,
            setItem: (key, value) => values.set(String(key), String(value)),
            removeItem: key => values.delete(String(key)),
        },
        fetch: (input, init) => {
            fetchCalls.push({ input, init });
            return fetchImpl(input, init);
        },
    };
    const descriptors = Object.entries(globals).map(([name, value]) => {
        const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
        Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
        return [name, descriptor];
    });
    return {
        values,
        fetchCalls,
        setFetchImplementation(next) { fetchImpl = next; },
        restore() {
            for (const [name, descriptor] of descriptors) {
                if (descriptor) Object.defineProperty(globalThis, name, descriptor);
                else delete globalThis[name];
            }
        },
    };
}

function response(status, statusText = '') {
    return { ok: status >= 200 && status < 300, status, statusText };
}

test('web-panel auth store: logout keeps local cleanup compatible with legacy services', { timeout: 30_000 }, async t => {
    const browser = installBrowserGlobals();
    let server;
    t.after(async () => {
        try { await server?.close(); } finally { browser.restore(); }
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
    const [piniaModule, authModule] = await Promise.all([
        server.ssrLoadModule('pinia'),
        server.ssrLoadModule('/src/stores/auth.ts'),
    ]);
    const { createPinia, setActivePinia, disposePinia } = piniaModule;

    function setup(subtest) {
        browser.values.set('miobot_token', 'session-token');
        const pinia = createPinia();
        setActivePinia(pinia);
        const auth = authModule.useAuthStore(pinia);
        auth.isAuthenticated = true;
        auth.usingDefaultPassword = true;
        auth.loginError = '旧的登录提示';
        subtest.after(() => {
            disposePinia(pinia);
            setActivePinia(undefined);
        });
        return auth;
    }

    await t.test('keeps the normal server logout request and clears local auth state first', async subtest => {
        const auth = setup(subtest);
        let resolveRequest;
        browser.setFetchImplementation(() => new Promise(resolve => { resolveRequest = resolve; }));

        const pending = auth.logout();
        assert.equal(auth.token, '');
        assert.equal(browser.values.has('miobot_token'), false);
        assert.equal(auth.isAuthenticated, false);
        assert.equal(auth.usingDefaultPassword, false);
        assert.equal(auth.loginError, '');
        assert.equal(browser.fetchCalls.length, 1);
        assert.equal(browser.fetchCalls[0].input, 'http://panel.test/api/logout');
        assert.deepEqual(browser.fetchCalls[0].init, { method: 'POST', credentials: 'same-origin' });

        resolveRequest(response(204, 'No Content'));
        assert.deepEqual(await pending, { ok: true, status: 'cleared' });
    });

    for (const status of [404, 405, 501]) {
        await t.test(`treats legacy logout response ${status} as a successful local logout`, async subtest => {
            const auth = setup(subtest);
            browser.setFetchImplementation(async () => response(status, 'Not Implemented'));

            const result = await auth.logout();
            assert.deepEqual(result, { ok: true, status: 'legacy' });
            assert.equal(auth.token, '');
            assert.equal(auth.isAuthenticated, false);
            assert.equal(auth.usingDefaultPassword, false);
            assert.equal(auth.loginError, '');
        });
    }

    await t.test('treats a network failure as local logout without a stale UI error', async subtest => {
        const auth = setup(subtest);
        browser.setFetchImplementation(async () => { throw new TypeError('Failed to fetch'); });

        assert.deepEqual(await auth.logout(), { ok: true, status: 'unavailable' });
        assert.equal(auth.token, '');
        assert.equal(auth.isAuthenticated, false);
        assert.equal(auth.usingDefaultPassword, false);
        assert.equal(auth.loginError, '');
    });

    await t.test('surfaces an unexpected server failure after local cleanup', async subtest => {
        const auth = setup(subtest);
        browser.setFetchImplementation(async () => response(503, 'Service Unavailable'));

        const result = await auth.logout();
        assert.deepEqual(result, {
            ok: false,
            status: 'error',
            error: '退出登录失败（HTTP 503）',
        });
        assert.equal(auth.token, '');
        assert.equal(auth.isAuthenticated, false);
        assert.equal(auth.usingDefaultPassword, false);
        assert.equal(auth.loginError, '退出登录失败（HTTP 503）');
    });
});
