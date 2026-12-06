'use strict';
// Brain Archive remote ingest, Phase 1: end to end against an in-memory object
// store (and the GCS JSON API adapter against a local fake), with the pilot
// agent limited to the same prefixes as the IAM conditions in the design doc.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawnSync } = require('child_process');
const age = require('../lib/archiveAge');
const R = require('../lib/archiveRemote');
const H = require('../lib/archiveRemoteHost');
const { MemoryObjectStore, GcsObjectStore, scopedStore } = require('../lib/archiveObjectStore');
const { makeStore, mkTmp, fakeBrain } = require('./helpers/archive-fixtures');

const haveTools = spawnSync('tar', ['--version'], { encoding: 'utf8' }).stdout?.includes('GNU tar') && spawnSync('zstd', ['--version']).status === 0;
const skip = haveTools ? false : 'needs GNU tar and zstd';
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const quiet = { warn() {}, log() {} };

function pilotScope(objects, agent = 'alpha') {
  return scopedStore(objects, {
    create: [`inbox/${agent}/`, `outbox/${agent}/requests/`],
    get: [`receipts/${agent}/`, `outbox/${agent}/tickets/`, `outbox/${agent}/objects/`],
  });
}

function setup({ quota, extra, inventory, requireGitleaks = false, brain = null } = {}) {
  const { store, root, state } = makeStore({ quota, extra, brain });
  const objects = new MemoryObjectStore();
  const hostAge = age.generateIdentity();
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const cfg = H.parseRemoteConfig({ remote: { enabled: true, bucket: 'test-bucket', emulatorNoAuth: true, ageKeyFile: '/x', receiptKeyFile: '/y', pilotAgent: 'alpha', requireGitleaks, ticketTtlMinutes: 60 } });
  const host = new H.RemoteIngest({ store, objects, cfg, ageIdentity: hostAge.identity, signKey: privateKey, logger: quiet, inventory });
  const clientCfg = R.parseClientConfig({ agent: 'alpha', hostAgeRecipient: hostAge.recipient, receiptPublicKey: R.rawEdPublic(publicKey), pollSeconds: 1, receiptTimeoutSeconds: 5 }, {});
  const pilot = pilotScope(objects);
  // The client "sleeps" by letting the host poll once, so tests run without timers.
  const tick = async () => { await host.pollOnce(); };
  return { store, root, state, objects, pilot, host, hostAge, privateKey, publicKey, clientCfg, tick };
}

function makeFolder(files) {
  const base = mkTmp('oc-remote-src-');
  const dir = path.join(base, 'proj');
  fs.mkdirSync(dir);
  for (const [p, data] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }); fs.writeFileSync(path.join(dir, p), data); }
  return { base, dir };
}

const opts = (extra = {}) => ({ noGitleaks: true, workDir: mkTmp('oc-remote-work-'), receiptTimeoutSeconds: 5, pollSeconds: 1, ...extra });

// Minimal ustar writer so tests can build hostile archives byte for byte.
function tarEntry(name, { type = '0', data = Buffer.alloc(0), size } = {}) {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, 'utf8');
  h.write(type === '5' ? '0000755\0' : '0000644\0', 100); h.write('0000000\0', 108); h.write('0000000\0', 116);
  const len = size != null ? size : data.length;
  h.write(len.toString(8).padStart(11, '0') + '\0', 124);
  h.write('00000000000\0', 136);
  h.write('        ', 148); h.write(type, 156); h.write('ustar\0', 257); h.write('00', 263);
  let sum = 0; for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  const pad = Buffer.alloc((512 - (len % 512)) % 512);
  return Buffer.concat([h, data, pad]);
}
const tarEnd = () => Buffer.alloc(1024);
const zstd = (buf) => { const r = spawnSync('zstd', ['-q', '-c', '-3'], { input: buf, maxBuffer: 1 << 30 }); assert.strictEqual(r.status, 0); return r.stdout; };

