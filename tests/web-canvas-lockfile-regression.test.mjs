import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const repositoryRoot = path.resolve(import.meta.dirname, '..');
const canvasRoot = path.join(repositoryRoot, 'web-canvas');
const packageJson = JSON.parse(fs.readFileSync(path.join(canvasRoot, 'package.json'), 'utf8'));
const workspaceYaml = fs.readFileSync(path.join(canvasRoot, 'pnpm-workspace.yaml'), 'utf8');
const lockfile = fs.readFileSync(path.join(canvasRoot, 'pnpm-lock.yaml'), 'utf8');

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function importerBlock(name) {
  const marker = `  ${name}:\n`;
  const start = lockfile.indexOf(marker);
  assert.notEqual(start, -1, `lockfile importer is missing: ${name}`);
  const bodyStart = start + marker.length;
  const body = lockfile.slice(bodyStart);
  const nextImporter = body.search(/\n  \S/);
  return body.slice(0, nextImporter === -1 ? body.length : nextImporter);
}

function assertManifestSpecifier(importer, dependencyName, specifier) {
  const quotedName = `'${escapeRegExp(dependencyName)}'`;
  const plainName = escapeRegExp(dependencyName);
  const pattern = new RegExp(
    `^      (?:${quotedName}|${plainName}):\n        specifier: ${escapeRegExp(specifier)}$`,
    'm',
  );
  assert.match(importerBlock(importer), pattern, `${importer} lockfile entry for ${dependencyName} is out of sync`);
}

test('web-canvas keeps pnpm 9 overrides in the supported manifest location', () => {
  assert.equal(packageJson.packageManager, 'pnpm@9.14.2');
  assert.deepEqual(packageJson.pnpm?.overrides, {
    'cos-nodejs-sdk-v5>fast-xml-parser': '4.5.4',
    'request>form-data': '2.5.6',
    'prosemirror-view': '1.42.3',
  });
  assert.doesNotMatch(workspaceYaml, /^overrides:/m);
});

test('web-canvas lockfile records every requested override', () => {
  assert.match(lockfile, /^lockfileVersion: '9\.0'$/m);
  assert.match(lockfile, /^overrides:\n/m);
  assert.match(lockfile, /^  cos-nodejs-sdk-v5>fast-xml-parser: 4\.5\.4$/m);
  assert.match(lockfile, /^  request>form-data: 2\.5\.6$/m);
  assert.match(lockfile, /^  prosemirror-view: 1\.42\.3$/m);

  assert.match(
    lockfile,
    /cos-nodejs-sdk-v5@2\.15\.4:\n    dependencies:\n      conf: 9\.0\.2\n      fast-xml-parser: 4\.5\.4/,
  );
  assert.match(lockfile, /request@2\.88\.2:\n    dependencies:[\s\S]*?form-data: 2\.5\.6/);
  assert.match(lockfile, /^  prosemirror-view@1\.42\.3:/m);

  assert.doesNotMatch(lockfile, /^  fast-xml-parser@4\.2\.5:/m);
  assert.doesNotMatch(lockfile, /^  form-data@2\.3\.3:/m);
  assert.doesNotMatch(lockfile, /^  prosemirror-view@1\.41\.8:/m);
});

test('web-canvas importer specifiers match their package manifests', () => {
  const importers = [
    ['.', packageJson],
    ['apps/api', JSON.parse(fs.readFileSync(path.join(canvasRoot, 'apps/api/package.json'), 'utf8'))],
    ['apps/web', JSON.parse(fs.readFileSync(path.join(canvasRoot, 'apps/web/package.json'), 'utf8'))],
    ['packages/shared', JSON.parse(fs.readFileSync(path.join(canvasRoot, 'packages/shared/package.json'), 'utf8'))],
  ];

  for (const [name, manifest] of importers) {
    for (const section of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
      for (const [dependencyName, specifier] of Object.entries(manifest[section] ?? {})) {
        assertManifestSpecifier(name, dependencyName, specifier);
      }
    }
  }
});
