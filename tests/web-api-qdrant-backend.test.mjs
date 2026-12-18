import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { createWebApi, derivePanelToken } from '../dist/packages/web-api/src/index.js';

const compiled = readFileSync(new URL('../dist/packages/web-api/src/index.js', import.meta.url), 'utf8');
const helperStart = compiled.indexOf('\nfunction decodeEnvironmentValue(');
const helperEnd = compiled.indexOf('\nfunction redactUrl(', helperStart);
assert.ok(helperStart >= 0 && helperEnd > helperStart, 'environment helpers exist in the built module');
// Exercise the private compiled helpers without adding production exports.
const { encodeEnvironmentValue, decodeEnvironmentValue } = runInNewContext(
  compiled.slice(helperStart, helperEnd) + '\n({ encodeEnvironmentValue, decodeEnvironmentValue });',
);

function makeApi() {
  const seed = 'qdrant-backend-regression';
  return {
    api: createWebApi({ initialConfig: { panel: { passwordSeed: seed } } }),
    headers: { authorization: 'Bearer ' + derivePanelToken(seed) },
  };
}

function setEnvironment(t, values) {
  const previous = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]));
  Object.assign(process.env, values);
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

test('Qdrant GET backend joins root and prefixed base URLs with one slash', async (t) => {
  const { api, headers } = makeApi();
  const credential = 'local-fixture-only';
  setEnvironment(t, {
    MIOBOT_MEMORY_BACKEND: 'qdrant', QDRANT_URL: '',
    QDRANT_API_KEY: credential, QDRANT_COLLECTION: 'memory-regression',
  });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    calls.push(String(input));
    assert.ok(init.headers['api-key'] === credential, 'credentials are forwarded unchanged');
    const count = String(input).endsWith('/points/count');
    return Response.json({ result: count ? { count: 7 } : { config: { params: { vectors: { size: 3 } } } } });
  });
  for (const [base, expectedBase] of [
    ['http://qdrant.example.test:6333', 'http://qdrant.example.test:6333'],
    ['http://qdrant.example.test:6333/', 'http://qdrant.example.test:6333'],
    ['http://qdrant.example.test:6333///', 'http://qdrant.example.test:6333'],
    ['https://qdrant.example.test/proxy///', 'https://qdrant.example.test/proxy'],
  ]) {
    process.env.QDRANT_URL = base;
    calls.length = 0;
    const response = await api.handle({ method: 'GET', path: '/api/orchestration/memory/backend', headers });
    assert.equal(response.status, 200);
    assert.equal(response.body.reachable, true);
    assert.equal(response.body.vectorSize, 3);
    assert.equal(response.body.points, 7);
    assert.deepEqual(calls, [
      expectedBase + '/collections/memory-regression',
      expectedBase + '/collections/memory-regression/points/count',
    ]);
    assert.ok(!JSON.stringify(response.body).includes(credential), 'status does not expose credentials');
  }
});

test('EnvironmentFile values round-trip quotes, backslash runs and literal special characters', () => {
  const slash = '\\';
  const values = [
    '', 'https://qdrant.example.test:6333/path?x=1&y=2', ' leading and trailing spaces ',
    "single' and double\" quotes",
    ...Array.from({ length: 5 }, (_, index) =>
      slash.repeat(index + 1) + '"' + '$` #;|&=空\t' + slash.repeat(index + 1)),
  ];
  for (const value of values) {
    assert.ok(decodeEnvironmentValue(encodeEnvironmentValue(value)) === value, 'quoted values round-trip without loss');
  }
  const singleQuoted = '  path' + slash + 'folder "quoted" $HOME `literal` #;  ';
  assert.ok(decodeEnvironmentValue("  '" + singleQuoted + "'  ") === singleQuoted, 'single quotes preserve literal content');
  const escaped = '"' + slash + '$HOME ' + slash + '`literal' + slash + '` '
    + slash + slash + ' ' + slash + '" ' + slash + 'q ' + slash + 'n"';
  const expected = '$HOME `literal` ' + slash + ' " ' + slash + 'q ' + slash + 'n';
  assert.ok(decodeEnvironmentValue(escaped) === expected, 'double quotes decode shell escapes while preserving unknown escapes');
  assert.ok(encodeEnvironmentValue('$HOME `literal`') === '"$HOME `literal`"', 'systemd does not require escaping dollar signs or backticks');
});

test('Qdrant POST writes quoted EnvironmentFile values with real line breaks', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'miobot-qdrant-env-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const envFile = path.join(directory, 'miobot.env');
  setEnvironment(t, { MIOBOT_ENV_FILE: envFile });
  const { api, headers } = makeApi();
  const value = ['fixture ', '\\', '"', "'", '$HOME', '`literal`', '#;&= 空'].join('');
  const body = { backend: 'qdrant', qdrantUrl: 'https://qdrant.example.test:6333///', collection: 'memory-regression' };
  const saved = await api.handle({ method: 'POST', path: '/api/orchestration/memory/backend', headers, body: { ...body, apiKey: value } });
  assert.equal(saved.status, 200);
  assert.ok(!JSON.stringify(saved.body).includes(value), 'save response does not expose credentials');
  const content = await readFile(envFile, 'utf8');
  assert.ok(content.endsWith('\n'), 'EnvironmentFile has a final newline');
  const lines = content.trimEnd().split('\n');
  assert.equal(lines.length, 4);
  assert.ok(lines.includes('QDRANT_URL=https://qdrant.example.test:6333'), 'saved URL matches the GET base URL convention');
  const keyLine = lines.find((line) => line.startsWith('QDRANT_API_KEY='));
  assert.ok(keyLine !== undefined, 'credential has a separate assignment');
  assert.ok(decodeEnvironmentValue(keyLine.slice('QDRANT_API_KEY='.length)) === value, 'stored credential decodes without loss');
  const retained = await api.handle({ method: 'POST', path: '/api/orchestration/memory/backend', headers, body });
  assert.equal(retained.status, 200);
  assert.equal(retained.body.configured, true);
});