/** Upload a hand-built archive the way a token holder could, bypassing the CLI. */
async function craftUpload(t, { manifest, tarBuf, envelope = {} }) {
  const id = crypto.randomBytes(16).toString('hex');
  const mBuf = Buffer.from(JSON.stringify(manifest));
  const inner = zstd(tarBuf);
  const cipher = await age.encryptBuffer(inner, t.hostAge.recipient);
  await t.pilot.put(R.P.manifest('alpha', id), await age.encryptBuffer(mBuf, t.hostAge.recipient), { ifGenerationMatch: 0 });
  await t.pilot.put(R.P.chunk('alpha', id, 0), cipher, { ifGenerationMatch: 0 });
  const env = {
    v: 1, agent: 'alpha', uploadId: id, totalChunks: 1, cipherSize: cipher.length, cipherSha256: sha(cipher),
    innerSize: inner.length, innerSha256: sha(inner), manifestSha256: sha(mBuf), name: manifest.root,
    sourceHost: 'h', sourcePath: '/p', secretScan: { status: 'passed', tool: 'builtin', findings: 0 }, ...envelope,
  };
  await t.pilot.put(R.P.complete('alpha', id), Buffer.from(JSON.stringify(env)), { ifGenerationMatch: 0 });
  return { id, env };
}
const fileEntry = (p, data) => ({ path: p, type: 'file', size: data.length, sha256: sha(data), mode: 420, mtime: '2026-12-06T00:00:00.000Z' });
const baseManifest = (files) => ({ version: 1, root: 'proj', sourceHost: 'h', sourcePath: '/p', createdAt: '2026-12-06T00:00:00Z', files });
const receiptOf = async (t, id) => R.verifyDoc((await t.objects.getBuffer(R.P.receipt('alpha', id))).body, t.publicKey, { type: 'receipt', uploadId: id });

// ── age ──────────────────────────────────────────────────────────────────

test('age: round trip, chunk boundaries, cap and tamper', async () => {
  const k = age.generateIdentity();
  assert.strictEqual(age.recipientOf(k.identity), k.recipient);
  for (const n of [0, 1, 65536, 65537, 300000]) {
    const p = crypto.randomBytes(n);
    const c = await age.encryptBuffer(p, k.recipient);
    assert.ok(c.subarray(0, 22).toString() === 'age-encryption.org/v1\n');
    assert.deepStrictEqual(await age.decryptBuffer(c, k.identity), p);
  }
  const c = await age.encryptBuffer(Buffer.alloc(200000), k.recipient);
  await assert.rejects(age.decryptBuffer(c, k.identity, { maxOutputBytes: 1000 }), e => e.code === 'too_large');
  const bad = Buffer.from(c); bad[bad.length - 5] ^= 1;
  await assert.rejects(age.decryptBuffer(bad, k.identity));
  await assert.rejects(age.decryptBuffer(c.subarray(0, c.length - 20), k.identity));
  await assert.rejects(age.decryptBuffer(c, age.generateIdentity().identity), /no identity matched/);
});

test('age: interoperates with the age CLI when it is installed', { skip: spawnSync('age', ['--version']).status === 0 ? false : 'age CLI not installed' }, async () => {
  const d = mkTmp('oc-age-');
  const k = age.generateIdentity();
  fs.writeFileSync(path.join(d, 'id'), k.identity + '\n', { mode: 0o600 });
  const p = crypto.randomBytes(150000);
  fs.writeFileSync(path.join(d, 'ours.age'), await age.encryptBuffer(p, k.recipient));
  assert.deepStrictEqual(spawnSync('age', ['-d', '-i', path.join(d, 'id'), path.join(d, 'ours.age')], { maxBuffer: 1 << 26 }).stdout, p);
  fs.writeFileSync(path.join(d, 'p'), p);
  assert.strictEqual(spawnSync('age', ['-r', k.recipient, '-o', path.join(d, 'theirs.age'), path.join(d, 'p')]).status, 0);
  assert.deepStrictEqual(await age.decryptBuffer(fs.readFileSync(path.join(d, 'theirs.age')), k.identity), p);
});

// ── signing ──────────────────────────────────────────────────────────────

test('receipts: tampered body, wrong key and unsigned are rejected', () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const pinned = R.parseReceiptPublicKey(R.rawEdPublic(publicKey));
  const doc = R.signDoc({ type: 'receipt', status: 'committed', agent: 'alpha', uploadId: 'a'.repeat(32), size: 5 }, privateKey);
  assert.strictEqual(R.verifyDoc(JSON.stringify(doc), pinned, { type: 'receipt' }).size, 5);
  const tampered = JSON.parse(JSON.stringify(doc)); tampered.body.size = 6;
  assert.throws(() => R.verifyDoc(JSON.stringify(tampered), pinned), /signature/);
  const other = R.signDoc(doc.body, crypto.generateKeyPairSync('ed25519').privateKey);
  assert.throws(() => R.verifyDoc(JSON.stringify(other), pinned), /signature/);
  assert.throws(() => R.verifyDoc(JSON.stringify({ v: 1, body: doc.body }), pinned), /malformed/);
  assert.throws(() => R.verifyDoc(JSON.stringify(doc), pinned, { type: 'ticket' }), /type/);
  assert.throws(() => R.parseClientConfig({ agent: 'alpha', hostAgeRecipient: age.generateIdentity().recipient }, {}), /receiptPublicKey/);
});

