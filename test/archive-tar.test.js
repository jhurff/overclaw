'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const T = require('../lib/archiveTar');
const { folderWith } = require('./helpers/archive-fixtures');

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const haveTar = spawnSync('tar', ['--version'], { encoding: 'utf8' }).stdout.includes('GNU tar');

function tarOf(root, args = []) {
  const r = spawnSync('tar', ['-cf', '-', '--format=posix', '--hard-dereference', ...args, '-C', path.dirname(root), path.basename(root)], { maxBuffer: 1 << 28 });
  assert.equal(r.status, 0);
  return r.stdout;
}

function read(buf, chunk = 777) {
  const r = new T.TarReader();
  for (let i = 0; i < buf.length; i += chunk) r.write(buf.subarray(i, i + chunk));
  r.end();
  return r;
}

test('safe root and relative path rules', () => {
  for (const ok of ['proj', 'my folder', 'a.b', '.hidden']) assert.equal(T.isSafeRoot(ok), true, ok);
  for (const bad of ['', '.', '..', 'a/b', '../x', '/etc', 'a\\b', 'a\u0000b', 'x\ny', 5, null, 'z'.repeat(300)]) assert.equal(T.isSafeRoot(bad), false, String(bad));
  assert.equal(T.isSafeRelPath('a/b/c'), true);
  for (const bad of ['', '/abs', 'a/../b', '../b', 'a//b', 'a/', 'a\u0000']) assert.equal(T.isSafeRelPath(bad), false, bad);
});

test('tar reader: hashes files, reads pax long and unicode names, symlinks, dirs, hard links as files', { skip: !haveTar && 'GNU tar missing' }, () => {
  const long = 'd'.repeat(90) + '/' + 'e'.repeat(90) + '/' + 'f'.repeat(90) + '.txt';
  const root = folderWith({ 'a.txt': 'hello', 'sub/ünï.md': '# x', [long]: 'long', empty: '' });
  fs.mkdirSync(path.join(root, 'emptydir'));
  fs.symlinkSync('a.txt', path.join(root, 'ln'));
  fs.linkSync(path.join(root, 'a.txt'), path.join(root, 'hard.txt'));
  const r = read(tarOf(root));
  assert.deepEqual(r.errors, []);
  const e = r.entries;
  assert.equal(e.get('proj/a.txt').sha256, sha('hello'));
  assert.equal(e.get('proj/hard.txt').type, 'file', '--hard-dereference stores a real file');
  assert.equal(e.get('proj/hard.txt').sha256, sha('hello'));
  assert.equal(e.get('proj/sub/ünï.md').sha256, sha('# x'));
  assert.equal(e.get('proj/' + long).sha256, sha('long'));
  assert.equal(e.get('proj/empty').size, 0);
  assert.equal(e.get('proj/emptydir').type, 'dir');
  assert.deepEqual([e.get('proj/ln').type, e.get('proj/ln').linkname], ['symlink', 'a.txt']);
});

test('tar reader: truncated and corrupted streams are errors', { skip: !haveTar && 'GNU tar missing' }, async () => {
  const root = folderWith({ 'a.txt': 'x'.repeat(5000) });
  const buf = tarOf(root);
  assert.ok(read(buf.subarray(0, 1200)).errors.some(m => /end marker/.test(m)));
  const bad = Buffer.from(buf); bad[10] ^= 0xff; // header byte
  const r = new T.TarReader();
  const err = await new Promise(resolve => { r.on('error', resolve); r.write(bad); r.end(); });
  assert.match(String(err.message), /checksum/);
});

function manifestOf(root, files) { return { root, files }; }
const F = (p, content) => ({ path: p, type: 'file', size: Buffer.byteLength(content), sha256: sha(content) });

test('compare: a faithful archive passes; changed, missing, extra, retyped and symlink-shadowed entries are caught', { skip: !haveTar && 'GNU tar missing' }, () => {
  const root = folderWith({ 'a.txt': 'hello', 'b/c.txt': 'world' });
  fs.writeFileSync(path.join(path.dirname(root), 'manifest.json'), '{}');
  const tarBuf = spawnSync('tar', ['-cf', '-', '--format=posix', '-C', path.dirname(root), 'manifest.json', 'proj'], { maxBuffer: 1 << 28 }).stdout;
  const entries = read(tarBuf);
  const good = manifestOf('proj', [{ path: 'b', type: 'dir', size: 0 }, F('a.txt', 'hello'), F('b/c.txt', 'world')]);
  assert.deepEqual(T.compareToManifest(entries.entries, good, { readerErrors: entries.errors }), { ok: true, problems: [], problemCount: 0 });

  const changed = manifestOf('proj', [{ path: 'b', type: 'dir', size: 0 }, F('a.txt', 'HELLO'), F('b/c.txt', 'world')]);
  assert.match(T.compareToManifest(entries.entries, changed).problems.join(), /content mismatch for proj\/a\.txt/);
  const missing = manifestOf('proj', [{ path: 'b', type: 'dir', size: 0 }, F('a.txt', 'hello'), F('b/c.txt', 'world'), F('z.txt', 'zz')]);
  assert.match(T.compareToManifest(entries.entries, missing).problems.join(), /missing from archive: proj\/z\.txt/);
  const fewer = manifestOf('proj', [{ path: 'b', type: 'dir', size: 0 }, F('a.txt', 'hello')]);
  assert.match(T.compareToManifest(entries.entries, fewer).problems.join(), /unexpected entry in archive: proj\/b\/c\.txt/);
  assert.equal(T.compareToManifest(entries.entries, manifestOf('../x', [])).ok, false);

  const shadow = new Map([['manifest.json', { type: 'file' }], ['proj', { type: 'dir' }],
    ['proj/ln', { type: 'symlink', linkname: '/etc' }], ['proj/ln/passwd', { type: 'file', size: 1, sha256: sha('x') }]]);
  const m = manifestOf('proj', [{ path: 'ln', type: 'symlink', size: 0, target: '/etc' }, { path: 'ln/passwd', type: 'file', size: 1, sha256: sha('x') }]);
  assert.match(T.compareToManifest(shadow, m).problems.join(), /entry under a symlink/);
  const traversal = new Map([['manifest.json', { type: 'file' }], ['proj', { type: 'dir' }], ['proj/../../evil', { type: 'file', size: 1, sha256: sha('x') }]]);
  assert.match(T.compareToManifest(traversal, manifestOf('proj', [])).problems.join(), /unsafe path/);
});
