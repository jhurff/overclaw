'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const S = require('../lib/archiveScan');
const A = require('../lib/archive');
const ex = require('../lib/archiveExclude');
const { FAKE_KEY_BLOCK, FAKE_AWS, folderWith } = require('./helpers/archive-fixtures');

const hasGitleaks = !!S.gitleaksBin();

test('default excludes match those directory names at any depth', () => {
  const pats = ex.resolveExcludes();
  assert.deepEqual(ex.DEFAULT_EXCLUDES, ['node_modules', '.next', 'out', 'dist', 'build', '.cache', 'cache', '.venv']);
  assert.deepEqual(pats.map(p => p.pat), ex.DEFAULT_EXCLUDES);
  for (const name of ex.DEFAULT_EXCLUDES) {
    assert.equal(ex.matchExclude(name, pats), name);
    assert.equal(ex.matchExclude('pkg/' + name, pats), name);
    assert.equal(ex.matchExclude('pkg/' + name + '/lib/index.js', pats), name);
  }
  assert.equal(ex.matchExclude('src/index.js', pats), null);
  assert.equal(ex.matchExclude('out.txt', pats), null);
  assert.equal(ex.matchExclude('cache.json', pats), null);
  assert.equal(ex.matchExclude('vendor/cache/http/x', pats), 'cache');
});

test('custom --exclude globs are applied after the defaults and can be used alone', () => {
  const withCustom = ex.resolveExcludes({ exclude: ['scratch', '*.log'] });
  assert.ok(withCustom.some(p => p.pat === 'node_modules'));
  assert.equal(ex.matchExclude('scratch/a', withCustom), 'scratch');
  assert.equal(ex.matchExclude('notes/debug.log', withCustom), '*.log');
  const onlyCustom = ex.resolveExcludes({ exclude: ['vendor'], noDefaultExcludes: true });
  assert.deepEqual(onlyCustom.map(p => p.pat), ['vendor']);
  assert.equal(ex.matchExclude('node_modules/x', onlyCustom), null);
  assert.equal(ex.matchExclude('vendor/lib', onlyCustom), 'vendor');
});

test('root and manifest cannot be excluded; absolute paths and .. are refused', () => {
  const bad = ['', ' ', '/', '/tmp', '..', '../x', 'foo/../bar', '.', '*', '**', 'manifest.json', '*.json', '**/manifest.json'];
  for (const p of bad) {
    assert.throws(() => ex.validateExcludePattern(p), /exclude pattern/, p);
  }
  assert.doesNotThrow(() => ex.validateExcludePattern('tmp'));
  assert.doesNotThrow(() => ex.validateExcludePattern('vendor/cache'));
});

test('inventory: default excludes omit node_modules and cache and record file and byte counts', async () => {
  const root = folderWith({
    'readme.md': 'hello',
    'node_modules/pkg/index.js': 'module.exports = 1;\n',
    'node_modules/pkg/big.bin': 'x'.repeat(4096),
    'web/.next/cache/a': 'built',
    'vendor/cache/http/x': 'cached',
  });
  const r = await S.inventory(root, { useGitleaks: false });
  const paths = r.entries.map(e => e.path).sort();
  assert.ok(paths.includes('readme.md'));
  assert.ok(!paths.some(p => p.split('/').includes('node_modules')));
  assert.ok(!paths.some(p => p.split('/').includes('.next')));
  assert.ok(!paths.some(p => p.split('/').includes('cache')));
  assert.ok(r.excludes);
  assert.ok(r.excludes.patterns.includes('node_modules'));
  const nm = r.excludes.stats.find(s => s.pattern === 'node_modules');
  assert.equal(nm.files, 2);
  assert.equal(nm.bytes, Buffer.byteLength('module.exports = 1;\n') + 4096);
  const nxt = r.excludes.stats.find(s => s.pattern === '.next');
  assert.equal(nxt.files, 1);
  const cache = r.excludes.stats.find(s => s.pattern === 'cache');
  assert.equal(cache.files, 1);
  assert.equal(r.findings.length, 0);
});

test('inventory: a private key outside an excluded dir is still a finding; a key inside node_modules is excluded and recorded', async () => {
  const root = folderWith({
    'ok.txt': 'fine',
    'id.txt': `${FAKE_KEY_BLOCK}\nabc\n`,
    'node_modules/pkg/secret.pem': `${FAKE_KEY_BLOCK}\nhidden\n`,
  });
  const r = await S.inventory(root, { useGitleaks: false });
  assert.ok(r.entries.some(e => e.path === 'id.txt'));
  assert.ok(!r.entries.some(e => e.path.includes('node_modules')));
  assert.ok(r.findings.some(f => f.file === 'id.txt' && S.isPrivateKeyRule(f.rule)));
  assert.ok(!r.findings.some(f => String(f.file).includes('node_modules')));
  const nm = r.excludes.stats.find(s => s.pattern === 'node_modules');
  assert.equal(nm.files, 1);
  assert.ok(nm.bytes > 0);
});

