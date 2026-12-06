'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const A = require('../lib/archive');

const { GB, CHUNK, sha, tmpRoot, makeStore, manifestFor, fakeBrain, uploadAll, sink, appWith } = require('./helpers/archive-fixtures');

// ── config ────────────────────────────────────────────────────────────────

test('config: needs an absolute root; defaults to 8 MB chunks and a 100 GB floor', () => {
  assert.throws(() => A.parseConfig({ root: 'relative' }), /absolute/);
  const c = A.parseConfig({ root: '/tmp/x', agents: { a1: { quotaBytes: 5 } } });
  assert.equal(c.chunkSize, 8 * 1024 * 1024);
  assert.equal(c.minFreeBytes, 100 * GB);
  assert.deepEqual(c.diskPaths, ['/']);
  assert.equal(A.parseConfig({ enabled: false }).enabled, false);
  assert.throws(() => A.parseConfig({ root: '/tmp/x', agents: { 'Bad Name': {} } }), /bad agent/);
});

// ── chunk / sha validation ────────────────────────────────────────────────

test('chunks: good chunks store, bad sha / length / index are refused, re-send is a no-op', async () => {
  const { store } = makeStore();
  const data = crypto.randomBytes(CHUNK * 2 + 123);
  const up = await store.initUpload('alpha', { name: 'proj', size: data.length, sha256: sha(data) });
  assert.equal(up.totalChunks, 3);
  assert.equal(up.chunkSize, CHUNK);
  const c0 = data.subarray(0, CHUNK);

  await assert.rejects(store.putChunk('alpha', up.uploadId, 0, Buffer.from(c0), 'f'.repeat(64)), e => e.code === 'chunk_sha_mismatch' && e.status === 422);
  await assert.rejects(store.putChunk('alpha', up.uploadId, 0, Buffer.from(c0), 'nothex'), e => e.code === 'bad_sha256');
  await assert.rejects(store.putChunk('alpha', up.uploadId, 0, c0.subarray(1), sha(c0.subarray(1))), e => e.code === 'bad_chunk_length');
  await assert.rejects(store.putChunk('alpha', up.uploadId, 3, Buffer.from(c0), sha(c0)), e => e.code === 'bad_index');
  await assert.rejects(store.putChunk('alpha', up.uploadId, '1x', Buffer.from(c0), sha(c0)), e => e.code === 'bad_index');
  const last = data.subarray(CHUNK * 2);
  await assert.rejects(store.putChunk('alpha', up.uploadId, 2, Buffer.from(c0), sha(c0)), e => e.code === 'bad_chunk_length');

  assert.equal((await store.putChunk('alpha', up.uploadId, 0, Buffer.from(c0), sha(c0))).stored, true);
  assert.equal((await store.putChunk('alpha', up.uploadId, 0, Buffer.from(c0), sha(c0))).stored, false);
  await store.putChunk('alpha', up.uploadId, 2, Buffer.from(last), sha(last));
  const st = await store.uploadStatus('alpha', up.uploadId);
  assert.deepEqual(st.received, [0, 2]);
  assert.equal(st.missing, 1);
});

test('commit: refuses missing chunks, a missing manifest, and a whole-file sha mismatch', async () => {
  const { store } = makeStore();
  const data = crypto.randomBytes(CHUNK + 10);
  const wrongSha = sha(Buffer.from('not the data'));
  const up = await store.initUpload('alpha', { name: 'p', size: data.length, sha256: wrongSha });
  const c0 = data.subarray(0, CHUNK); const c1 = data.subarray(CHUNK);
  await store.putChunk('alpha', up.uploadId, 0, Buffer.from(c0), sha(c0));
  await assert.rejects(store.commit('alpha', up.uploadId), e => e.code === 'incomplete' && e.extra.missing[0] === 1);
  await store.putChunk('alpha', up.uploadId, 1, Buffer.from(c1), sha(c1));
  await assert.rejects(store.commit('alpha', up.uploadId), e => e.code === 'no_manifest');
  const m = manifestFor([['a', 1]]);
  await store.putManifest('alpha', up.uploadId, m, sha(m));
  await assert.rejects(store.commit('alpha', up.uploadId), e => e.code === 'sha_mismatch' && e.status === 422);
  assert.equal((await store.listRecords('alpha')).length, 0, 'nothing committed');
});

