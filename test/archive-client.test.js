'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
function run(args, envx) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, args, { env: { ...process.env, ...envx } });
    let stdout = ''; let stderr = '';
    p.stdout.on('data', d => { stdout += d; }); p.stderr.on('data', d => { stderr += d; });
    p.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}
const C = require('../lib/archiveClient');
const S = require('../lib/archiveScan');
const { makeStore, appWith, sha, fakeBrain, FAKE_GH, FAKE_AWS, FAKE_KEY_BLOCK, folderWith, mkTmp } = require('./helpers/archive-fixtures');

const haveTools = C.haveGnuTar() && C.haveCommand('zstd');
const skip = !haveTools && 'GNU tar / zstd not installed';
const KEY = 'test-agent-key';
const silent = () => {};

async function env({ quota = 200 * 1024 * 1024, brain = null, free } = {}) {
  const { store, root, state } = makeStore({ quota, brain });
  if (free) state.free = free;
  const srv = await appWith(store, (req) => (req.headers.authorization === 'Bearer ' + KEY ? { type: 'agent', name: req.headers['x-agent-name'] } : null));
  const url = `http://127.0.0.1:${srv.address().port}`;
  const client = new C.ArchiveClient({ url, agent: 'alpha', token: KEY });
  return { store, root, state, srv, url, client, close: () => srv.close() };
}

function listTree(dir, rel = '') {
  const out = {};
  for (const n of fs.readdirSync(path.join(dir, rel)).sort()) {
    const r = rel ? rel + '/' + n : n; const p = path.join(dir, r); const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) out[r] = 'link:' + fs.readlinkSync(p);
    else if (st.isDirectory()) { out[r] = 'dir'; Object.assign(out, listTree(dir, r)); }
    else out[r] = sha(fs.readFileSync(p));
  }
  return out;
}

const tmp = (p) => mkTmp(p);

// ── basics ────────────────────────────────────────────────────────────────

test('client keeps the key out of enumerable fields; readToken prefers the file', () => {
  const c = new C.ArchiveClient({ url: 'http://x', agent: 'alpha', token: 'sekret-value' });
  assert.ok(!JSON.stringify(c).includes('sekret-value'));
  const f = path.join(tmp('oc-tok-'), 'k'); fs.writeFileSync(f, 'abc\n');
  assert.equal(C.readToken({ OVERCLAW_TOKEN_FILE: f, OVERCLAW_TOKEN: 'zzz' }), 'abc');
  assert.throws(() => C.readToken({}), /No agent key/);
});

// ── roots ─────────────────────────────────────────────────────────────────

test('root: symlink roots, /, $HOME and folders that contain $HOME are refused', async () => {
  const real = folderWith({ 'a.txt': 'x' });
  const link = path.join(path.dirname(real), 'link-to-proj');
  fs.symlinkSync(real, link);
  await assert.rejects(C.resolveRootFolder(link), /symlink/);
  await assert.rejects(C.resolveRootFolder('/'), /filesystem root/);
  const home = folderWith({ 'x': 'y' }, 'fakehome');
  await assert.rejects(C.resolveRootFolder(home, { home }), /home directory/);
  await assert.rejects(C.resolveRootFolder(path.dirname(home), { home }), /home directory|contains it/);
  const sub = path.join(home, 'work'); fs.mkdirSync(sub);
  assert.equal((await C.resolveRootFolder(sub, { home })).name, 'work');
  await assert.rejects(C.resolveRootFolder(path.join(real, 'a.txt')), /not a folder/);
});

test('push refuses a symlink root before touching the server (it would tar only the link)', { skip }, async () => {
  const e = await env();
  try {
    const real = folderWith({ 'a.txt': 'x' });
    const link = path.join(path.dirname(real), 'ln'); fs.symlinkSync(real, link);
    await assert.rejects(C.pushFolder({ folder: link, client: e.client, log: silent }), /symlink/);
    assert.equal((await e.store.listRecords('alpha')).length, 0);
    assert.equal((await e.store.listUploads('alpha')).length, 0);
  } finally { e.close(); }
});

// ── streaming round trip ──────────────────────────────────────────────────

test('push streams a folder and restore gives it back exactly (dirs, empty files, symlinks, hard links, odd names)', { skip }, async () => {
  const brain = fakeBrain();
  const e = await env({ brain });
  try {
    const src = folderWith({ 'notes/a.md': '# hi\n', 'data/big.txt': crypto.randomBytes(200 * 1024).toString('base64').replace(/(.{76})/g, '$1\n'), 'readme.txt': 'synthetic', 'empty.txt': '', 'sp ace/ünï `tick`.txt': 'odd' });
    fs.mkdirSync(path.join(src, 'emptydir'));
    fs.symlinkSync('readme.txt', path.join(src, 'ln'));
    fs.linkSync(path.join(src, 'readme.txt'), path.join(src, 'hardlinked.txt'));
    const before = listTree(src);
    const res = await C.pushFolder({ folder: src, client: e.client, log: silent, opts: { noGitleaks: true } });
    assert.equal(res.status, 'committed');
    assert.equal(res.deleted, false);
    const rec = (await e.client.get(res.id)).archive;
    assert.equal(rec.sha256, res.sha256);
    assert.equal(rec.secretScan.status, 'passed');

    const note = brain.docs.get(rec.notePath).c;
    assert.ok(note.includes('secret_scan: "unverified-client-claim"'));
    assert.ok(note.includes('secret_scan_claim: "passed"'));
    assert.ok(!note.includes('`tick`'), 'backticks in file names are neutralised in the note');
    assert.ok(note.includes("'tick'"));

    const dest = tmp('oc-restore-');
    fs.writeFileSync(path.join(dest, 'manifest.json'), 'precious');
    const r = await C.restoreArchive({ client: e.client, id: res.id, dest, log: silent });
    assert.equal(r.target, path.join(dest, 'proj'));
    assert.deepEqual(listTree(r.target), before);
    assert.equal(fs.readFileSync(path.join(dest, 'manifest.json'), 'utf8'), 'precious', 'an existing manifest.json in dest is untouched');
    assert.deepEqual(fs.readdirSync(dest).sort(), ['manifest.json', 'proj'], 'no temp folders left behind');
    await assert.rejects(C.restoreArchive({ client: e.client, id: res.id, dest, log: silent }), /already exists/);
    const forced = await C.restoreArchive({ client: e.client, id: res.id, dest, force: true, log: silent });
    assert.equal(forced.target, r.target);
    assert.equal(fs.readdirSync(dest).filter(n => n.startsWith('proj.old-')).length, 1, '--force moves the old folder aside');
  } finally { e.close(); }
});