test('inventory: a custom exclude is applied; --no-default-excludes keeps node_modules', async () => {
  const root = folderWith({
    'keep.txt': 'k',
    'scratch/tmp.bin': 'yyyy',
    'node_modules/pkg/a.js': '1',
  });
  const custom = await S.inventory(root, { useGitleaks: false, exclude: ['scratch'] });
  assert.ok(custom.entries.some(e => e.path === 'keep.txt'));
  assert.ok(!custom.entries.some(e => e.path.startsWith('scratch')));
  assert.ok(!custom.entries.some(e => e.path.includes('node_modules')));
  assert.ok(custom.excludes.patterns.includes('scratch'));
  const sc = custom.excludes.stats.find(s => s.pattern === 'scratch');
  assert.equal(sc.files, 1);
  assert.equal(sc.bytes, 4);

  const noDef = await S.inventory(root, { useGitleaks: false, exclude: ['scratch'], noDefaultExcludes: true });
  assert.ok(noDef.entries.some(e => e.path === 'node_modules/pkg/a.js' || e.path === 'node_modules'));
  assert.ok(!noDef.excludes.patterns.includes('node_modules'));
  assert.ok(noDef.excludes.patterns.includes('scratch'));
});

test('inventory: a symlink into an excluded dir is archived as a symlink and the tree is not followed', async () => {
  const root = folderWith({
    'ok.txt': 'fine',
    'node_modules/pkg/secret.pem': `${FAKE_KEY_BLOCK}\nhidden\n`,
  });
  fs.symlinkSync('node_modules/pkg', path.join(root, 'link-to-pkg'));
  const r = await S.inventory(root, { useGitleaks: false });
  const link = r.entries.find(e => e.path === 'link-to-pkg');
  assert.ok(link);
  assert.equal(link.type, 'symlink');
  assert.equal(link.target, 'node_modules/pkg');
  assert.ok(!r.entries.some(e => e.path.includes('node_modules')));
  assert.ok(!r.findings.some(f => String(f.file).includes('node_modules')));
});

test('inventory: gitleaks findings under an excluded dir are dropped', { skip: !hasGitleaks && 'gitleaks not installed' }, async () => {
  const root = folderWith({
    'ok.txt': 'fine',
    'node_modules/pkg/app.js': `const k = "${FAKE_AWS}";\n`,
  });
  const r = await S.inventory(root, { useGitleaks: true });
  assert.ok(!r.findings.some(f => String(f.file).includes('node_modules')));
  assert.equal(r.findings.filter(f => /aws|secret|gitleaks/i.test(f.rule)).length, 0);
});

test('validateManifest accepts older manifests without excludes and records a well-formed excludes object', () => {
  const base = {
    version: 1, root: 'proj', sourceHost: 'host-a', sourcePath: '/work/proj', createdAt: '2026-12-06T00:00:00Z',
    files: [{ path: 'a.txt', type: 'file', size: 1, sha256: 'a'.repeat(64) }],
  };
  assert.equal(A.validateManifest({ ...base }).files.length, 1);
  const withEx = A.validateManifest({
    ...base,
    excludes: { patterns: ['node_modules', 'scratch'], stats: [{ pattern: 'node_modules', files: 2, bytes: 10 }, { pattern: 'scratch', files: 0, bytes: 0 }] },
  });
  assert.deepEqual(withEx.excludes.patterns, ['node_modules', 'scratch']);
  assert.throws(() => A.validateManifest({ ...base, excludes: [] }), e => e.code === 'bad_manifest');
  assert.throws(() => A.validateManifest({ ...base, excludes: { patterns: [''], stats: [] } }), e => e.code === 'bad_manifest');
  assert.throws(() => A.validateManifest({ ...base, excludes: { patterns: ['ok'], stats: [{ pattern: 'ok', files: -1, bytes: 0 }] } }), e => e.code === 'bad_manifest');
});

test('index note includes an excluded-from-this-archive section from summarizeManifest', () => {
  const m = {
    files: [{ path: 'a.txt', type: 'file', size: 4, sha256: 'a'.repeat(64) }],
    excludes: { patterns: ['node_modules', 'cache'], stats: [{ pattern: 'node_modules', files: 12, bytes: 4096 }, { pattern: 'cache', files: 3, bytes: 100 }] },
  };
  const s = A.summarizeManifest(m);
  assert.ok(s.excludes);
  assert.equal(s.excludes.stats[0].files, 12);
  const rec = {
    id: '20261206-120000-alpha-abcdef', agent: 'alpha', name: 'proj',
    createdAt: '2026-12-06T12:00:00Z', size: 99, sha256: 'b'.repeat(64),
    sourceHost: 'host-a', sourcePath: '/work/proj',
    secretScan: { status: 'passed', tool: 'builtin', findings: 0 },
  };
  const note = A.buildIndexNote(rec, s);
  assert.match(note, /## Excluded from this archive/);
  assert.match(note, /node_modules/);
  assert.match(note, /12/);
  const none = A.buildIndexNote(rec, A.summarizeManifest({ files: m.files }));
  assert.ok(!none.includes('## Excluded from this archive'));
});