test('manifest: sha must match and paths must be relative', async () => {
  const { store } = makeStore();
  const data = crypto.randomBytes(100);
  const up = await store.initUpload('alpha', { name: 'p', size: data.length, sha256: sha(data) });
  const m = manifestFor([['a', 1]]);
  await assert.rejects(store.putManifest('alpha', up.uploadId, m, 'b'.repeat(64)), e => e.code === 'manifest_sha_mismatch');
  const bad = Buffer.from(JSON.stringify({ files: [{ path: '../etc/passwd', size: 1, sha256: 'a'.repeat(64) }] }));
  await assert.rejects(store.putManifest('alpha', up.uploadId, bad, sha(bad)), e => e.code === 'bad_manifest');
});

test('resume: init with the same sha256 and size returns the same upload and its chunks', async () => {
  const { store } = makeStore();
  const data = crypto.randomBytes(CHUNK * 2);
  const up = await store.initUpload('alpha', { name: 'p', size: data.length, sha256: sha(data) });
  const c0 = data.subarray(0, CHUNK);
  await store.putChunk('alpha', up.uploadId, 0, Buffer.from(c0), sha(c0));
  const again = await store.initUpload('alpha', { name: 'p', size: data.length, sha256: sha(data) });
  assert.equal(again.uploadId, up.uploadId);
  assert.deepEqual(again.received, [0]);
});

test('commit success: archive moved into place, record written, Brain index note written', async () => {
  const brain = fakeBrain();
  const { store, root } = makeStore({ brain });
  const data = crypto.randomBytes(CHUNK * 3 + 7);
  const up = await uploadAll(store, 'alpha', data, { name: 'My Project!' });
  const rec = await store.commit('alpha', up.uploadId);
  assert.equal(rec.sha256, sha(data));
  assert.equal(rec.verified, true);
  assert.match(rec.id, /^\d{8}-\d{6}-my-project-[a-f0-9]{6}$/);
  assert.equal(fs.readFileSync(path.join(root, 'alpha', rec.id + '.tar.zst')).equals(data), true);
  assert.ok(fs.existsSync(path.join(root, 'alpha', rec.id + '.manifest.json')));
  assert.equal(fs.existsSync(path.join(root, 'alpha', '.uploads', up.uploadId)), false);
  assert.ok(rec.notePath.startsWith('Archive/Alpha/'));
  const note = brain.docs.get(rec.notePath);
  assert.equal(note.o.updatedBy, 'alpha');
  for (const s of ['owner_agent: alpha', 'source_host: "host-a"', 'source_path: "/work/proj"', `sha256: ${rec.sha256}`, `size_bytes: ${data.length}`, 'src/', 'src/b.bin', 'file_count: 3']) {
    assert.ok(note.c.includes(s), 'note has ' + s);
  }
  assert.equal(brain.acts[0][1], 'archive-commit');
});

test('index note: per-agent noteDir override is used and cleaned', () => {
  const cfg = A.parseConfig({ root: '/tmp/x', agents: { beta: { quotaBytes: 1, noteDir: 'Custom/{Agent}/../Archive' } } });
  const p = A.notePathFor(cfg, { agent: 'beta', name: 'n', id: '20261206-120000-n-abcdef', createdAt: '2026-12-06T12:00:00.000Z' });
  assert.equal(p, 'Custom/Beta/Archive/2026-12-06-n-abcdef.md');
});

// ── quota ─────────────────────────────────────────────────────────────────