test('streaming with a small disk: a 14 MB folder pushes under a 2 MB file-size limit (no local staging)', { skip }, async () => {
  const e = await env();
  try {
    const src = folderWith({ 'a.bin': crypto.randomBytes(5 * 1024 * 1024), 'b.bin': crypto.randomBytes(5 * 1024 * 1024), 'c.bin': crypto.randomBytes(4 * 1024 * 1024) });
    const keyFile = path.join(tmp('oc-key-'), 'key'); fs.writeFileSync(keyFile, KEY);
    const work = tmp('oc-work-');
    const cli = path.join(__dirname, '..', 'scripts', 'overclaw-archive');
    const out = await new Promise((resolve) => {
      // ulimit -f caps the size of any file this process (and tar/zstd) can create; a staged archive would die with SIGXFSZ.
      const p = spawn('bash', ['-c', 'ulimit -f 2048; exec "$OC_NODE" "$OC_CLI" "$@"', 'bash', 'push', src, '--no-gitleaks', '--work-dir', work, '--allow-secrets', 'x', '--allow-reason', 'unused'], {
        env: { ...process.env, OVERCLAW_URL: e.url, OVERCLAW_AGENT: 'alpha', OVERCLAW_TOKEN_FILE: keyFile, TMPDIR: work, OC_NODE: process.execPath, OC_CLI: cli },
      });
      let stdout = ''; let stderr = '';
      p.stdout.on('data', d => { stdout += d; }); p.stderr.on('data', d => { stderr += d; });
      p.on('close', (code, sig) => resolve({ code, sig, stdout, stderr }));
    });
    // binary random data is an unscanned:binary finding, so the first run is blocked; take the digest it printed and retry
    const digest = /Digest ([a-f0-9]{16})/.exec(out.stderr);
    assert.equal(out.code, 3, out.stderr);
    assert.ok(digest);
    const out2 = await new Promise((resolve) => {
      const p = spawn('bash', ['-c', 'ulimit -f 2048; exec "$OC_NODE" "$OC_CLI" "$@"', 'bash', 'push', src, '--no-gitleaks', '--work-dir', work, '--allow-secrets', digest[1], '--allow-reason', 'random test data'], {
        env: { ...process.env, OVERCLAW_URL: e.url, OVERCLAW_AGENT: 'alpha', OVERCLAW_TOKEN_FILE: keyFile, TMPDIR: work, OC_NODE: process.execPath, OC_CLI: cli },
      });
      let stdout = ''; let stderr = '';
      p.stdout.on('data', d => { stdout += d; }); p.stderr.on('data', d => { stderr += d; });
      p.on('close', (code, sig) => resolve({ code, sig, stdout, stderr }));
    });
    assert.equal(out2.code, 0, out2.stderr);
    const pushed = JSON.parse(out2.stdout.trim().split('\n').pop());
    assert.ok(pushed.size > 2 * 1024 * 1024 * 5, 'the stored archive is far bigger than the 2 MB per-file limit');
    assert.deepEqual(fs.readdirSync(work), [], 'stage folder removed');
    assert.ok(!(out2.stdout + out2.stderr).includes(KEY));
    const rec = (await e.client.get(pushed.id)).archive;
    assert.equal(rec.secretScan.status, 'overridden');
    assert.match(rec.secretScan.reason, /random test data/);
  } finally { e.close(); }
});

// ── staleness / resume ────────────────────────────────────────────────────

test('no stale resume: an interrupted push leaves nothing to reuse, and the next push scans and uploads what is on disk now', { skip }, async () => {
  const e = await env();
  try {
    const src = folderWith({ 'a.txt': 'one', 'cfg.txt': 'harmless' });
    const work = tmp('oc-work-');
    // 1. interrupted just before commit
    await assert.rejects(C.pushFolder({ folder: src, client: e.client, log: silent, opts: { noGitleaks: true, workDir: work }, hooks: { beforeCommit: () => { throw new Error('simulated crash'); } } }), /simulated crash/);
    assert.deepEqual(fs.readdirSync(work), [], 'no state or archive left in the work dir');
    assert.equal((await e.store.listUploads('alpha')).length, 0, 'the half-finished upload was aborted on the server');
    // 2. a secret appears afterwards: the new push must scan it, not reuse the earlier build
    fs.writeFileSync(path.join(src, 'cfg.txt'), `token = ${FAKE_GH}\n`);
    const blocked = await C.pushFolder({ folder: src, client: e.client, log: silent, opts: { noGitleaks: true, workDir: work } });
    assert.equal(blocked.status, 'blocked');
    assert.ok(blocked.findings.some(f => f.rule === 'github-token' && f.file === 'cfg.txt'));
    assert.equal((await e.store.listRecords('alpha')).length, 0);
    // 3. secret removed and file edited: only the current content is archived
    fs.writeFileSync(path.join(src, 'cfg.txt'), 'edited later');
    const ok = await C.pushFolder({ folder: src, client: e.client, log: silent, opts: { noGitleaks: true, workDir: work } });
    assert.equal(ok.status, 'committed');
    const dest = tmp('oc-restore-');
    const r = await C.restoreArchive({ client: e.client, id: ok.id, dest, log: silent });
    assert.equal(fs.readFileSync(path.join(r.target, 'cfg.txt'), 'utf8'), 'edited later');
  } finally { e.close(); }
});

test('a file changed between the scan and the archive is caught and nothing is committed (same size, mtime restored)', { skip }, async () => {
  const e = await env();
  try {
    const src = folderWith({ 'a.txt': 'AAAA', 'b.txt': 'bbbb' });
    const hook = { afterScan: () => {
      const f = path.join(src, 'a.txt'); const st = fs.statSync(f);
      fs.writeFileSync(f, 'ZZZZ'); fs.utimesSync(f, st.atime, st.mtime); // same size, same mtime, new content
    } };
    await assert.rejects(C.pushFolder({ folder: src, client: e.client, log: silent, opts: { noGitleaks: true }, hooks: hook }), /does not match the manifest|changed while/);
    assert.equal((await e.store.listRecords('alpha')).length, 0);
    assert.equal((await e.store.listUploads('alpha')).length, 0);
    const gone = folderWith({ 'a.txt': 'AAAA', 'b.txt': 'bbbb' });
    await assert.rejects(C.pushFolder({ folder: gone, client: e.client, log: silent, opts: { noGitleaks: true }, hooks: { afterScan: () => fs.unlinkSync(path.join(gone, 'b.txt')) } }), /tar failed|does not match|changed while/);
    assert.equal((await e.store.listRecords('alpha')).length, 0);
  } finally { e.close(); }
});

// ── delete-local ──────────────────────────────────────────────────────────

test('--delete-local deletes only a folder that still matches; an edit after the stream keeps it', { skip }, async () => {
  const e = await env();
  try {
    const ok = folderWith({ 'a.txt': 'keep me until verified' });
    const res = await C.pushFolder({ folder: ok, client: e.client, log: silent, opts: { noGitleaks: true, deleteLocal: true } });
    assert.equal(res.deleted, true);
    assert.equal(fs.existsSync(ok), false);

    const edited = folderWith({ 'a.txt': 'v1' });
    const res2 = await C.pushFolder({ folder: edited, client: e.client, log: silent, opts: { noGitleaks: true, deleteLocal: true },
      hooks: { beforeCommit: () => fs.writeFileSync(path.join(edited, 'late.txt'), 'written after the scan') } });
    assert.equal(res2.status, 'committed');
    assert.equal(res2.deleted, false);
    assert.equal(res2.deleteRefused, 'folder-changed');
    assert.equal(fs.readFileSync(path.join(edited, 'late.txt'), 'utf8'), 'written after the scan');
  } finally { e.close(); }
});