// ── end to end ───────────────────────────────────────────────────────────

test('push: happy path commits through the store, signed receipt, inbox cleaned, pilot never lists or deletes', { skip }, async () => {
  const brain = fakeBrain();
  const t = setup({ brain });
  const { dir } = makeFolder({ 'a.txt': 'hello\n', 'sub/b.txt': 'line of plain text\n'.repeat(12000) });
  const res = await R.pushRemote({ folder: dir, cfg: t.clientCfg, objects: t.pilot, opts: opts({ cipherChunkSize: 65536 }), sleep: t.tick });
  assert.strictEqual(res.status, 'committed');
  const rec = await t.store.getRecord('alpha', res.id);
  assert.strictEqual(rec.sha256, res.sha256);
  assert.match(rec.secretScan.tool, /^host:/);
  assert.ok(brain.docs.size === 1, 'index note written by the existing store');
  assert.deepStrictEqual((await t.objects.list('inbox/')).map(o => o.key), []);
  const body = await receiptOf(t, res.uploadId);
  assert.strictEqual(body.status, 'committed'); assert.strictEqual(body.archiveId, res.id);
  assert.ok(/^[a-f0-9]{64}$/.test(body.manifestSha256), 'receipt includes manifestSha256');
  assert.strictEqual(body.objectKey, R.P.complete('alpha', res.uploadId));
  assert.ok(fs.existsSync(dir), 'folder kept without --delete-local');
  // prefix isolation: the pilot cannot read another agent, list, delete or write a receipt
  await assert.rejects(t.pilot.getBuffer('receipts/beta/x.json'), e => e.code === 'forbidden');
  await assert.rejects(t.pilot.list('receipts/'), e => e.code === 'forbidden');
  await assert.rejects(t.pilot.delete(R.P.receipt('alpha', res.uploadId)), e => e.code === 'forbidden');
  await assert.rejects(t.pilot.put(R.P.receipt('alpha', 'f'.repeat(32)), Buffer.from('{}'), { ifGenerationMatch: 0 }), e => e.code === 'forbidden');
});

test('push --delete-local: deletes only after a host-staged copy verifies; restore via ticket', { skip }, async () => {
  const t = setup();
  const data = { 'a.txt': 'restore me\n', 'deep/x/y.txt': 'y'.repeat(70000) };
  const { dir } = makeFolder(data);
  const res = await R.pushRemote({ folder: dir, cfg: t.clientCfg, objects: t.pilot, opts: opts({ deleteLocal: true }), sleep: t.tick });
  assert.strictEqual(res.status, 'committed'); assert.strictEqual(res.deleted, true);
  assert.ok(!fs.existsSync(dir));
  const dest = mkTmp('oc-remote-dest-');
  const r = await R.restoreRemote({ cfg: t.clientCfg, objects: t.pilot, id: res.id, dest, sleep: t.tick, opts: { receiptTimeoutSeconds: 5, pollSeconds: 1 } });
  assert.strictEqual(r.target, path.join(dest, 'proj'));
  assert.strictEqual(fs.readFileSync(path.join(dest, 'proj', 'deep/x/y.txt'), 'utf8'), data['deep/x/y.txt']);
  // requests are consumed; tickets and objects expire
  assert.deepStrictEqual(await t.objects.list('outbox/alpha/requests/'), []);
  assert.ok((await t.objects.list('outbox/alpha/objects/')).length >= 2);
  t.host.now = () => new Date(Date.now() + 2 * 3600 * 1000);
  await t.host.pollOnce();
  assert.deepStrictEqual(await t.objects.list('outbox/'), []);
});

test('restore: another agent\'s archive id gets a signed rejected ticket', { skip }, async () => {
  const t = setup();
  await assert.rejects(R.restoreRemote({ cfg: t.clientCfg, objects: t.pilot, id: '20261206-000000-proj-abcdef', dest: mkTmp(), sleep: t.tick, opts: { receiptTimeoutSeconds: 5, pollSeconds: 1 } }), /not_found/);
});