test('quota: per agent, counts committed and open uploads, unlisted agents refused', async () => {
  const { store } = makeStore({ quota: CHUNK * 3 });
  const d1 = crypto.randomBytes(CHUNK * 2);
  const up = await uploadAll(store, 'alpha', d1);
  await store.commit('alpha', up.uploadId);
  const d2 = crypto.randomBytes(CHUNK * 2);
  await assert.rejects(store.initUpload('alpha', { name: 'p2', size: d2.length, sha256: sha(d2) }), e => e.code === 'quota_exceeded' && e.status === 413);
  // beta has its own quota, unaffected by alpha.
  await store.initUpload('beta', { name: 'p2', size: d2.length, sha256: sha(d2) });
  const u = await store.usage('beta');
  assert.equal(u.pendingBytes, d2.length);
  assert.equal(u.usedBytes, 0);
  const d3 = crypto.randomBytes(CHUNK * 2);
  await assert.rejects(store.initUpload('beta', { name: 'p3', size: d3.length, sha256: sha(d3) }), e => e.code === 'quota_exceeded');
  await assert.rejects(store.initUpload('gamma', { name: 'p', size: 10, sha256: 'a'.repeat(64) }), e => e.code === 'agent_not_configured');
  await assert.rejects(store.initUpload('Bad Agent', { name: 'p', size: 10, sha256: 'a'.repeat(64) }), e => e.code === 'bad_agent');
  assert.equal((await store.usage('alpha')).usedBytes, d1.length);
});

test('quota: allowUnlistedAgents uses defaultQuotaBytes', async () => {
  const { store } = makeStore({ extra: { allowUnlistedAgents: true, defaultQuotaBytes: 50 } });
  await store.initUpload('gamma', { name: 'p', size: 50, sha256: 'a'.repeat(64) });
  await assert.rejects(store.initUpload('gamma', { name: 'q', size: 1, sha256: 'b'.repeat(64) }), e => e.code === 'quota_exceeded');
});

// ── low disk ──────────────────────────────────────────────────────────────

test('low disk: init, chunk writes and commit are refused under the 100 GB floor', async () => {
  const { store, state } = makeStore();
  const data = crypto.randomBytes(CHUNK + 1);
  state.free = 99 * GB;
  await assert.rejects(store.initUpload('alpha', { name: 'p', size: data.length, sha256: sha(data) }), e => e.code === 'low_disk' && e.status === 507 && e.extra.minFreeBytes === 100 * GB);
  state.free = 100 * GB + 10; // the upload itself would cross the floor
  await assert.rejects(store.initUpload('alpha', { name: 'p', size: data.length, sha256: sha(data) }), e => e.code === 'low_disk');
  state.free = 388 * GB;
  const up = await uploadAll(store, 'alpha', data);
  state.free = 50 * GB;
  const c0 = data.subarray(0, CHUNK);
  // Re-sending a stored chunk writes nothing, so it still answers; a new write is refused.
  assert.equal((await store.putChunk('alpha', up.uploadId, 0, Buffer.from(c0), sha(c0))).stored, false);
  await assert.rejects(store.commit('alpha', up.uploadId), e => e.code === 'low_disk');
  state.free = 388 * GB;
  assert.equal((await store.commit('alpha', up.uploadId)).verified, true);
});

test('low disk: a new chunk write is refused under the floor', async () => {
  const { store, state } = makeStore();
  const data = crypto.randomBytes(CHUNK * 2);
  const up = await store.initUpload('alpha', { name: 'p', size: data.length, sha256: sha(data) });
  state.free = 99 * GB;
  const c1 = data.subarray(CHUNK);
  await assert.rejects(store.putChunk('alpha', up.uploadId, 1, Buffer.from(c1), sha(c1)), e => e.code === 'low_disk' && e.status === 507);
  assert.deepEqual((await store.uploadStatus('alpha', up.uploadId)).received, []);
});