test('--delete-local is not honoured when the server refuses (low disk): the folder stays', { skip }, async () => {
  const e = await env({ free: 10 * 1024 ** 3 });
  try {
    const src = folderWith({ 'a.txt': 'x'.repeat(1000) });
    await assert.rejects(C.pushFolder({ folder: src, client: e.client, log: silent, opts: { noGitleaks: true, deleteLocal: true } }), /507/);
    assert.ok(fs.existsSync(path.join(src, 'a.txt')));
  } finally { e.close(); }
});

test('--delete-local refuses when excluded paths still exist unless --delete-excluded is passed', { skip }, async () => {
  const e = await env();
  try {
    const src = folderWith({ 'keep.txt': 'archived', 'node_modules/pkg/index.js': 'not archived' });
    const logs = [];
    const res = await C.pushFolder({
      folder: src, client: e.client, log: (l) => logs.push(String(l)),
      opts: { noGitleaks: true, deleteLocal: true },
    });
    assert.equal(res.status, 'committed');
    assert.equal(res.deleted, false);
    assert.equal(res.deleteRefused, 'excluded-paths-present');
    assert.ok(res.excludedPaths.includes('node_modules'));
    assert.ok(fs.existsSync(path.join(src, 'keep.txt')));
    assert.ok(fs.existsSync(path.join(src, 'node_modules/pkg/index.js')));
    assert.match(logs.join('\n'), /--delete-excluded/);

    const src2 = folderWith({ 'keep.txt': 'archived', 'node_modules/pkg/index.js': 'not archived', 'build/out.js': 'also not' });
    const res2 = await C.pushFolder({
      folder: src2, client: e.client, log: silent,
      opts: { noGitleaks: true, deleteLocal: true, deleteExcluded: true },
    });
    assert.equal(res2.status, 'committed');
    assert.equal(res2.deleted, true);
    assert.equal(fs.existsSync(src2), false);
  } finally { e.close(); }
});

test('CLI --delete-local exits 4 and keeps the folder when excluded paths exist', { skip }, async () => {
  const e = await env();
  const cli = path.join(__dirname, '..', 'scripts', 'overclaw-archive');
  const keyFile = path.join(tmp('oc-key-'), 'key');
  fs.writeFileSync(keyFile, KEY);
  try {
    const src = folderWith({ 'keep.txt': 'archived', 'dist/bundle.js': 'not archived' });
    const r = await run([cli, 'push', src, '--no-gitleaks', '--delete-local'], {
      OVERCLAW_URL: e.url, OVERCLAW_AGENT: 'alpha', OVERCLAW_TOKEN_FILE: keyFile,
    });
    assert.equal(r.status, 4, r.stderr);
    assert.match(r.stderr, /excluded path/);
    assert.ok(fs.existsSync(path.join(src, 'keep.txt')));
    assert.ok(fs.existsSync(path.join(src, 'dist/bundle.js')));

    const src2 = folderWith({ 'keep.txt': 'archived', 'dist/bundle.js': 'not archived' });
    const r2 = await run([cli, 'push', src2, '--no-gitleaks', '--delete-local', '--delete-excluded'], {
      OVERCLAW_URL: e.url, OVERCLAW_AGENT: 'alpha', OVERCLAW_TOKEN_FILE: keyFile,
    });
    assert.equal(r2.status, 0, r2.stderr);
    assert.equal(fs.existsSync(src2), false);
  } finally { e.close(); }
});

// ── scan gate and override ────────────────────────────────────────────────

test('scan gate: findings block with a digest; override needs that digest and a reason; both land in the note; private keys never override', { skip }, async () => {
  const brain = fakeBrain();
  const e = await env({ brain });
  try {
    const src = folderWith({ 'cfg/app.js': `k = "${FAKE_AWS}"\n`, 'ok.txt': 'fine' });
    const lines = [];
    const blocked = await C.pushFolder({ folder: src, client: e.client, log: (l) => lines.push(l), opts: { noGitleaks: true } });
    assert.equal(blocked.status, 'blocked');
    assert.ok(lines.join('\n').includes(blocked.digest));
    assert.ok(!lines.join('\n').includes(FAKE_AWS), 'value never printed');

    const wrong = await C.pushFolder({ folder: src, client: e.client, log: silent, opts: { noGitleaks: true, allowSecrets: '0'.repeat(16), allowReason: 'a reason that is long enough' } });
    assert.equal(wrong.status, 'blocked'); assert.match(wrong.error, /does not match/);
    const noReason = await C.pushFolder({ folder: src, client: e.client, log: silent, opts: { noGitleaks: true, allowSecrets: blocked.digest, allowReason: 'meh' } });
    assert.equal(noReason.status, 'blocked'); assert.match(noReason.error, /reason/);

    const res = await C.pushFolder({ folder: src, client: e.client, log: silent, opts: { noGitleaks: true, allowSecrets: blocked.digest, allowReason: 'fixture key from the test suite' } });
    assert.equal(res.status, 'committed');
    const rec = (await e.client.get(res.id)).archive;
    const note = brain.docs.get(rec.notePath).c;
    assert.ok(note.includes('secret_scan: "unverified-client-claim"'));
    assert.ok(note.includes('secret_scan_claim: "overridden"'));
    assert.ok(note.includes(`secret_override_digest: "${blocked.digest}"`));
    assert.ok(note.includes('fixture key from the test suite'));
    assert.ok(note.includes('secret_scan_findings: 1'));

    const pk = folderWith({ 'id.txt': `${FAKE_KEY_BLOCK}\nabc\n` });
    const b2 = await C.pushFolder({ folder: pk, client: e.client, log: silent, opts: { noGitleaks: true } });
    const refused = await C.pushFolder({ folder: pk, client: e.client, log: silent, opts: { noGitleaks: true, allowSecrets: b2.digest, allowReason: 'trying to override a key' } });
    assert.equal(refused.status, 'blocked'); assert.match(refused.error, /never be overridden/);
  } finally { e.close(); }
});

test('a server given an override with no digest or reason refuses it', async () => {
  const { store } = makeStore();
  const base = { name: 'p', maxBytes: 1000 };
  await assert.rejects(store.initUpload('alpha', { ...base, secretScan: { status: 'overridden', findings: 2 } }), e => e.code === 'bad_override');
  await assert.rejects(store.initUpload('alpha', { ...base, secretScan: { status: 'overridden', findings: 2, digest: 'abcdef0123456789', reason: 'no' } }), e => e.code === 'bad_override');
  const up = await store.initUpload('alpha', { ...base, secretScan: { status: 'overridden', findings: 2, digest: 'abcdef0123456789', reason: 'reviewed by a human' } });
  assert.equal(up.mode, 'stream');
});

// ── restore safety ────────────────────────────────────────────────────────