test('tampered or forged receipt is ignored; --delete-local keeps the folder', { skip }, async () => {
  const t = setup();
  const forger = crypto.generateKeyPairSync('ed25519').privateKey;
  const { dir } = makeFolder({ 'a.txt': 'keep me\n' });
  let fakeNow = Date.now();
  const res = R.pushRemote({
    folder: dir, cfg: t.clientCfg, objects: t.pilot, opts: opts({ deleteLocal: true, receiptTimeoutSeconds: 5 }),
    // never let the host run; advance time instead
    sleep: async () => { fakeNow += 1000; },
    hooks: {
      beforeComplete: async ({ uploadId, envelope }) => {
        const body = { type: 'receipt', status: 'committed', agent: 'alpha', uploadId, archiveId: '20261206-000000-proj-abcdef', cipherSha256: envelope.cipherSha256, innerSha256: envelope.innerSha256, size: envelope.innerSize, verified: true };
        await t.objects.put(R.P.receipt('alpha', uploadId), Buffer.from(JSON.stringify(R.signDoc(body, forger))), { ifGenerationMatch: 0 });
      },
    },
  });
  const realNow = Date.now; Date.now = () => fakeNow;
  try { await assert.rejects(res, e => e.code === 'bad_signature'); } finally { Date.now = realNow; }
  assert.ok(fs.existsSync(path.join(dir, 'a.txt')), 'folder kept');
  assert.strictEqual((await t.store.listRecords('alpha')).length, 0);
});

test('host re-scan: a private key the client did not report gets a signed reject receipt', { skip }, async () => {
  const t = setup();
  const PK = ['OPENSSH', 'PRIVATE', 'KEY'].join(' '); // built at runtime so the repo itself holds no key block
  const key = Buffer.from(`-----BEGIN ${PK}-----\n${'A'.repeat(70)}\n-----END ${PK}-----\n`);
  const ok = Buffer.from('fine\n');
  const manifest = baseManifest([fileEntry('notes.txt', ok), fileEntry('deploy/id_ed25519', key), { path: 'deploy', type: 'dir', size: 0, mode: 493, mtime: '2026-12-06T00:00:00.000Z' }]);
  const mBuf = Buffer.from(JSON.stringify(manifest));
  const tarBuf = Buffer.concat([tarEntry('manifest.json', { data: mBuf }), tarEntry('proj/', { type: '5' }), tarEntry('proj/notes.txt', { data: ok }), tarEntry('proj/deploy/', { type: '5' }), tarEntry('proj/deploy/id_ed25519', { data: key }), tarEnd()]);
  const { id } = await craftUpload(t, { manifest, tarBuf });
  const r = await t.host.pollOnce();
  assert.strictEqual(r.uploads[0].status, 'rejected'); assert.strictEqual(r.uploads[0].code, 'secret_found');
  const body = await receiptOf(t, id);
  assert.strictEqual(body.status, 'rejected'); assert.strictEqual(body.code, 'secret_found');
  assert.strictEqual((await t.store.listRecords('alpha')).length, 0);
  assert.deepStrictEqual(await t.objects.list('inbox/'), []);
  assert.deepStrictEqual(fs.readdirSync(path.join(t.root, '.remote', 'tmp', 'alpha')), [], 'temp extract removed');
});

test('host re-scan: a private key under node_modules/ or .cache/ is still rejected', { skip }, async () => {
  const PK = ['OPENSSH', 'PRIVATE', 'KEY'].join(' ');
  const key = Buffer.from(`-----BEGIN ${PK}-----\n${'A'.repeat(70)}\n-----END ${PK}-----\n`);
  const ok = Buffer.from('fine\n');
  for (const hidden of ['node_modules/pkg/id_ed25519', '.cache/tmp/id_ed25519']) {
    const t = setup();
    const dirs = [];
    const parts = hidden.split('/');
    for (let i = 0; i < parts.length - 1; i++) dirs.push(parts.slice(0, i + 1).join('/'));
    const files = [fileEntry('notes.txt', ok), fileEntry(hidden, key), ...dirs.map(d => ({ path: d, type: 'dir', size: 0, mode: 493, mtime: '2026-12-06T00:00:00.000Z' }))];
    const manifest = baseManifest(files);
    const mBuf = Buffer.from(JSON.stringify(manifest));
    const tarBuf = Buffer.concat([
      tarEntry('manifest.json', { data: mBuf }),
      tarEntry('proj/', { type: '5' }),
      tarEntry('proj/notes.txt', { data: ok }),
      ...dirs.map(d => tarEntry('proj/' + d + '/', { type: '5' })),
      tarEntry('proj/' + hidden, { data: key }),
      tarEnd(),
    ]);
    const { id } = await craftUpload(t, { manifest, tarBuf });
    const r = await t.host.pollOnce();
    assert.strictEqual(r.uploads[0].status, 'rejected', hidden);
    assert.strictEqual(r.uploads[0].code, 'secret_found', hidden);
    assert.strictEqual((await receiptOf(t, id)).code, 'secret_found');
    assert.strictEqual((await t.store.listRecords('alpha')).length, 0, hidden);
  }
});