test('low disk: the smallest free value across watched paths wins', () => {
  const root = tmpRoot();
  const cfg = A.parseConfig({ root, diskPaths: ['/', '/data'], agents: { alpha: { quotaBytes: 1 } } });
  const store = new A.ArchiveStore(cfg, { freeBytes: (p) => (p === '/data' ? 10 * GB : 900 * GB) });
  assert.throws(() => store.assertDisk(0), e => e.code === 'low_disk' && e.extra.freeBytes === 10 * GB);
});

// ── restore integrity ─────────────────────────────────────────────────────

test('restore: streams the exact bytes when the sha256 matches', async () => {
  const { store } = makeStore();
  const data = crypto.randomBytes(3 * 1024 * 1024 + 5);
  const up = await store.initUpload('alpha', { name: 'p', size: data.length, sha256: sha(data) });
  const m = manifestFor([['a', 1]]);
  await store.putManifest('alpha', up.uploadId, m, sha(m));
  for (let i = 0; i < up.totalChunks; i++) {
    const c = data.subarray(i * CHUNK, Math.min(data.length, (i + 1) * CHUNK));
    await store.putChunk('alpha', up.uploadId, i, Buffer.from(c), sha(c));
  }
  const rec = await store.commit('alpha', up.uploadId);
  const out = sink();
  const r = await store.streamVerified('alpha', rec.id, out);
  assert.equal(r.sha256, sha(data));
  assert.equal(out.data().equals(data), true);
});

test('restore: a corrupted stored file is cut short, never sent as complete', async () => {
  const { store, root } = makeStore();
  const data = crypto.randomBytes(2 * 1024 * 1024 + 99);
  const up = await uploadAll(store, 'alpha', data);
  const rec = await store.commit('alpha', up.uploadId);
  const file = path.join(root, 'alpha', rec.id + '.tar.zst');
  const bad = Buffer.from(data); bad[1000] ^= 0xff; fs.writeFileSync(file, bad);
  const out = sink();
  out.on('error', () => {});
  await assert.rejects(store.streamVerified('alpha', rec.id, out), e => e.code === 'stored_sha_mismatch');
  assert.ok(out.data().length < data.length, 'last block withheld');
});

test('restore: bad ids and other agents are refused', async () => {
  const { store } = makeStore();
  await assert.rejects(store.getRecord('alpha', '../../etc/passwd'), e => e.code === 'bad_id');
  await assert.rejects(store.getRecord('alpha', '20261206-120000-x-abcdef'), e => e.code === 'not_found');
});

test('manifest summary: top-level dirs, counts and largest items', () => {
  const s = A.summarizeManifest({ files: [
    { path: 'a/x', size: 10, sha256: 'a'.repeat(64) }, { path: 'a/y/z', size: 30, sha256: 'a'.repeat(64) },
    { path: 'b/q', size: 5, sha256: 'a'.repeat(64) }, { path: 'top.txt', size: 1, sha256: 'a'.repeat(64) },
    { path: 'link', type: 'symlink', size: 0 },
  ] }, 2);
  assert.equal(s.fileCount, 4);
  assert.equal(s.totalBytes, 46);
  assert.deepEqual(s.topDirs.map(d => d.name), ['a/', 'b/', '(top level files)']);
  assert.deepEqual(s.largest.map(i => i.path), ['a/y/z', 'a/x']);
});

// ── routes (auth roles) ───────────────────────────────────────────────────