test('restore: a malicious manifest.root never reaches the filesystem', async () => {
  const dest = tmp('oc-restore-');
  for (const bad of ['../evil', 'a/b', '..', '', '/abs', 'x\\y']) {
    const stub = {
      get: async () => ({ archive: { id: '20261206-000000-x-abcdef', sha256: 'a'.repeat(64), size: 1 } }),
      manifest: async () => ({ root: bad, files: [] }),
      download: async () => { throw new Error('must not download'); },
    };
    await assert.rejects(C.restoreArchive({ client: stub, id: 'x', dest, log: silent }), /safe path segment/, JSON.stringify(bad));
  }
  const stub = { get: async () => ({ archive: { id: 'i', sha256: 'a'.repeat(64) } }), manifest: async () => ({ root: 'proj', files: [{ path: '../../etc/x', type: 'file', size: 1, sha256: 'a'.repeat(64) }] }), download: async () => { throw new Error('no'); } };
  await assert.rejects(C.restoreArchive({ client: stub, id: 'x', dest, log: silent }), /unsafe path/);
  assert.deepEqual(fs.readdirSync(dest), []);
});

test('server: putManifest rejects an unsafe root, path or type', async () => {
  const { store } = makeStore();
  const data = crypto.randomBytes(100);
  const up = await store.initUpload('alpha', { name: 'p', size: data.length, sha256: sha(data) });
  const put = (m) => { const b = Buffer.from(JSON.stringify(m)); return store.putManifest('alpha', up.uploadId, b, sha(b)); };
  const f = [{ path: 'a', size: 1, sha256: 'a'.repeat(64) }];
  for (const root of ['../x', 'a/b', '..', '.', '', undefined, 'a\\b']) await assert.rejects(put({ root, files: f }), e => e.code === 'bad_manifest', String(root));
  await assert.rejects(put({ root: 'p', files: [{ path: 'a/../b', size: 1, sha256: 'a'.repeat(64) }] }), e => e.code === 'bad_manifest');
  await assert.rejects(put({ root: 'p', files: [{ path: 'a', type: 'device', size: 1 }] }), e => e.code === 'bad_manifest');
  assert.equal((await put({ root: 'p', files: [...f, { path: 'd', type: 'dir', size: 0 }, { path: 'l', type: 'symlink', size: 0, target: 'a' }] })).ok, true);
});

test('restore: an archive whose contents differ from its manifest is refused before anything is extracted', { skip }, async () => {
  const e = await env();
  try {
    // Craft a tar.zst that carries an extra file the manifest does not list, and store it through the normal fixed-size path.
    const root = folderWith({ 'a.txt': 'hello', 'evil.sh': 'rm -rf nothing' });
    const man = { root: 'proj', files: [{ path: 'a.txt', type: 'file', size: 5, sha256: sha('hello') }] };
    const stage = tmp('oc-craft-'); fs.writeFileSync(path.join(stage, 'manifest.json'), JSON.stringify(man));
    const tar = spawnSync('bash', ['-c', `tar -cf - --format=posix -C "${stage}" manifest.json -C "${path.dirname(root)}" proj | zstd -q -c`], { maxBuffer: 1 << 26 });
    assert.equal(tar.status, 0);
    const data = tar.stdout;
    const up = await e.store.initUpload('alpha', { name: 'crafted', size: data.length, sha256: sha(data) });
    const mb = Buffer.from(JSON.stringify(man)); await e.store.putManifest('alpha', up.uploadId, mb, sha(mb));
    for (let i = 0; i < up.totalChunks; i++) { const c = data.subarray(i * up.chunkSize, Math.min(data.length, (i + 1) * up.chunkSize)); await e.store.putChunk('alpha', up.uploadId, i, Buffer.from(c), sha(c)); }
    const rec = await e.store.commit('alpha', up.uploadId);
    const dest = tmp('oc-restore-');
    await assert.rejects(C.restoreArchive({ client: e.client, id: rec.id, dest, log: silent }), /does not match its manifest.*unexpected entry/);
    assert.deepEqual(fs.readdirSync(dest), [], 'nothing extracted, temp folder cleaned');
  } finally { e.close(); }
});

test('restore: a corrupted stored archive fails the sha check and leaves nothing behind', { skip }, async () => {
  const e = await env();
  try {
    const src = folderWith({ 'a.bin': crypto.randomBytes(200 * 1024) });
    const res = await C.pushFolder({ folder: src, client: e.client, log: silent, opts: { noGitleaks: true, allowSecrets: 'x' } });
    // a.bin is binary => blocked; push it with the printed digest
    const digest = res.digest;
    const ok = await C.pushFolder({ folder: src, client: e.client, log: silent, opts: { noGitleaks: true, allowSecrets: digest, allowReason: 'random bytes for the test' } });
    const stored = path.join(e.root, 'alpha', ok.id + '.tar.zst');
    const b = fs.readFileSync(stored); b[b.length - 9] ^= 0xff; fs.writeFileSync(stored, b);
    const dest = tmp('oc-restore-');
    await assert.rejects(C.restoreArchive({ client: e.client, id: ok.id, dest, log: silent }));
    assert.deepEqual(fs.readdirSync(dest), []);
  } finally { e.close(); }
});

test('CLI: list works and the key never appears in output', { skip }, async () => {
  const e = await env();
  try {
    const keyFile = path.join(tmp('oc-key-'), 'key'); fs.writeFileSync(keyFile, KEY);
    const cli = path.join(__dirname, '..', 'scripts', 'overclaw-archive');
    const r = await run([cli, 'list'], { OVERCLAW_URL: e.url, OVERCLAW_AGENT: 'alpha', OVERCLAW_TOKEN_FILE: keyFile });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /agent alpha/);
    assert.ok(!(r.stdout + r.stderr).includes(KEY));
    const bad = await run([cli, 'push', '/', '--no-gitleaks'], { OVERCLAW_URL: e.url, OVERCLAW_AGENT: 'alpha', OVERCLAW_TOKEN_FILE: keyFile });
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /filesystem root/);
  } finally { e.close(); }
});

test('admin delete route removes the archive and its index note; agents cannot delete', async () => {
  const brain = fakeBrain(); brain.deleted = []; brain.deleteDoc = (p) => { brain.deleted.push(p); };
  const { store } = makeStore({ brain });
  const data = crypto.randomBytes(1000);
  const { uploadAll } = require('./helpers/archive-fixtures');
  const up = await uploadAll(store, 'alpha', data); const rec = await store.commit('alpha', up.uploadId);
  const srv = await appWith(store, (req) => {
    if (req.headers.authorization === 'Bearer agent') return { type: 'agent', name: 'alpha' };
    if (req.headers.authorization === 'Bearer admin') return { type: 'user', name: 'jim', role: 'admin' };
    return null;
  });
  const base = `http://127.0.0.1:${srv.address().port}/api/brain/archive/${rec.id}`;
  try {
    assert.equal((await fetch(base, { method: 'DELETE', headers: { Authorization: 'Bearer agent', 'X-Agent-Name': 'alpha' } })).status, 403);
    assert.equal((await fetch(base + '?agent=alpha', { method: 'DELETE', headers: { Authorization: 'Bearer admin' } })).status, 200);
    assert.deepEqual(brain.deleted, [rec.notePath]);
    assert.equal((await store.listRecords('alpha')).length, 0);
    assert.equal(fs.existsSync(path.join(store.cfg.root, 'alpha', rec.id + '.tar.zst')), false);
  } finally { srv.close(); }
});