test('push --delete-local refuses when a default-excluded directory is present unless --delete-excluded is passed', { skip }, async () => {
  const t = setup();
  const { dir } = makeFolder({ 'a.txt': 'keep\n', 'node_modules/pkg/index.js': 'module.exports = 1;\n' });
  const res = await R.pushRemote({ folder: dir, cfg: t.clientCfg, objects: t.pilot, opts: opts({ deleteLocal: true }), sleep: t.tick });
  assert.strictEqual(res.status, 'committed');
  assert.strictEqual(res.deleted, false);
  assert.strictEqual(res.deleteRefused, 'excluded-paths-present');
  assert.ok(res.excludedPaths.includes('node_modules'));
  assert.ok(fs.existsSync(path.join(dir, 'a.txt')));
  assert.ok(fs.existsSync(path.join(dir, 'node_modules/pkg/index.js')));
  const rec = await t.store.getRecord('alpha', res.id);
  const man = JSON.parse(fs.readFileSync(path.join(t.root, 'alpha', rec.id + '.manifest.json'), 'utf8'));
  assert.ok(!man.files.some(f => String(f.path).includes('node_modules')));
  assert.ok(man.excludes && man.excludes.patterns.includes('node_modules'));

  const { dir: dir2 } = makeFolder({ 'a.txt': 'keep\n', 'node_modules/pkg/index.js': 'module.exports = 1;\n' });
  const res2 = await R.pushRemote({ folder: dir2, cfg: t.clientCfg, objects: t.pilot, opts: opts({ deleteLocal: true, deleteExcluded: true }), sleep: t.tick });
  assert.strictEqual(res2.status, 'committed');
  assert.strictEqual(res2.deleted, true);
  assert.ok(!fs.existsSync(dir2));
});

function pilotWithTwistedReceipt(t, twist) {
  return new Proxy(t.pilot, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver);
      if (prop !== 'getBuffer' || typeof v !== 'function') return typeof v === 'function' ? v.bind(target) : v;
      return async (key, opts) => {
        const got = await target.getBuffer(key, opts);
        if (!String(key).startsWith('receipts/')) return got;
        const doc = JSON.parse(got.body.toString());
        if (!doc.body || doc.body.status !== 'committed') return got;
        const signed = R.signDoc(twist(doc.body), t.privateKey);
        return { ...got, body: Buffer.from(JSON.stringify(signed)) };
      };
    },
  });
}

test('client rejects a host-signed receipt whose objectKey does not match the uploaded inbox object', { skip }, async () => {
  const t = setup();
  const { dir } = makeFolder({ 'a.txt': 'hello\n' });
  const objects = pilotWithTwistedReceipt(t, (body) => ({ ...body, objectKey: R.P.receipt(body.agent, body.uploadId) }));
  await assert.rejects(
    R.pushRemote({ folder: dir, cfg: t.clientCfg, objects, opts: opts(), sleep: t.tick }),
    /does not match what this push uploaded/,
  );
  assert.ok(fs.existsSync(path.join(dir, 'a.txt')), 'folder kept on objectKey mismatch');
  const recs = await t.store.listRecords('alpha');
  assert.strictEqual(recs.length, 1, 'host already committed; only the local folder is kept');
});

test('client rejects a host-signed receipt whose manifestSha256 does not match what was uploaded', { skip }, async () => {
  const t = setup();
  const { dir } = makeFolder({ 'a.txt': 'hello\n' });
  const objects = pilotWithTwistedReceipt(t, (body) => ({ ...body, manifestSha256: 'ab'.repeat(32) }));
  await assert.rejects(
    R.pushRemote({ folder: dir, cfg: t.clientCfg, objects, opts: opts(), sleep: t.tick }),
    /does not match what this push uploaded/,
  );
  assert.ok(fs.existsSync(path.join(dir, 'a.txt')), 'folder kept on manifestSha256 mismatch');
});

