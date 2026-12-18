import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { main, readEnv, updateEnv } from '../scripts/qdrant-memory-cutover.mjs';

function temporaryDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'miobot-qdrant-env-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('EnvironmentFile quoting round-trips and updateEnv writes real LF separators', t => {
  const directory = temporaryDirectory(t);
  const file = path.join(directory, 'miobot.env');
  fs.writeFileSync(file, [
    '# keep this comment',
    "QDRANT_URL='https://qdrant.example.test:6333'",
    'QDRANT_API_KEY="  old $ key with spaces  "',
    'KEEP=before',
    '',
  ].join('\n'));

  const initial = readEnv(file).values;
  assert.equal(initial.QDRANT_URL, 'https://qdrant.example.test:6333');
  assert.equal(initial.QDRANT_API_KEY, '  old $ key with spaces  ');

  const apiKey = '  new $ key with "quotes" # and = signs \\ slash  ';
  const url = 'https://qdrant.example.test:6334';
  updateEnv(file, { QDRANT_URL: url, QDRANT_API_KEY: apiKey, QDRANT_COLLECTION: 'memory-prod' });

  const written = fs.readFileSync(file, 'utf8');
  assert.ok(written.includes('\nKEEP=before\n'));
  assert.ok(!written.includes('\\n'), 'must write newline characters, not literal backslash-n text');
  assert.equal(written.endsWith('\n'), true);
  assert.deepEqual({ ...readEnv(file).values }, {
    KEEP: 'before',
    QDRANT_URL: url,
    QDRANT_API_KEY: apiKey,
    QDRANT_COLLECTION: 'memory-prod',
  });
  assert.ok(written.includes('$ key with'), 'systemd must receive a literal dollar sign');
});

test('check mode accepts quoted credentials without printing the API key or running cutover commands', async t => {
  const directory = temporaryDirectory(t);
  const file = path.join(directory, 'miobot.env');
  const source = path.join(directory, 'memory');
  fs.mkdirSync(source);
  const apiKey = 'secret $ key with spaces';
  fs.writeFileSync(file, [
    "QDRANT_URL='http://qdrant.example.test:6333'",
    'QDRANT_API_KEY="' + apiKey + '"',
  ].join('\n') + '\n');

  const fetchCalls = [];
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    fetchCalls.push({ url: String(url), apiKey: init.headers?.['api-key'] });
    if (String(url).endsWith('/points/count')) return new Response(JSON.stringify({ result: { count: 0 } }), { status: 200 });
    return new Response(JSON.stringify({ result: { config: { params: { vectors: { size: 1536 } } } } }), { status: 200 });
  });
  const output = [];
  t.mock.method(console, 'log', (...args) => output.push(args.join(' ')));
  t.mock.method(console, 'error', (...args) => output.push(args.join(' ')));

  await main(['--env-file', file, '--source', source, '--collection', 'memory-test', '--dimensions', '1536']);

  assert.equal(fetchCalls.length, 2);
  assert.equal(fetchCalls[0].apiKey, apiKey);
  assert.equal(output.join('\n').includes(apiKey), false);
  assert.equal(output.join('\n').includes('QDRANT_API_KEY='), false);
});

test('a failed temporary write keeps the previous environment file intact', t => {
  const directory = temporaryDirectory(t);
  const file = path.join(directory, 'miobot.env');
  const original = 'KEEP=before\nQDRANT_API_KEY="old"\n';
  fs.writeFileSync(file, original);
  const writeFileSync = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (target, ...args) => {
    if (String(target).includes('.qdrant-')) throw new Error('simulated env write failure');
    return writeFileSync.call(fs, target, ...args);
  });

  assert.throws(() => updateEnv(file, { QDRANT_API_KEY: 'new' }), /simulated env write failure/);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.deepEqual(fs.readdirSync(directory), ['miobot.env']);
});

test('a failed atomic rename keeps the previous environment file intact', t => {
  const directory = temporaryDirectory(t);
  const file = path.join(directory, 'miobot.env');
  const original = 'KEEP=before\nQDRANT_API_KEY="old"\n';
  fs.writeFileSync(file, original);
  const renameSync = fs.renameSync;
  t.mock.method(fs, 'renameSync', (target, destination) => {
    if (String(target).includes('.qdrant-')) throw new Error('simulated env rename failure');
    return renameSync.call(fs, target, destination);
  });

  assert.throws(() => updateEnv(file, { QDRANT_API_KEY: 'new' }), /simulated env rename failure/);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.deepEqual(fs.readdirSync(directory), ['miobot.env']);
});