test('routes: agents need X-Agent-Name, only see their own archives; viewers refused; admin lists all', async () => {
  const { store } = makeStore();
  const srv = await appWith(store, (req) => {
    const k = req.headers.authorization;
    if (k === 'Bearer agent') return { type: 'agent', name: req.headers['x-agent-name'] || 'agent' };
    if (k === 'Bearer admin') return { type: 'user', name: 'jim', role: 'admin' };
    if (k === 'Bearer viewer') return { type: 'user', name: 'v', role: 'viewer' };
    return null;
  });
  const base = `http://127.0.0.1:${srv.address().port}/api/brain/archive`;
  try {
    assert.equal((await fetch(base)).status, 401);
    assert.equal((await fetch(base, { headers: { Authorization: 'Bearer agent' } })).status, 400);
    const ok = await fetch(base, { headers: { Authorization: 'Bearer agent', 'X-Agent-Name': 'alpha' } });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).usage.agent, 'alpha');
    assert.equal((await fetch(base + '?agent=beta', { headers: { Authorization: 'Bearer agent', 'X-Agent-Name': 'alpha' } })).status, 403);
    assert.equal((await fetch(base, { headers: { Authorization: 'Bearer viewer' } })).status, 403);
    const adm = await (await fetch(base, { headers: { Authorization: 'Bearer admin' } })).json();
    assert.deepEqual(adm.agents.map(a => a.agent), ['alpha', 'beta']);
    // admin cannot upload
    const w = await fetch(base + '/uploads', { method: 'POST', headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(w.status, 403);
  } finally { srv.close(); }
});

test('routes: unconfigured host answers 503', async () => {
  const srv = await appWith(null, () => ({ type: 'agent', name: 'alpha' }));
  try {
    const r = await fetch(`http://127.0.0.1:${srv.address().port}/api/brain/archive`, { headers: { 'X-Agent-Name': 'alpha' } });
    assert.equal(r.status, 503);
  } finally { srv.close(); }
});


// ── stream mode (size unknown at start) ───────────────────────────────────

async function streamUp(store, agent, data, { maxBytes = data.length + CHUNK, name = 'proj', secretScan } = {}) {
  const up = await store.initUpload(agent, { name, maxBytes, sourceHost: 'host-a', sourcePath: '/work/proj', secretScan });
  const m = manifestFor([['a.txt', 10]]);
  await store.putManifest(agent, up.uploadId, m, sha(m));
  const n = Math.ceil(data.length / CHUNK);
  for (let i = 0; i < n; i++) { const c = data.subarray(i * CHUNK, Math.min(data.length, (i + 1) * CHUNK)); await store.putChunk(agent, up.uploadId, i, Buffer.from(c), sha(c)); }
  return { up, n };
}

test('stream: init needs maxBytes and reserves it against quota; a chunk past maxBytes is refused', async () => {
  const { store } = makeStore({ quota: CHUNK * 10 });
  await assert.rejects(store.initUpload('alpha', { name: 'p' }), e => e.code === 'bad_size');
  const up = await store.initUpload('alpha', { name: 'p', maxBytes: CHUNK * 6 });
  assert.equal(up.mode, 'stream'); assert.equal(up.totalChunks, null);
  assert.equal((await store.usage('alpha')).pendingBytes, CHUNK * 6);
  await assert.rejects(store.initUpload('alpha', { name: 'q', maxBytes: CHUNK * 6 }), e => e.code === 'quota_exceeded');
  const big = crypto.randomBytes(CHUNK);
  await assert.rejects(store.putChunk('alpha', up.uploadId, 6, big, sha(big)), e => e.code === 'over_max_bytes');
  await store.putChunk('alpha', up.uploadId, 5, big, sha(big));
});