test('host re-scan fails closed when gitleaks is required but unavailable', { skip }, async () => {
  const t = setup({ requireGitleaks: true, inventory: async () => ({ entries: [], findings: [], tool: 'builtin' }) });
  const { dir } = makeFolder({ 'a.txt': 'x\n' });
  const res = await R.pushRemote({ folder: dir, cfg: t.clientCfg, objects: t.pilot, opts: opts(), sleep: t.tick });
  assert.strictEqual(res.status, 'rejected'); assert.strictEqual(res.code, 'scan_unavailable');
});

test('oversize: envelope over maxArchiveBytes or quota is rejected before any download', { skip }, async () => {
  const t = setup({ quota: 50000 });
  let gets = 0; t.objects.hooks.beforeGet = async (k) => { if (/chunk-/.test(k)) gets++; };
  const data = Buffer.from('x');
  const manifest = baseManifest([fileEntry('a', data)]);
  const tarBuf = Buffer.concat([tarEntry('manifest.json', { data: Buffer.from(JSON.stringify(manifest)) }), tarEntry('proj/', { type: '5' }), tarEntry('proj/a', { data }), tarEnd()]);
  const big = await craftUpload(t, { manifest, tarBuf, envelope: { innerSize: 300 * 1024 ** 3 } });
  const r = await t.host.pollOnce();
  const got = Object.fromEntries(r.uploads.map(u => [u.uploadId, u.code]));
  assert.ok(['too_large', 'size_mismatch'].includes(got[big.id]));
  const q = await craftUpload(t, { manifest, tarBuf, envelope: {} });
  // fill the quota first
  t.store.cfg.agents.alpha.quotaBytes = 10;
  const r2 = await t.host.pollOnce();
  assert.strictEqual(r2.uploads.find(u => u.uploadId === q.id).code, 'quota_exceeded');
  assert.strictEqual(gets, 0, 'no chunk downloaded');
});

test('zstd bomb: decode above the manifest-derived cap is rejected and nothing is kept', { skip }, async () => {
  const t = setup();
  const small = Buffer.from('tiny\n');
  const manifest = baseManifest([fileEntry('big.bin', small)]);
  const mBuf = Buffer.from(JSON.stringify(manifest));
  const bomb = Buffer.alloc(40 * 1024 * 1024); // compresses to a few KB
  const tarBuf = Buffer.concat([tarEntry('manifest.json', { data: mBuf }), tarEntry('proj/', { type: '5' }), tarEntry('proj/big.bin', { data: bomb }), tarEnd()]);
  const { id } = await craftUpload(t, { manifest, tarBuf });
  const r = await t.host.pollOnce();
  assert.strictEqual(r.uploads[0].code, 'zstd_cap');
  assert.strictEqual((await receiptOf(t, id)).code, 'zstd_cap');
  assert.deepStrictEqual(fs.readdirSync(path.join(t.root, '.remote', 'tmp', 'alpha')), []);
});

test('unsafe tar paths are refused before extraction', { skip }, async () => {
  for (const evil of ['proj/../../escape.txt', '/etc/escape.txt']) {
    const t = setup();
    const data = Buffer.from('x\n');
    const manifest = baseManifest([fileEntry('a.txt', data)]);
    const mBuf = Buffer.from(JSON.stringify(manifest));
    const tarBuf = Buffer.concat([tarEntry('manifest.json', { data: mBuf }), tarEntry('proj/', { type: '5' }), tarEntry('proj/a.txt', { data }), tarEntry(evil, { data }), tarEnd()]);
    const { id } = await craftUpload(t, { manifest, tarBuf });
    const r = await t.host.pollOnce();
    assert.strictEqual(r.uploads[0].code, 'unsafe_path', evil);
    assert.strictEqual((await receiptOf(t, id)).status, 'rejected');
    assert.ok(!fs.existsSync(path.join(t.root, '.remote', 'escape.txt')));
  }
  // and a manifest that names an unsafe path is refused as bad_manifest
  const t = setup();
  const data = Buffer.from('x\n');
  const manifest = baseManifest([{ ...fileEntry('a.txt', data), path: '../a.txt' }]);
  await craftUpload(t, { manifest, tarBuf: Buffer.concat([tarEntry('manifest.json', { data: Buffer.from(JSON.stringify(manifest)) }), tarEnd()]) });
  assert.strictEqual((await t.host.pollOnce()).uploads[0].code, 'bad_manifest');
});

