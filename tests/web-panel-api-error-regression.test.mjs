import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const panelRoot = fileURLToPath(new URL('../web-panel/', import.meta.url));
const panelRequire = createRequire(new URL('../web-panel/package.json', import.meta.url));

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

test('web-panel api errorMessage normalizes structured and nested errors', { timeout: 30_000 }, async t => {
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
  const { errorMessage } = await server.ssrLoadModule('/src/api/client.ts');

  await t.test('prefers a structured backend message and preserves the Axios response', () => {
    const error = {
      isAxiosError: true,
      message: 'Request failed with status code 422',
      response: {
        status: 422,
        data: { error: { code: 'validation_failed', message: '配置内容无效' } },
      },
    };

    assert.equal(errorMessage(error), '配置内容无效');
    assert.equal(error.response.status, 422);
    assert.equal(error.isAxiosError, true);
  });

  await t.test('supports string error and message payloads', () => {
    assert.equal(errorMessage({ response: { status: 400, data: { error: '参数错误' } } }), '参数错误');
    assert.equal(errorMessage({ response: { status: 400, data: { message: '请求体缺少字段' } } }), '请求体缺少字段');
    assert.equal(errorMessage(new Error('网络连接失败')), '网络连接失败');
  });

  await t.test('walks nested response payloads without object coercion', () => {
    const nested = {
      message: 'Request failed',
      response: {
        status: 502,
        data: {
          response: {
            data: { error: { code: 'upstream_failed', message: '上游服务不可用' } },
          },
        },
      },
    };

    assert.equal(errorMessage(nested), '上游服务不可用');
    assert.doesNotMatch(errorMessage({ response: { data: { error: { code: 'only_code' } } } }), /\[object Object\]/);
    assert.equal(errorMessage({ response: { data: { error: { code: 'only_code' } } } }), 'only_code');
    assert.equal(errorMessage({ response: { data: { error: {} } } }, '自定义失败'), '自定义失败');
  });
});