test('stream: commit checks count, size, sha, missing and short middle chunks', async () => {
  const { store } = makeStore();
  const data = crypto.randomBytes(CHUNK * 2 + 100);
  const { up } = await streamUp(store, 'alpha', data);
  const good = { size: data.length, sha256: sha(data), totalChunks: 3 };
  await assert.rejects(store.commit('alpha', up.uploadId, { ...good, totalChunks: 2 }), e => e.code === 'bad_chunk_count');
  await assert.rejects(store.commit('alpha', up.uploadId, { ...good, sha256: sha('x') }), e => e.code === 'sha_mismatch');
  await assert.rejects(store.commit('alpha', up.uploadId, { ...good, size: data.length + CHUNK, totalChunks: 4 }), e => e.code === 'incomplete' || e.code === 'bad_chunk_length');
  await assert.rejects(store.commit('alpha', up.uploadId, { ...good, size: data.length + 1 }), e => e.code === 'sha_mismatch' || e.code === 'bad_chunk_length');
  await assert.rejects(store.commit('alpha', up.uploadId, {}), e => e.code === 'bad_size');
  await assert.rejects(store.commit('alpha', up.uploadId, { size: CHUNK * 20, sha256: sha(data), totalChunks: 20 }), e => e.code === 'over_max_bytes');
  const rec = await store.commit('alpha', up.uploadId, good);
  assert.equal(rec.size, data.length); assert.equal(rec.sha256, sha(data));
  assert.equal((await store.usage('alpha')).pendingBytes, 0);
});

test('stream: a short chunk in the middle and chunks past the declared end are refused', async () => {
  const { store } = makeStore();
  const up = await store.initUpload('alpha', { name: 'p', maxBytes: CHUNK * 5 });
  const m = manifestFor([['a', 1]]); await store.putManifest('alpha', up.uploadId, m, sha(m));
  const short = crypto.randomBytes(1000); const full = crypto.randomBytes(CHUNK);
  await store.putChunk('alpha', up.uploadId, 0, short, sha(short));
  await store.putChunk('alpha', up.uploadId, 1, full, sha(full));
  const data = Buffer.concat([short, full]);
  await assert.rejects(store.commit('alpha', up.uploadId, { size: data.length, sha256: sha(data), totalChunks: 2 }), e => e.code === 'bad_chunk_length');
  const up2 = await store.initUpload('alpha', { name: 'p2', maxBytes: CHUNK * 5 });
  await store.putManifest('alpha', up2.uploadId, m, sha(m));
  await store.putChunk('alpha', up2.uploadId, 0, full, sha(full)); await store.putChunk('alpha', up2.uploadId, 1, full, sha(full));
  await assert.rejects(store.commit('alpha', up2.uploadId, { size: full.length, sha256: sha(full), totalChunks: 1 }), e => e.code === 'extra_chunks');
});

test('stream: aborting an upload frees its quota reservation', async () => {
  const { store } = makeStore({ quota: CHUNK * 10 });
  const up = await store.initUpload('alpha', { name: 'p', maxBytes: CHUNK * 8 });
  assert.equal((await store.usage('alpha')).pendingBytes, CHUNK * 8);
  await store.abort('alpha', up.uploadId);
  assert.equal((await store.usage('alpha')).pendingBytes, 0);
});

test('index note: backticks and wikilinks in names cannot break out; secret scan is an unverified client claim', async () => {
  const brain = fakeBrain();
  const { store } = makeStore({ brain });
  const data = crypto.randomBytes(CHUNK + 5);
  const { up } = await streamUp(store, 'alpha', data, { secretScan: { status: 'passed', findings: 0 } });
  const man = Buffer.from(JSON.stringify({ version: 1, root: 'proj', files: [{ path: 'a`b`[[evil]]|c.txt', type: 'file', size: 3, sha256: 'a'.repeat(64) }] }));
  await store.putManifest('alpha', up.uploadId, man, sha(man));
  const rec = await store.commit('alpha', up.uploadId, { size: data.length, sha256: sha(data), totalChunks: 2 });
  const note = brain.docs.get(rec.notePath).c;
  assert.ok(!note.includes('a`b`'));
  assert.ok(!note.includes('[[evil]]'));
  assert.ok(note.includes('secret_scan: "unverified-client-claim"'));
  assert.ok(note.includes('secret_scan_claim: "passed"'));
});

