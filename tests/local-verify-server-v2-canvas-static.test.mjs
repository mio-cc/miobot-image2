import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import fssync from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const integratedCanvasRoot = path.join(projectRoot, 'apps', 'panel', 'static', 'canvas');
const workspaceCanvasRoot = path.join(projectRoot, 'web-canvas', 'apps', 'web', 'dist');

function hasIndex(root) {
  try {
    return fssync.statSync(root).isDirectory()
      && fssync.statSync(path.join(root, 'index.html')).isFile();
  } catch {
    return false;
  }
}

async function getFreePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function startServer(t, { staticRoot } = {}) {
  const runtime = await fs.mkdtemp(path.join(os.tmpdir(), 'miobot-v2-canvas-static-'));
  const port = await getFreePort();
  const stderrRef = { value: '' };
  const env = {
    ...process.env,
    MIOBOT_RUNTIME_DIR: runtime,
    MIOBOT_PORT: String(port),
    MIOBOT_HOST: '127.0.0.1',
  };
  delete env.MIOBOT_CANVAS_STATIC_DIR;
  if (staticRoot) env.MIOBOT_CANVAS_STATIC_DIR = staticRoot;

  const child = spawn(process.execPath, ['scripts/local-verify-server-v2.mjs'], {
    cwd: projectRoot,
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.stderr.on('data', (chunk) => { stderrRef.value += chunk.toString(); });

  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGTERM');
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5000))]);
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
    await fs.rm(runtime, { recursive: true, force: true });
  });

  const base = 'http://127.0.0.1:' + port;
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(base + '/canvas-api/health');
      if (response.ok) return { base, child, stderrRef };
    } catch {
      // The launcher is still starting.
    }
    if (child.exitCode !== null) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('v2 launcher did not start: ' + stderrRef.value.slice(-1000));
}

test('v2 serves the workspace canvas build under /canvas when no integrated copy exists', {
  skip: !hasIndex(integratedCanvasRoot) && !hasIndex(workspaceCanvasRoot)
    ? 'Build web-canvas first (pnpm --dir web-canvas build).'
    : false,
}, async (t) => {
  // The deployed integrated path stays first for backwards compatibility; isolated
  // workspace builds fall back to web-canvas/apps/web/dist.
  const expectedRoot = hasIndex(integratedCanvasRoot) ? integratedCanvasRoot : workspaceCanvasRoot;
  const sourceHtml = await fs.readFile(path.join(expectedRoot, 'index.html'), 'utf8');
  const { base } = await startServer(t);

  const redirect = await fetch(base + '/canvas', { redirect: 'manual' });
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get('location'), '/canvas/');

  const response = await fetch(base + '/canvas/');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/html/);
  assert.equal(response.headers.get('cache-control'), 'no-cache');
  const html = await response.text();
  assert.match(html, /<title>Mio 图像画布<\/title>/);
  assert.match(html, /<div id="root"><\/div>/);

  const script = sourceHtml.match(/src="(\/assets\/[^\"]+\.js)"/);
  assert.ok(script, 'canvas build should reference a fingerprinted JavaScript asset');
  const servedScriptPath = script[1].replace(/^\/assets\//, '/canvas/assets/');
  assert.ok(html.includes('src="' + servedScriptPath + '"'), 'entry HTML should rebase root assets under /canvas');
  const scriptResponse = await fetch(new URL(servedScriptPath, base));
  assert.equal(scriptResponse.status, 200);
  assert.match(scriptResponse.headers.get('content-type'), /^text\/javascript/);
  assert.equal(scriptResponse.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.equal(await scriptResponse.text(), await fs.readFile(path.join(expectedRoot, 'assets', script[1].slice('/assets/'.length)), 'utf8'));

  const deepLink = await fetch(base + '/canvas/projects/example');
  assert.equal(deepLink.status, 200);
  assert.match(await deepLink.text(), /<div id="root"><\/div>/);
});

test('v2 accepts an explicit canvas static directory for integrated page deployments', async (t) => {
  const staticRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'miobot-configured-canvas-'));
  await fs.mkdir(path.join(staticRoot, 'assets'));
  await fs.writeFile(path.join(staticRoot, 'index.html'), [
    '<!doctype html><html><head><title>Configured canvas</title></head>',
    '<body><div id="root"></div><script type="module" src="/assets/app-12345678.js"></script></body></html>',
  ].join(''), 'utf8');
  await fs.writeFile(path.join(staticRoot, 'assets', 'app-12345678.js'), 'window.canvasConfigured = true;', 'utf8');
  t.after(() => fs.rm(staticRoot, { recursive: true, force: true }));

  const { base } = await startServer(t, { staticRoot });
  const response = await fetch(base + '/canvas/');
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /<title>Configured canvas<\/title>/);
  assert.match(html, /src="\/canvas\/assets\/app-12345678\.js"/);

  const asset = await fetch(base + '/canvas/assets/app-12345678.js');
  assert.equal(asset.status, 200);
  assert.equal(await asset.text(), 'window.canvasConfigured = true;');
});