test('forged agent in the envelope and generation change mid-pull are rejected', { skip }, async () => {
  const t = setup();
  const data = Buffer.from('x\n');
  const manifest = baseManifest([fileEntry('a.txt', data)]);
  const tarBuf = Buffer.concat([tarEntry('manifest.json', { data: Buffer.from(JSON.stringify(manifest)) }), tarEntry('proj/', { type: '5' }), tarEntry('proj/a.txt', { data }), tarEnd()]);
  await craftUpload(t, { manifest, tarBuf, envelope: { agent: 'beta' } });
  assert.strictEqual((await t.host.pollOnce()).uploads[0].code, 'agent_mismatch');

  const { id } = await craftUpload(t, { manifest, tarBuf });
  let swapped = false;
  t.objects.hooks.beforeGet = async (k, store) => {
    if (!swapped && k === R.P.chunk('alpha', id, 0)) { swapped = true; const o = store.objects.get(k); await store.delete(k); await store.put(k, o.body); }
  };
  const r = await t.host.pollOnce();
  assert.strictEqual(r.uploads[0].code, 'generation_changed');
  assert.strictEqual((await t.store.listRecords('alpha')).length, 0);
});

test('idempotency: a replayed upload or a lost receipt object never commits twice', { skip }, async () => {
  const t = setup();
  const { dir } = makeFolder({ 'a.txt': 'once\n' });
  // capture the inbox objects before the host deletes them
  const saved = [];
  const res = await R.pushRemote({
    folder: dir, cfg: t.clientCfg, objects: t.pilot, opts: opts(),
    sleep: async () => { if (!saved.length) for (const o of await t.objects.list('inbox/')) saved.push([o.key, t.objects.objects.get(o.key).body]); await t.host.pollOnce(); },
  });
  assert.strictEqual(res.status, 'committed');
  const first = await receiptOf(t, res.uploadId);
  // replay the same objects
  for (const [k, b] of saved) await t.objects.put(k, b);
  assert.strictEqual((await t.host.pollOnce()).uploads[0].status, 'already');
  // lose the receipt object too: the host re-publishes from its local record
  await t.objects.delete(R.P.receipt('alpha', res.uploadId));
  for (const [k, b] of saved) await t.objects.put(k, b).catch(() => {});
  assert.strictEqual((await t.host.pollOnce()).uploads[0].status, 'already');
  assert.strictEqual((await receiptOf(t, res.uploadId)).archiveId, first.archiveId);
  assert.strictEqual((await t.store.listRecords('alpha')).length, 1);
  assert.deepStrictEqual(await t.objects.list('inbox/'), []);
});

test('crash after commit but before the receipt: next poll signs a receipt instead of committing again', { skip }, async () => {
  const t = setup();
  const { dir } = makeFolder({ 'a.txt': 'crash\n' });
  const orig = t.host.finishCommitted.bind(t.host);
  let crashed = false;
  t.host.finishCommitted = async (...a) => { if (!crashed) { crashed = true; throw new Error('simulated crash'); } return orig(...a); };
  const res = await R.pushRemote({ folder: dir, cfg: t.clientCfg, objects: t.pilot, opts: opts(), sleep: t.tick });
  assert.strictEqual(res.status, 'committed');
  assert.ok(crashed);
  assert.strictEqual((await t.store.listRecords('alpha')).length, 1);
});

test('remote config: off by default, pilot must be configured', () => {
  assert.strictEqual(H.parseRemoteConfig({}), null);
  assert.strictEqual(H.parseRemoteConfig({ remote: { enabled: false, bucket: 'b' } }), null);
  assert.throws(() => H.parseRemoteConfig({ remote: { enabled: true, bucket: 'b', ageKeyFile: 'a', receiptKeyFile: 'r', credentialFile: 'c' } }), /pilotAgent/);
  const { store } = makeStore();
  const cfg = H.parseRemoteConfig({ remote: { enabled: true, bucket: 'b', ageKeyFile: 'a', receiptKeyFile: 'r', credentialFile: 'c', pilotAgent: 'nobody' } });
  assert.throws(() => new H.RemoteIngest({ store, objects: new MemoryObjectStore(), cfg, ageIdentity: age.generateIdentity().identity, signKey: crypto.generateKeyPairSync('ed25519').privateKey, logger: quiet }), /quota/);
  assert.strictEqual(H.startFromConfig({ store, file: '/nonexistent/archive.json' }), null);
  assert.throws(() => new GcsObjectStore({ bucket: 'b-1', anonymous: true }), /emulator/);
});