test('manifest: unsafe root names are refused', async () => {
  const { store } = makeStore();
  const up = await store.initUpload('alpha', { name: 'p', maxBytes: CHUNK });
  for (const root of ['../x', 'a/b', '..', 'a\\b', '']) {
    const m = Buffer.from(JSON.stringify({ root, files: [{ path: 'a', size: 1, sha256: 'a'.repeat(64) }] }));
    await assert.rejects(store.putManifest('alpha', up.uploadId, m, sha(m)), e => e.code === 'bad_manifest', JSON.stringify(root));
  }
});

// ── follow-ups: L4 root guard and modes, L5 global cap ────────────────────

test('root guard: a root inside, equal to or containing the vault, repo or data dir is refused', () => {
  const vault = tmpRoot(); const data = tmpRoot();
  assert.throws(() => A.assertRootAllowed(path.join(vault, 'archive'), [vault]), /must not be inside/);
  assert.throws(() => A.assertRootAllowed(vault, [vault]), /must not be inside/);
  assert.throws(() => A.assertRootAllowed(path.dirname(vault), [vault]), /must not be inside/);
  assert.throws(() => A.assertRootAllowed(path.join(data, 'x', 'y'), [vault, data]), /must not be inside/);
  assert.doesNotThrow(() => A.assertRootAllowed(tmpRoot(), [vault, data]));
  // a symlink into the vault does not slip through
  const link = path.join(tmpRoot(), 'sneaky'); fs.symlinkSync(vault, link);
  assert.throws(() => A.assertRootAllowed(link, [vault]), /must not be inside/);
});