// ── follow-ups: M1 (delete-local re-download), L2, L3 ─────────────────────

const http = require('http');

/** A tiny proxy in front of the test server that can corrupt downloads or slow chunk uploads. */
function proxyTo(target, { corruptDownload = false, delayPutMs = 0 } = {}) {
  const srv = http.createServer(async (req, res) => {
   try {
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    if (delayPutMs && req.method === 'PUT' && /\/chunks\//.test(req.url)) await new Promise(r => setTimeout(r, delayPutMs));
    const headers = { ...req.headers }; delete headers.host; delete headers.connection;
    const up = await fetch(target + req.url, { method: req.method, headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : body });
    let out = Buffer.from(await up.arrayBuffer());
    if (corruptDownload && /\/download$/.test(req.url) && out.length > 40) { out = Buffer.from(out); out[Math.floor(out.length / 2)] ^= 0xff; }
    const h = {}; up.headers.forEach((v, k) => { if (!['transfer-encoding', 'connection', 'content-length', 'content-encoding'].includes(k)) h[k] = v; });
    h['content-length'] = String(out.length);
    res.writeHead(up.status, h); res.end(out);
   } catch { try { res.writeHead(502); res.end(); } catch {} }
  });
  return new Promise(resolve => srv.listen(0, '127.0.0.1', () => resolve({ srv, url: `http://127.0.0.1:${srv.address().port}` })));
}

test('M1: --delete-local re-downloads and verifies; a corrupted download keeps the folder (in process)', { skip }, async () => {
  const e = await env();
  try {
    const src = folderWith({ 'a.txt': 'keep me', 'b/c.txt': 'and me' });
    const flip = new C.ArchiveClient({ url: e.url, agent: 'alpha', token: KEY });
    const realDownload = flip.download.bind(flip);
    flip.download = async (id) => {
      const res = await realDownload(id); const buf = Buffer.from(await res.arrayBuffer()); buf[Math.floor(buf.length / 2)] ^= 0xff;
      return new Response(buf, { status: 200, headers: { 'x-archive-sha256': res.headers.get('x-archive-sha256'), 'content-length': String(buf.length) } });
    };
    const lines = [];
    const res = await C.pushFolder({ folder: src, client: flip, log: (l) => lines.push(l), opts: { noGitleaks: true, deleteLocal: true } });
    assert.equal(res.status, 'committed');
    assert.equal(res.deleted, false);
    assert.equal(res.deleteRefused, 'download-verify-failed');
    assert.ok(fs.existsSync(path.join(src, 'a.txt')));
    assert.ok(lines.some(l => /Re-downloading/.test(l)));
    // a clean download deletes
    const src2 = folderWith({ 'a.txt': 'ok' });
    const ok = await C.pushFolder({ folder: src2, client: e.client, log: silent, opts: { noGitleaks: true, deleteLocal: true } });
    assert.equal(ok.deleted, true);
    assert.equal(fs.existsSync(src2), false);
  } finally { e.close(); }
});

test('M1: CLI --delete-local exits 4 and keeps the folder when the download is corrupted', { skip }, async () => {
  const e = await env();
  const px = await proxyTo(e.url, { corruptDownload: true });
  try {
    const src = folderWith({ 'a.txt': 'keep me', 'deep/b.txt': 'and me' });
    const keyFile = path.join(tmp('oc-key-'), 'key'); fs.writeFileSync(keyFile, KEY);
    const cli = path.join(__dirname, '..', 'scripts', 'overclaw-archive');
    const r = await run([cli, 'push', src, '--no-gitleaks', '--delete-local'], { OVERCLAW_URL: px.url, OVERCLAW_AGENT: 'alpha', OVERCLAW_TOKEN_FILE: keyFile });
    assert.equal(r.status, 4, r.stderr);
    assert.match(r.stderr, /failed verification/);
    assert.ok(fs.existsSync(path.join(src, 'a.txt')) && fs.existsSync(path.join(src, 'deep', 'b.txt')));
    assert.equal((await e.store.listRecords('alpha')).length, 1, 'the archive itself was committed');
    assert.ok(!(r.stdout + r.stderr).includes(KEY));
  } finally { px.srv.close(); e.close(); }
});

test('L2: no override hint or digest line for non-overridable findings; the hint stays for overridable ones', { skip }, async () => {
  const e = await env();
  try {
    const pk = folderWith({ 'id.txt': `${FAKE_KEY_BLOCK}\nabc\n` });
    const a = []; const rA = await C.pushFolder({ folder: pk, client: e.client, log: (l) => a.push(l), opts: { noGitleaks: true } });
    assert.equal(rA.status, 'blocked');
    const textA = a.join('\n');
    assert.ok(!/--allow-secrets/.test(textA), textA);
    assert.ok(!/Digest/.test(textA));
    assert.match(textA, /can never be overridden/);
    assert.match(textA, /private-key-block.*\(cannot be overridden\)/);

    const ov = folderWith({ 'cfg.js': `k = "${FAKE_AWS}"\n` });
    const b = []; const rB = await C.pushFolder({ folder: ov, client: e.client, log: (l) => b.push(l), opts: { noGitleaks: true } });
    assert.equal(rB.status, 'blocked');
    assert.match(b.join('\n'), /--allow-secrets [a-f0-9]{16}/);
  } finally { e.close(); }
});

test('L3: SIGTERM mid-upload aborts the server reservation and removes the temp stage dir', { skip }, async () => {
  const e = await env();
  const px = await proxyTo(e.url, { delayPutMs: 150 });
  try {
    const big = crypto.randomBytes(3 * 1024 * 1024).toString('base64').replace(/(.{76})/g, '$1\n');
    const src = folderWith({ 'big.txt': big });
    const keyFile = path.join(tmp('oc-key-'), 'key'); fs.writeFileSync(keyFile, KEY);
    const work = tmp('oc-work-');
    const cli = path.join(__dirname, '..', 'scripts', 'overclaw-archive');
    const p = spawn(process.execPath, [cli, 'push', src, '--no-gitleaks', '--max-scan-bytes', '50000000', '--work-dir', work], {
      env: { ...process.env, OVERCLAW_URL: px.url, OVERCLAW_AGENT: 'alpha', OVERCLAW_TOKEN_FILE: keyFile },
    });
    let stderr = ''; p.stderr.on('data', d => { stderr += d; });
    const closed = new Promise(resolve => p.on('close', (code, sig) => resolve({ code, sig })));
    // wait until the upload exists on the server and at least one chunk has landed
    let seen = false;
    for (let i = 0; i < 200 && !seen; i++) {
      await new Promise(r => setTimeout(r, 50));
      const ups = await e.store.listUploads('alpha');
      if (ups.length) seen = (await e.store.receivedChunks('alpha', ups[0].uploadId)).length >= 1;
    }
    assert.ok(seen, 'upload started: ' + stderr);
    assert.ok(fs.readdirSync(work).some(n => n.startsWith('oc-archive-')), 'stage dir exists while pushing');
    p.kill('SIGTERM');
    const r = await closed;
    assert.equal(r.code, 143, stderr);
    assert.deepEqual(fs.readdirSync(work), [], 'stage dir removed');
    assert.equal((await e.store.listUploads('alpha')).length, 0, 'server reservation aborted');
    assert.equal((await e.store.usage('alpha')).pendingBytes, 0);
    assert.equal((await e.store.listRecords('alpha')).length, 0, 'nothing committed');
    assert.match(stderr, /Interrupted \(SIGTERM\)/);
    assert.ok(fs.existsSync(path.join(src, 'big.txt')), 'source untouched');
  } finally { px.srv.close(); e.close(); }
});

// ── excludes and bsdtar ──────────────────────────────────────────────────

const haveBsdTar = C.haveCommand('zstd') && (() => {
  try {
    const r = spawnSync('bsdtar', ['--version'], { encoding: 'utf8' });
    return r.status === 0 && /bsdtar|libarchive/i.test(r.stdout + r.stderr);
  } catch { return false; }
})();
const skipTar = !(C.haveTar() && C.haveCommand('zstd')) && 'tar / zstd not installed';
const skipBsd = !haveBsdTar && 'bsdtar / zstd not installed';

test('push: default excludes omit node_modules and .next; the manifest records the list and counts', { skip: skipTar }, async () => {
  const brain = fakeBrain();
  const e = await env({ brain });
  try {
    const src = folderWith({
      'ok.txt': 'hello',
      'node_modules/pkg/index.js': 'module.exports = 1;\n',
      'node_modules/pkg/secret.pem': `${FAKE_KEY_BLOCK}\nhidden\n`,
      '.next/cache/built.js': 'built',
    });
    const res = await C.pushFolder({ folder: src, client: e.client, log: silent, opts: { noGitleaks: true } });
    assert.equal(res.status, 'committed', res.error || res.status);
    const man = await e.client.manifest(res.id);
    assert.ok(man.excludes && man.excludes.patterns.includes('node_modules'));
    assert.ok(man.excludes.patterns.includes('.next'));
    const nm = man.excludes.stats.find(s => s.pattern === 'node_modules');
    assert.equal(nm.files, 2);
    assert.ok(nm.bytes > 0);
    const nxt = man.excludes.stats.find(s => s.pattern === '.next');
    assert.equal(nxt.files, 1);
    assert.ok(!man.files.some(f => String(f.path).split('/').includes('node_modules')));
    assert.ok(!man.files.some(f => String(f.path).split('/').includes('.next')));
    assert.ok(man.files.some(f => f.path === 'ok.txt'));
    const note = brain.docs.get((await e.client.get(res.id)).archive.notePath).c;
    assert.match(note, /## Excluded from this archive/);
    assert.match(note, /node_modules/);
    const dest = tmp('oc-ex-restore-');
    const r = await C.restoreArchive({ client: e.client, id: res.id, dest, log: silent });
    assert.ok(fs.existsSync(path.join(r.target, 'ok.txt')));
    assert.ok(!fs.existsSync(path.join(r.target, 'node_modules')));
    assert.ok(!fs.existsSync(path.join(r.target, '.next')));
  } finally { e.close(); }
});

test('push: a custom --exclude is recorded; a private key outside excludes still blocks', { skip: skipTar }, async () => {
  const e = await env();
  try {
    const src = folderWith({
      'keep.txt': 'keep',
      'scratch/tmp.bin': 'yyyy',
      'id.txt': `${FAKE_KEY_BLOCK}\nabc\n`,
    });
    const blocked = await C.pushFolder({
      folder: src, client: e.client, log: silent,
      opts: { noGitleaks: true, exclude: ['scratch'] },
    });
    assert.equal(blocked.status, 'blocked');
    assert.ok(blocked.findings.some(f => f.file === 'id.txt' && S.isPrivateKeyRule(f.rule)));
    assert.ok(!blocked.findings.some(f => String(f.file).startsWith('scratch')));

    const clean = folderWith({ 'keep.txt': 'keep', 'scratch/tmp.bin': 'yyyy' });
    const res = await C.pushFolder({
      folder: clean, client: e.client, log: silent,
      opts: { noGitleaks: true, exclude: ['scratch'] },
    });
    assert.equal(res.status, 'committed');
    const man = await e.client.manifest(res.id);
    assert.ok(man.excludes.patterns.includes('scratch'));
    const st = man.excludes.stats.find(s => s.pattern === 'scratch');
    assert.equal(st.files, 1);
    assert.equal(st.bytes, 4);
    assert.ok(!man.files.some(f => String(f.path).startsWith('scratch')));
    const dest = tmp('oc-ex-custom-');
    const r = await C.restoreArchive({ client: e.client, id: res.id, dest, log: silent });
    assert.ok(fs.existsSync(path.join(r.target, 'keep.txt')));
    assert.ok(!fs.existsSync(path.join(r.target, 'scratch')));
  } finally { e.close(); }
});

test('push: patterns that would exclude the root or the manifest are refused', { skip: skipTar }, async () => {
  const e = await env();
  try {
    const src = folderWith({ 'a.txt': 'x' });
    await assert.rejects(C.pushFolder({
      folder: src, client: e.client, log: silent,
      opts: { noGitleaks: true, exclude: ['manifest.json'] },
    }), /manifest/);
    await assert.rejects(C.pushFolder({
      folder: src, client: e.client, log: silent,
      opts: { noGitleaks: true, exclude: ['..'] },
    }), /exclude pattern/);
    await assert.rejects(C.pushFolder({
      folder: src, client: e.client, log: silent,
      opts: { noGitleaks: true, exclude: ['*'] },
    }), /archive root|exclude pattern/);
  } finally { e.close(); }
});

function absBin(name) {
  for (const p of ['/usr/bin/' + name, '/bin/' + name]) {
    try { if (fs.lstatSync(p).isFile()) return p; } catch {}
  }
  return null;
}
const BSDTAR = absBin('bsdtar');
const GNUTAR = absBin('tar');

async function withTar(bin, fn) {
  const prev = process.env.OVERCLAW_TAR;
  process.env.OVERCLAW_TAR = bin;
  try { return await fn(); }
  finally {
    if (prev === undefined) delete process.env.OVERCLAW_TAR;
    else process.env.OVERCLAW_TAR = prev;
  }
}

test('OVERCLAW_TAR must be an absolute path (symlink ok if it resolves to a regular executable)', () => {
  const prev = process.env.OVERCLAW_TAR;
  const expectAbs = /absolute path to a GNU tar or bsdtar/;
  try {
    process.env.OVERCLAW_TAR = 'bsdtar';
    assert.throws(() => C.resolveTar(), expectAbs);
    process.env.OVERCLAW_TAR = 'gtar';
    assert.throws(() => C.resolveTar(), expectAbs);
    process.env.OVERCLAW_TAR = './tar';
    assert.throws(() => C.resolveTar(), expectAbs);
    const dir = tmp('oc-tar-dir-');
    process.env.OVERCLAW_TAR = dir;
    assert.throws(() => C.resolveTar(), expectAbs);
    process.env.OVERCLAW_TAR = path.join(dir, 'missing');
    assert.throws(() => C.resolveTar(), expectAbs);
    if (BSDTAR) {
      process.env.OVERCLAW_TAR = BSDTAR;
      assert.equal(C.resolveTar().flavor, 'bsd');
      assert.equal(C.resolveTar().bin, fs.realpathSync(BSDTAR));
    }
    if (GNUTAR) {
      process.env.OVERCLAW_TAR = GNUTAR;
      const t = C.resolveTar();
      assert.ok(t.flavor === 'gnu' || t.flavor === 'bsd', t.flavor);
      assert.equal(t.bin, fs.realpathSync(GNUTAR));
    }
  } finally {
    if (prev === undefined) delete process.env.OVERCLAW_TAR;
    else process.env.OVERCLAW_TAR = prev;
  }
});

test('OVERCLAW_TAR follows a symlink when the resolved target is an absolute regular executable', () => {
  const prev = process.env.OVERCLAW_TAR;
  const target = GNUTAR || BSDTAR;
  if (!target) return; // no system tar to point at; other OVERCLAW_TAR tests already cover refusal
  const dir = tmp('oc-tar-link-');
  const link = path.join(dir, 'gtar');
  fs.symlinkSync(target, link);
  try {
    process.env.OVERCLAW_TAR = link;
    const t = C.resolveTar();
    assert.equal(t.bin, fs.realpathSync(target));
    assert.ok(t.flavor === 'gnu' || t.flavor === 'bsd', t.flavor);
    // dangling and directory links are refused
    const dangling = path.join(dir, 'missing');
    fs.symlinkSync(path.join(dir, 'no-such-bin'), dangling);
    process.env.OVERCLAW_TAR = dangling;
    assert.throws(() => C.resolveTar(), /absolute path to a GNU tar or bsdtar/);
    const toDir = path.join(dir, 'to-dir');
    fs.symlinkSync(dir, toDir);
    process.env.OVERCLAW_TAR = toDir;
    assert.throws(() => C.resolveTar(), /absolute path to a GNU tar or bsdtar/);
  } finally {
    if (prev === undefined) delete process.env.OVERCLAW_TAR;
    else process.env.OVERCLAW_TAR = prev;
  }
});

test('bsdTarNameBatches packs extra hard-link names in inode-unique batches', () => {
  const entries = [
    { path: 'a.txt', type: 'file', ino: '10' },
    { path: 'b.txt', type: 'file', ino: '10' },
    { path: 'c.txt', type: 'file', ino: '11' },
    { path: 'd.txt', type: 'file', ino: '10' },
    { path: 'dir', type: 'dir', ino: '1' },
  ];
  const s = C.bsdTarNameBatches('proj', entries);
  assert.deepEqual(s.main, ['proj', 'proj/a.txt', 'proj/c.txt', 'proj/dir']);
  assert.deepEqual(s.extraBatches, [['proj/b.txt'], ['proj/d.txt']]);
});

function ustarEntry(name, data) {
  const h = Buffer.alloc(512);
  Buffer.from(name).copy(h, 0, 0, 100);
  h.write('0000644\0', 100);
  h.write('0000000\0', 108);
  h.write('0000000\0', 116);
  h.write(data.length.toString(8).padStart(11, '0') + '\0', 124);
  h.write('00000000000\0', 136);
  h.write('        ', 148);
  h.write('0', 156);
  h.write('ustar\0', 257);
  h.write('00', 263);
  let sum = 0; for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  const pad = Buffer.alloc((512 - (data.length % 512)) % 512);
  return Buffer.concat([h, data, pad]);
}

function omitTarEofBuffer(buf, chunkSize) {
  return new Promise((resolve, reject) => {
    const om = new C.OmitTarEof();
    const out = [];
    om.on('data', (c) => out.push(c));
    om.on('error', reject);
    om.on('end', () => resolve(Buffer.concat(out)));
    if (!chunkSize) { om.end(buf); return; }
    for (let i = 0; i < buf.length; i += chunkSize) om.write(buf.subarray(i, i + chunkSize));
    om.end();
  });
}

test('stripTarEof and OmitTarEof keep a last-file data block that is all zeros', async () => {
  const payload = Buffer.alloc(512); // all zeros, size is a full block
  const eof = Buffer.alloc(1024); // two end-of-archive blocks
  const padding = Buffer.alloc(10 * 1024); // bsdtar-style blocking
  const entry = ustarEntry('z.bin', payload);
  const archive = Buffer.concat([entry, eof, padding]);
  const stripped = C.stripTarEof(archive);
  assert.equal(stripped.length, entry.length);
  assert.ok(stripped.equals(entry));
  // a mid-size file still loses only the EOF / padding
  const mid = ustarEntry('a.txt', Buffer.from('hello'));
  assert.ok(C.stripTarEof(Buffer.concat([mid, eof, padding])).equals(mid));
  for (const n of [100, 512, 513, 2000, archive.length]) {
    const out = await omitTarEofBuffer(archive, n);
    assert.ok(out.equals(entry), 'OmitTarEof chunk size ' + n);
  }
});

test('push and restore round-trip with bsdtar (OVERCLAW_TAR)', { skip: skipBsd || !BSDTAR && 'bsdtar not at an absolute path' }, async () => {
  await withTar(BSDTAR, async () => {
    assert.equal(C.resolveTar().flavor, 'bsd');
    const e = await env();
    try {
      const src = folderWith({
        'notes/a.md': '# hi\n',
        'empty.txt': '',
        'ok.txt': 'hello',
        'node_modules/pkg/index.js': 'should be omitted\n',
      });
      fs.mkdirSync(path.join(src, 'emptydir'));
      fs.symlinkSync('ok.txt', path.join(src, 'ln'));
      fs.linkSync(path.join(src, 'ok.txt'), path.join(src, 'ok-hard.txt'));
      const res = await C.pushFolder({ folder: src, client: e.client, log: silent, opts: { noGitleaks: true } });
      assert.equal(res.status, 'committed', res.error || res.status);
      const man = await e.client.manifest(res.id);
      assert.ok(man.excludes.patterns.includes('node_modules'));
      assert.ok(!man.files.some(f => String(f.path).includes('node_modules')));
      const dest = tmp('oc-bsd-restore-');
      const r = await C.restoreArchive({ client: e.client, id: res.id, dest, log: silent });
      assert.equal(fs.readFileSync(path.join(r.target, 'ok.txt'), 'utf8'), 'hello');
      assert.equal(fs.readFileSync(path.join(r.target, 'ok-hard.txt'), 'utf8'), 'hello');
      assert.equal(fs.readFileSync(path.join(r.target, 'notes/a.md'), 'utf8'), '# hi\n');
      assert.equal(fs.readFileSync(path.join(r.target, 'empty.txt'), 'utf8'), '');
      assert.ok(fs.lstatSync(path.join(r.target, 'ln')).isSymbolicLink());
      assert.equal(fs.readlinkSync(path.join(r.target, 'ln')), 'ok.txt');
      assert.ok(fs.statSync(path.join(r.target, 'emptydir')).isDirectory());
      assert.ok(!fs.existsSync(path.join(r.target, 'node_modules')));
    } finally { e.close(); }
  });
});

test('push with hard links commits and restores under both GNU tar and bsdtar', { skip: skipTar }, async () => {
  const bins = [];
  if (GNUTAR) bins.push(GNUTAR);
  if (BSDTAR) bins.push(BSDTAR);
  assert.ok(bins.length, 'no absolute tar binary found');
  for (const bin of bins) {
    await withTar(bin, async () => {
      const e = await env();
      try {
        const src = folderWith({ 'readme.txt': 'synthetic', 'notes/a.md': '# hi\n' });
        fs.linkSync(path.join(src, 'readme.txt'), path.join(src, 'hardlinked.txt'));
        fs.linkSync(path.join(src, 'readme.txt'), path.join(src, 'also-hard.txt'));
        const res = await C.pushFolder({ folder: src, client: e.client, log: silent, opts: { noGitleaks: true } });
        assert.equal(res.status, 'committed', `${bin}: ${res.error || res.status}`);
        const work = tmp('oc-hl-dl-');
        const file = path.join(work, 'a.tar.zst');
        await C.downloadVerified(e.client, res.id, file, res.sha256);
        const listing = await C.runTarListing(file);
        const hard = [...listing.entries].filter(([, v]) => v.type === 'hardlink');
        assert.equal(hard.length, 0, `${bin} packed a hardlink entry: ${hard.map(([k]) => k).join(', ')}`);
        for (const name of ['proj/readme.txt', 'proj/hardlinked.txt', 'proj/also-hard.txt']) {
          const ent = listing.entries.get(name);
          assert.ok(ent && ent.type === 'file', `${bin}: ${name} should be a regular file`);
        }
        const dest = tmp('oc-hl-restore-');
        const r = await C.restoreArchive({ client: e.client, id: res.id, dest, log: silent });
        assert.equal(fs.readFileSync(path.join(r.target, 'readme.txt'), 'utf8'), 'synthetic');
        assert.equal(fs.readFileSync(path.join(r.target, 'hardlinked.txt'), 'utf8'), 'synthetic');
        assert.equal(fs.readFileSync(path.join(r.target, 'also-hard.txt'), 'utf8'), 'synthetic');
      } finally { e.close(); }
    });
  }
});

test('bsdtar push keeps a hard-linked file that is last in its batch and ends in a zero block', { skip: skipBsd || !BSDTAR && 'bsdtar not at an absolute path' }, async () => {
  await withTar(BSDTAR, async () => {
    const e = await env();
    try {
      // 1024 bytes so the last 512-byte tar payload block is all zeros; the
      // leading text keeps the fixture readable. A 512-byte all-zero file is
      // flagged unscanned:binary, so allow that digest in the push.
      const zeros = Buffer.concat([Buffer.from('synthetic-zero-block\n'), Buffer.alloc(1024 - 'synthetic-zero-block\n'.length)]);
      const src = folderWith({ 'keep.txt': 'visible' });
      fs.writeFileSync(path.join(src, 'zeros.bin'), zeros);
      fs.linkSync(path.join(src, 'zeros.bin'), path.join(src, 'zeros-link.bin'));
      const batches = C.bsdTarNameBatches('proj', [
        { path: 'keep.txt', type: 'file', ino: '1' },
        { path: 'zeros.bin', type: 'file', ino: '2' },
        { path: 'zeros-link.bin', type: 'file', ino: '2' },
      ]);
      assert.deepEqual(batches.extraBatches, [['proj/zeros-link.bin']]);
      const inv = await S.inventory(src, { useGitleaks: false });
      const digest = S.findingsDigest(inv.findings);
      const res = await C.pushFolder({
        folder: src, client: e.client, log: silent,
        opts: { noGitleaks: true, allowSecrets: digest, allowReason: 'fixture ends with a 512-byte zero block' },
      });
      assert.equal(res.status, 'committed', res.error || res.deleteRefused || JSON.stringify(res.findings || []));
      const dest = tmp('oc-zero-restore-');
      const r = await C.restoreArchive({ client: e.client, id: res.id, dest, log: silent });
      assert.ok(fs.readFileSync(path.join(r.target, 'zeros.bin')).equals(zeros));
      assert.ok(fs.readFileSync(path.join(r.target, 'zeros-link.bin')).equals(zeros));
      assert.equal(fs.readFileSync(path.join(r.target, 'keep.txt'), 'utf8'), 'visible');
    } finally { e.close(); }
  });
});

function setUserXattr(file, key, val) {
  const a = spawnSync('setfattr', ['-n', key, '-v', val, file], { encoding: 'utf8' });
  if (a.status === 0) return true;
  const py = spawnSync('python3', ['-c', 'import os,sys; os.setxattr(sys.argv[1], sys.argv[2], sys.argv[3].encode())', file, key, val], { encoding: 'utf8' });
  return py.status === 0;
}

const skipXattr = (() => {
  if (skipBsd || !BSDTAR) return skipBsd || 'bsdtar not at an absolute path';
  const d = mkTmp('oc-xattr-probe-');
  const f = path.join(d, 't');
  fs.writeFileSync(f, 'x');
  return setUserXattr(f, 'user.pr68probe', 'ok') ? false : 'filesystem does not support user xattrs';
})();

test('bsdtar push does not pack file xattrs', { skip: skipXattr }, async () => {
  assert.ok(C.tarFlagArgs(BSDTAR, 'bsd').includes('--no-xattrs'));
  await withTar(BSDTAR, async () => {
    const e = await env();
    try {
      const src = folderWith({ 'ok.txt': 'hello' });
      const marked = path.join(src, 'ok.txt');
      const secret = 'xattr-value-pr68-must-not-appear';
      assert.ok(setUserXattr(marked, 'user.pr68', secret), 'could not set user.pr68');
      const res = await C.pushFolder({ folder: src, client: e.client, log: silent, opts: { noGitleaks: true } });
      assert.equal(res.status, 'committed', res.error || res.status);
      const work = tmp('oc-xattr-dl-');
      const file = path.join(work, 'a.tar.zst');
      await C.downloadVerified(e.client, res.id, file, res.sha256);
      const raw = spawnSync('zstd', ['-q', '-dc', file], { maxBuffer: 8 * 1024 * 1024 });
      assert.equal(raw.status, 0);
      const body = raw.stdout.toString('latin1');
      assert.ok(!body.includes(secret), 'xattr value leaked into the archive');
      assert.ok(!/SCHILY\.xattr|LIBARCHIVE\.xattr/.test(body), 'xattr pax keys present in the archive');
    } finally { e.close(); }
  });
});