test('keygen writes 0600 key files and returns only public halves', async () => {
  const d = path.join(mkTmp('oc-keygen-'), 'keys');
  const k = await R.keygen(d);
  assert.strictEqual(fs.statSync(k.ageKeyFile).mode & 0o777, 0o600);
  assert.strictEqual(fs.statSync(k.receiptKeyFile).mode & 0o777, 0o600);
  assert.strictEqual(age.recipientOf(fs.readFileSync(k.ageKeyFile, 'utf8')), k.hostAgeRecipient);
  const pub = crypto.createPublicKey(crypto.createPrivateKey(fs.readFileSync(k.receiptKeyFile, 'utf8')));
  assert.strictEqual(R.rawEdPublic(pub), k.receiptPublicKey);
  assert.ok(!JSON.stringify(k).includes('AGE-SECRET-KEY') && !JSON.stringify(k).includes('PRIVATE'));
  await assert.rejects(R.keygen(d), /already exists/);
});

// ── GCS JSON API adapter against a local fake ────────────────────────────

function fakeGcs() {
  const objs = new Map(); let gen = 5000;
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const send = (code, body, headers = {}) => { res.writeHead(code, { 'Content-Type': 'application/json', ...headers }); res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body)); };
    const meta = (name, o) => ({ name, generation: o.generation, size: String(o.body.length), updated: o.updated });
    let m;
    if (req.method === 'POST' && (m = /^\/upload\/storage\/v1\/b\/([^/]+)\/o$/.exec(u.pathname))) {
      const parts = []; for await (const c of req) parts.push(c);
      const name = u.searchParams.get('name'); const cur = objs.get(name); const igm = u.searchParams.get('ifGenerationMatch');
      if (igm != null && (igm === '0' ? cur : (!cur || cur.generation !== igm))) return send(412, { error: 'precondition' });
      const o = { body: Buffer.concat(parts), generation: String(++gen), updated: new Date().toISOString() };
      objs.set(name, o); return send(200, meta(name, o));
    }
    if (req.method === 'GET' && (m = /^\/storage\/v1\/b\/([^/]+)\/o$/.exec(u.pathname))) {
      const prefix = u.searchParams.get('prefix') || '';
      return send(200, { items: [...objs].filter(([k]) => k.startsWith(prefix)).map(([k, o]) => meta(k, o)) });
    }
    if ((m = /^\/storage\/v1\/b\/([^/]+)\/o\/(.+)$/.exec(u.pathname))) {
      const name = decodeURIComponent(m[2]); const o = objs.get(name);
      if (req.method === 'DELETE') { if (!o) return send(404, {}); const igm = u.searchParams.get('ifGenerationMatch'); if (igm && igm !== o.generation) return send(412, {}); objs.delete(name); return send(204, ''); }
      if (!o) return send(404, {});
      const g = u.searchParams.get('generation'); if (g && g !== o.generation) return send(404, {});
      if (u.searchParams.get('alt') === 'media') return send(200, o.body, { 'Content-Type': 'application/octet-stream', 'x-goog-generation': o.generation, 'Content-Length': String(o.body.length) });
      return send(200, meta(name, o));
    }
    send(400, { error: 'unhandled' });
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({ server, objs, url: `http://127.0.0.1:${server.address().port}` })));
}

test('GCS adapter: full push, receipt and restore through the JSON API (fake server)', { skip }, async () => {
  const f = await fakeGcs();
  try {
    const t = setup();
    const gcs = new GcsObjectStore({ bucket: 'overclaw-archive-test', endpoint: f.url, anonymous: true });
    t.host.objects = gcs;
    const { dir } = makeFolder({ 'a.txt': 'via gcs\n', 'b.txt': 'more plain text\n'.repeat(7000) });
    const res = await R.pushRemote({ folder: dir, cfg: t.clientCfg, objects: pilotScope(gcs), opts: opts({ cipherChunkSize: 65536 }), sleep: t.tick });
    assert.strictEqual(res.status, 'committed');
    assert.ok([...f.objs.keys()].includes(R.P.receipt('alpha', res.uploadId)));
    assert.ok(![...f.objs.keys()].some(k => k.startsWith('inbox/')));
    const dest = mkTmp('oc-remote-gcs-dest-');
    await R.restoreRemote({ cfg: t.clientCfg, objects: pilotScope(gcs), id: res.id, dest, sleep: t.tick, opts: { receiptTimeoutSeconds: 5, pollSeconds: 1 } });
    assert.strictEqual(fs.readFileSync(path.join(dest, 'proj', 'a.txt'), 'utf8'), 'via gcs\n');
    await assert.rejects(gcs.getBuffer(R.P.receipt('alpha', res.uploadId), { generation: '1' }), e => e.code === 'generation_mismatch');
  } finally { f.server.close(); }
});