test('root guard: the store, and createArchiveStoreFromConfig, refuse a root inside the repo; modes are 0700 and 0600', async () => {
  const repo = path.resolve(__dirname, '..');
  const cfgFile = path.join(tmpRoot(), 'archive.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ root: path.join(repo, 'archive-root-should-not-exist'), agents: { alpha: { quotaBytes: 1000000 } } }));
  assert.throws(() => A.createArchiveStoreFromConfig({ file: cfgFile, logger: { warn() {}, log() {} } }), /must not be inside/);
  assert.equal(fs.existsSync(path.join(repo, 'archive-root-should-not-exist')), false, 'nothing was created in the repo');

  // an existing 0750 root is tightened
  const loose = tmpRoot(); fs.chmodSync(loose, 0o750);
  const cfg = A.parseConfig({ root: loose, chunkSize: CHUNK, minFreeBytes: 0, diskPaths: ['/'], agents: { alpha: { quotaBytes: 10 * 1024 * 1024 } } });
  const store = new A.ArchiveStore(cfg, { freeBytes: () => 500 * GB, logger: { warn() {}, log() {} } });
  assert.equal(fs.statSync(loose).mode & 0o777, 0o700);
  const data = crypto.randomBytes(CHUNK + 5);
  const up = await uploadAll(store, 'alpha', data);
  const rec = await store.commit('alpha', up.uploadId);
  for (const f of [`${rec.id}.tar.zst`, `${rec.id}.manifest.json`, `${rec.id}.record.json`]) {
    assert.equal(fs.statSync(path.join(loose, 'alpha', f)).mode & 0o777, 0o600, f);
  }
  assert.equal(fs.statSync(path.join(loose, 'alpha')).mode & 0o077, 0, 'agent dir is private');
});

test('global cap: reserves across agents, refuses over the cap, is reported in usage, 0 means no cap', async () => {
  const { store } = makeStore({ quota: 100 * CHUNK, extra: { globalQuotaBytes: CHUNK * 3 } });
  const a = await store.initUpload('alpha', { name: 'p', maxBytes: CHUNK * 2 });
  assert.equal(a.mode, 'stream');
  await assert.rejects(store.initUpload('beta', { name: 'q', maxBytes: CHUNK * 2 }), e => e.code === 'global_quota_exceeded');
  const u = await store.usage('alpha');
  assert.equal(u.globalQuotaBytes, CHUNK * 3);
  assert.equal(u.globalUsedBytes, CHUNK * 2);
  await store.initUpload('beta', { name: 'q', maxBytes: CHUNK });
  await store.abort('alpha', a.uploadId);
  await store.initUpload('beta', { name: 'r', maxBytes: CHUNK * 2 });

  const { store: free } = makeStore({ quota: 100 * CHUNK });
  await free.initUpload('alpha', { name: 'p', maxBytes: CHUNK * 50 });
  await free.initUpload('beta', { name: 'q', maxBytes: CHUNK * 50 });
  assert.equal((await free.usage('alpha')).globalQuotaBytes, undefined);
});

test('mdCell: backslashes are escaped first so they cannot undo a later pipe escape', () => {
  assert.equal(A.mdCell('a|b'), 'a\\|b');
  assert.equal(A.mdCell('a\\b'), 'a\\\\b');
  // input a, backslash, pipe, b  ->  a, \\, \\, \|, b
  assert.equal(A.mdCell('a\\|b'), 'a\\\\\\|b');
  assert.equal(A.mdCell('end\\'), 'end\\\\');
  assert.ok(!A.mdCell('x\\`y[[z]]').includes('`'));
  assert.ok(!A.mdCell('x\\`y[[z]]').includes('[['));
});

test('prototype agent names are not treated as configured and never get an undefined quota', async () => {
  const { store } = makeStore(); // allowUnlistedAgents defaults false; only alpha and beta
  assert.equal(Object.getPrototypeOf(store.cfg.agents), null);
  assert.equal(Object.hasOwn(store.cfg.agents, 'constructor'), false);
  // constructor is all lowercase, so it passes AGENT_RE and must be stopped by the map lookup.
  assert.ok(A.AGENT_RE.test('constructor'));
  assert.throws(() => store.agentConfig('constructor'), e => e.code === 'agent_not_configured' && e.status === 403);
  await assert.rejects(store.initUpload('constructor', { name: 'p', maxBytes: 1000 }), e => e.code === 'agent_not_configured' && e.status === 403);
  await assert.rejects(store.usage('constructor'), e => e.code === 'agent_not_configured');
  // __proto__, toString and hasOwnProperty fail AGENT_RE (underscores or capitals) and are 400.
  for (const name of ['__proto__', 'toString', 'hasOwnProperty']) {
    assert.equal(A.AGENT_RE.test(name), false, name);
    assert.throws(() => store.agentConfig(name), e => e.code === 'bad_agent' && e.status === 400, name);
    await assert.rejects(store.initUpload(name, { name: 'p', maxBytes: 1000 }), e => e.code === 'bad_agent' && e.status === 400, name);
  }
  const srv = await appWith(store, (req) => ({ type: 'agent', name: req.headers['x-agent-name'] || 'constructor' }));
  try {
    const r = await fetch(`http://127.0.0.1:${srv.address().port}/api/brain/archive`, { headers: { 'X-Agent-Name': 'constructor' } });
    assert.equal(r.status, 403);
    const j = await r.json();
    assert.equal(j.code, 'agent_not_configured');
    assert.ok(!j.usage, 'no usage object with an undefined quota');
    // The route lowercases the header, so toString / hasOwnProperty become
    // ordinary unlisted names and get 403. __proto__ still fails AGENT_RE (400).
    for (const name of ['toString', 'hasOwnProperty']) {
      const r2 = await fetch(`http://127.0.0.1:${srv.address().port}/api/brain/archive`, { headers: { 'X-Agent-Name': name } });
      assert.equal(r2.status, 403, name);
      const j2 = await r2.json();
      assert.equal(j2.code, 'agent_not_configured', name);
      assert.ok(!j2.usage);
    }
    const r3 = await fetch(`http://127.0.0.1:${srv.address().port}/api/brain/archive`, { headers: { 'X-Agent-Name': '__proto__' } });
    assert.equal(r3.status, 400);
    assert.equal((await r3.json()).code, 'bad_agent');
  } finally { srv.close(); }
});
