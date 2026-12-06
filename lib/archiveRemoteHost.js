'use strict';
/**
 * Brain Archive remote ingest, Phase 1: the host poller.
 *
 * Runs inside the OverClaw service only when config/archive.json has
 * `remote.enabled: true` (default OFF). Outbound only: it lists and reads
 * the object store, never opens a port, and never uses the Brain token.
 *
 * Per upload (inbox/<pilot>/uploads/<id>/ with complete.json present):
 *   1. receipt or local idempotency record already there -> finish and clean up
 *   2. envelope checks: agent from the PATH, sizes vs maxArchiveBytes, quota, disk
 *   3. download every object once at its listed generation (TOCTOU pin) into a
 *      0700 mkdtemp under the archive root; a generation change rejects
 *   4. cipherSha256, age decrypt (capped at the claimed size), innerSha256
 *   5. decrypt + validate the manifest; capped zstd decode + tar listing vs manifest
 *   6. capped extract (--no-same-owner --no-same-permissions, unsafe paths refused
 *      by the listing check first) and an isolated gitleaks re-scan, fail-closed
 *   7. commit through the existing ArchiveStore (quota, disk floor, index note)
 *   8. signed receipt (create-only, idempotent), then delete the inbox objects
 * Rejections get a signed `rejected` receipt. Transient problems (low disk,
 * storage errors) leave the upload for the next poll.
 *
 * Restore: outbox/<pilot>/requests/<rid>.json -> the host encrypts the stored
 * archive to the request's one-time age recipient, stages it under
 * outbox/<pilot>/objects/, and writes a signed ticket that expires in hours.
 */
const crypto = require('crypto');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { spawn } = require('child_process');
const { Transform, Writable } = require('stream');
const { pipeline } = require('stream/promises');
const age = require('./archiveAge');
const scan = require('./archiveScan');
const C = require('./archiveClient');
const A = require('./archive');
const R = require('./archiveRemote');
const { TarReader, compareToManifest } = require('./archiveTar');
const { createObjectStore } = require('./archiveObjectStore');

const MB = 1024 * 1024;
const GB = 1024 * MB;
const P = R.P;

class Reject extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

// ── config ───────────────────────────────────────────────────────────────

/**
 * Parse the optional `remote` block of config/archive.json. Returns null when
 * it is absent or not enabled (the default), so nothing starts.
 */
function parseRemoteConfig(raw) {
  const c = raw && typeof raw === 'object' && raw.remote && typeof raw.remote === 'object' ? raw.remote : null;
  if (!c || c.enabled !== true) return null;
  const pilotAgent = String(c.pilotAgent || '');
  if (!A.AGENT_RE.test(pilotAgent)) throw new Error('archive remote: pilotAgent must be a configured agent name');
  for (const k of ['bucket', 'ageKeyFile', 'receiptKeyFile']) if (!c[k]) throw new Error(`archive remote: ${k} is required`);
  if (c.emulatorNoAuth !== true && !c.credentialFile) throw new Error('archive remote: credentialFile is required');
  const num = (v, d) => (Number.isSafeInteger(Number(v)) && Number(v) > 0 ? Number(v) : d);
  return {
    provider: String(c.provider || 'gcs'), bucket: String(c.bucket), endpoint: c.endpoint ? String(c.endpoint) : undefined,
    credentialFile: c.credentialFile ? String(c.credentialFile) : undefined, emulatorNoAuth: c.emulatorNoAuth === true,
    ageKeyFile: String(c.ageKeyFile), receiptKeyFile: String(c.receiptKeyFile), pilotAgent,
    pollSeconds: num(c.pollSeconds, 60),
    ticketTtlMinutes: Math.min(24 * 60, num(c.ticketTtlMinutes, 120)),
    maxUncompressedBytes: num(c.maxUncompressedBytes, 500 * GB),
    requireGitleaks: c.requireGitleaks !== false,
    staleHours: num(c.staleHours, 24),
  };
}

function readSecretFile(file, what) {
  const st = fs.statSync(file);
  if ((st.mode & 0o077) !== 0) throw new Error(`archive remote: ${what} must not be readable by group or others (chmod 600)`);
  return fs.readFileSync(file, 'utf8');
}

// ── capped zstd helpers ──────────────────────────────────────────────────

function capTransform(cap, onOver) {
  let n = 0;
  return new Transform({ transform(c, e, cb) { n += c.length; if (n > cap) { onOver(); return cb(new Reject('zstd_cap', 'decompressed size is over the cap')); } cb(null, c); } });
}

/** zstd -dc <file> | cap | sink-process-or-stream. Resolves with the decoded byte count. */
function zstdDecodeCapped(file, cap, makeSink) {
  return new Promise((resolve, reject) => {
    const z = spawn('zstd', ['-q', '-dc', file], { stdio: ['ignore', 'pipe', 'pipe'] });
    let zerr = ''; z.stderr.on('data', d => { if (zerr.length < 2000) zerr += d; });
    let over = false; let dead = false; let decoded = 0;
    const sink = makeSink();
    const fail = (e) => { if (dead) return; dead = true; try { z.kill('SIGKILL'); } catch {} try { sink.abort && sink.abort(); } catch {} reject(e); };
    const counter = new Transform({ transform(c, e, cb) { decoded += c.length; if (decoded > cap) { over = true; return cb(new Reject('zstd_cap', 'decompressed size is over the cap')); } cb(null, c); } });
    z.on('error', fail);
    const zDone = new Promise(r => z.on('close', r));
    pipeline(z.stdout, counter, sink.stream).then(async () => {
      const code = await zDone;
      if (code !== 0) return fail(new Reject('zstd_failed', 'zstd decode failed: ' + zerr.trim().slice(0, 120)));
      try { await (sink.done ? sink.done() : null); } catch (e) { return fail(e); }
      if (!dead) { dead = true; resolve(decoded); }
    }, (e) => fail(over ? new Reject('zstd_cap', 'decompressed size is over the cap') : (e instanceof Reject ? e : new Reject('zstd_failed', String(e.message).slice(0, 120)))));
  });
}

function tarExtractSink(dest) {
  const tool = C.resolveTar();
  const flags = C.tarFlagArgs(tool.bin, tool.flavor);
  const t = spawn(tool.bin, ['-xf', '-', '--no-same-owner', '--no-same-permissions', ...flags, '-C', dest], { stdio: ['pipe', 'ignore', 'pipe'] });
  let err = ''; t.stderr.on('data', d => { if (err.length < 2000) err += d; });
  t.stdin.on('error', () => {});
  const tDone = new Promise(r => { t.on('close', r); t.on('error', () => r(-1)); });
  // GNU tar may exit right after the end-of-archive blocks, before the record
  // padding is written. Bytes after that point are ignored instead of failing
  // the pipeline with EPIPE; tar's exit code still decides success.
  let closed = false; let pending = null;
  const release = () => { if (pending) { const p = pending; pending = null; p(); } };
  t.on('close', () => { closed = true; release(); });
  const stream = new Writable({
    write(c, e, cb) {
      if (closed) return cb();
      if (t.stdin.write(c)) return cb();
      pending = cb; t.stdin.once('drain', release);
    },
    final(cb) { if (!closed) t.stdin.end(); cb(); },
  });
  return {
    stream,
    abort: () => t.kill('SIGKILL'),
    done: async () => { const c = await tDone; if (c !== 0) throw new Reject('extract_failed', 'tar extract failed: ' + err.trim().slice(0, 120)); },
  };
}

/** rm -rf that survives hostile modes (a dir extracted as 0644 cannot be emptied until chmod). */
async function forceRm(target) {
  try { await fsp.rm(target, { recursive: true, force: true }); return; } catch {}
  const fix = async (p) => {
    let st; try { st = await fsp.lstat(p); } catch { return; }
    if (!st.isDirectory()) return;
    try { await fsp.chmod(p, 0o700); } catch {}
    for (const n of await fsp.readdir(p).catch(() => [])) await fix(path.join(p, n));
  };
  await fix(target);
  await fsp.rm(target, { recursive: true, force: true });
}

// ── the poller ───────────────────────────────────────────────────────────

class RemoteIngest {
  /**
   * @param {object} o
   * @param {A.ArchiveStore} o.store   the existing archive store
   * @param {object} o.objects          object store backend (archiveObjectStore)
   * @param {object} o.cfg              parseRemoteConfig() output
   * @param {string} o.ageIdentity      host age identity text (never logged)
   * @param {crypto.KeyObject} o.signKey Ed25519 private key for receipts and tickets
   */
  constructor({ store, objects, cfg, ageIdentity, signKey, logger = console, now = () => new Date(), inventory = scan.inventory }) {
    this.store = store; this.objects = objects; this.cfg = cfg; this.logger = logger; this.now = now; this.inventory = inventory;
    Object.defineProperty(this, 'ageIdentity', { value: age.parseIdentity(ageIdentity), enumerable: false });
    Object.defineProperty(this, 'signKey', { value: signKey, enumerable: false });
    if (signKey.asymmetricKeyType !== 'ed25519') throw new Error('archive remote: receipt key must be Ed25519');
    store.agentConfig(cfg.pilotAgent); // throws if the pilot has no quota configured
    this.base = path.join(store.cfg.root, '.remote');
    for (const d of ['tmp', 'done', 'pending']) fs.mkdirSync(path.join(this.base, d, cfg.pilotAgent), { recursive: true, mode: 0o700 });
    this.timer = null; this.running = false;
  }

  start() {
    if (this.timer) return;
    const tick = async () => {
      try { await this.pollOnce(); } catch (e) { this.logger.warn('archive remote: poll failed: ' + String(e.message).slice(0, 200)); }
      if (this.timer !== null) this.timer = setTimeout(tick, this.cfg.pollSeconds * 1000);
    };
    this.timer = setTimeout(tick, 1000);
    if (this.timer.unref) this.timer.unref();
  }
  stop() { if (this.timer) clearTimeout(this.timer); this.timer = null; }

  async pollOnce() {
    if (this.running) return { skipped: true };
    this.running = true;
    try {
      const agent = this.cfg.pilotAgent;
      const results = [];
      for (const [uploadId, objs] of await this.listUploads(agent)) {
        if (!objs.complete) {
          continue; // partial upload: lifecycle removes it
        }
        results.push({ uploadId, ...(await this.processUpload(agent, uploadId, objs)) });
      }
      const restores = await this.processRestores(agent);
      await this.expireOutbox(agent);
      await this.cleanTmp(agent);
      return { uploads: results, restores };
    } finally { this.running = false; }
  }

  async listUploads(agent) {
    const prefix = `inbox/${agent}/uploads/`;
    const groups = new Map();
    const re = /^([a-f0-9]{32})\/(manifest\.json\.age|complete\.json|chunk-([0-9]{6}))$/;
    for (const o of await this.objects.list(prefix)) {
      const rest = o.key.slice(prefix.length);
      const m = re.exec(rest);
      if (!m || o.key.includes('//') || o.key.includes('..')) { this.logger.warn(`archive remote: skipping unexpected object key under ${prefix}`); continue; }
      const g = groups.get(m[1]) || { chunks: new Map(), all: [] };
      g.all.push(o);
      if (m[2] === 'complete.json') g.complete = o;
      else if (m[2] === 'manifest.json.age') g.manifest = o;
      else g.chunks.set(Number(m[3]), o);
      groups.set(m[1], g);
    }
    return groups;
  }

  doneFile(agent, id) { return path.join(this.base, 'done', agent, `${id}.json`); }
  pendingFile(agent, id) { return path.join(this.base, 'pending', agent, `${id}.json`); }

  async deleteInbox(objs) {
    for (const o of objs.all) {
      try { await this.objects.delete(o.key, { ifGenerationMatch: o.generation }); }
      catch (e) { this.logger.warn(`archive remote: inbox delete failed (${e.code || 'error'}); lifecycle will remove it`); }
    }
  }

  /** Publish a signed receipt (create-only) and remember it locally. Idempotent. */
  async publishReceipt(agent, id, signed) {
    const buf = Buffer.from(JSON.stringify(signed));
    await fsp.writeFile(this.doneFile(agent, id), buf, { mode: 0o600 });
    try { await this.objects.put(P.receipt(agent, id), buf, { ifGenerationMatch: 0 }); }
    catch (e) { if (e.code !== 'precondition_failed') throw e; } // already published
  }

  sign(body) { return R.signDoc({ ...body, issuedAt: this.now().toISOString() }, this.signKey); }

  async reject(agent, id, objs, env, err) {
    const body = {
      type: 'receipt', status: 'rejected', agent, uploadId: id, code: err.code || 'rejected', message: String(err.message || '').slice(0, 200),
      cipherSha256: env && R.SHA_RE.test(String(env.cipherSha256)) ? env.cipherSha256 : null,
      innerSha256: env && R.SHA_RE.test(String(env.innerSha256)) ? env.innerSha256 : null,
      size: env && Number.isSafeInteger(env.innerSize) ? env.innerSize : null,
    };
    this.logger.warn(`archive remote: rejected ${agent}/${id}: ${body.code}`);
    await this.publishReceipt(agent, id, this.sign(body));
    await fsp.rm(this.pendingFile(agent, id), { force: true });
    await this.deleteInbox(objs);
    return { status: 'rejected', code: body.code };
  }

  async processUpload(agent, id, objs) {
    // 1. Already handled? Receipts are kept; the local record covers a lost receipt object.
    const done = await fsp.readFile(this.doneFile(agent, id)).catch(() => null);
    if (done) {
      await this.publishReceipt(agent, id, JSON.parse(done.toString('utf8')));
      await this.deleteInbox(objs);
      return { status: 'already' };
    }
    if (await this.objects.head(P.receipt(agent, id))) { await this.deleteInbox(objs); return { status: 'already' }; }

    let env = null;
    let tmp = null;
    try {
      // 2. Envelope.
      let raw;
      try { raw = (await this.objects.getBuffer(objs.complete.key, { generation: objs.complete.generation, maxBytes: R.MAX_ENVELOPE })).body; }
      catch (e) { if (e.code === 'too_large') throw new Reject('bad_envelope', 'complete.json is too large'); if (e.code === 'generation_mismatch') throw new Reject('generation_changed', 'complete.json changed during the pull'); throw e; }
      try { env = JSON.parse(raw.toString('utf8')); } catch { throw new Reject('bad_envelope', 'complete.json is not JSON'); }
      if (!env || typeof env !== 'object') throw new Reject('bad_envelope', 'complete.json is malformed');
      if (env.agent !== agent) throw new Reject('agent_mismatch', 'envelope agent does not match the object path');
      if (env.uploadId !== id) throw new Reject('bad_envelope', 'envelope upload id does not match the object path');
      for (const k of ['cipherSha256', 'innerSha256', 'manifestSha256']) if (!R.SHA_RE.test(String(env[k]))) throw new Reject('bad_envelope', `envelope ${k} is missing`);
      for (const k of ['cipherSize', 'innerSize', 'totalChunks']) if (!Number.isSafeInteger(env[k]) || env[k] <= 0) throw new Reject('bad_envelope', `envelope ${k} is missing`);
      if (!objs.manifest) throw new Reject('incomplete', 'manifest object is missing');
      if (objs.chunks.size !== env.totalChunks) throw new Reject('incomplete', 'chunk count does not match the envelope');
      let listed = 0;
      for (let i = 0; i < env.totalChunks; i++) { const o = objs.chunks.get(i); if (!o) throw new Reject('incomplete', `chunk ${i} is missing`); listed += o.size; }
      if (listed !== env.cipherSize) throw new Reject('size_mismatch', 'listed ciphertext size does not match the envelope');

      const sc = this.store.cfg;
      const ageOverhead = 1024 + 16 * Math.ceil(env.innerSize / (64 * 1024) + 1);
      if (env.innerSize > sc.maxArchiveBytes || env.cipherSize > sc.maxArchiveBytes + ageOverhead) throw new Reject('too_large', 'archive is larger than maxArchiveBytes');
      if (env.cipherSize > env.innerSize + ageOverhead) throw new Reject('size_mismatch', 'ciphertext is larger than the claimed archive allows');
      if (objs.manifest.size > R.MAX_MANIFEST + MB) throw new Reject('manifest_too_large', 'manifest is too large');
      const a = this.store.agentConfig(agent);
      const usage = await this.store.usage(agent);
      if (usage.usedBytes + usage.pendingBytes + env.innerSize > a.quotaBytes) throw new Reject('quota_exceeded', 'this upload would exceed the agent archive quota');
      if (sc.globalQuotaBytes) {
        const g = await this.store.globalUsage();
        if (g.usedBytes + g.pendingBytes + env.innerSize > sc.globalQuotaBytes) throw new Reject('global_quota_exceeded', 'this upload would exceed the global archive cap');
      }
      // Ciphertext + inner + the store copy must fit above the floor before any download.
      this.store.assertDisk(env.cipherSize + 2 * env.innerSize);

      // Crash safety: a pending marker lets the next poll find a commit that landed before its receipt.
      const pend = await fsp.readFile(this.pendingFile(agent, id), 'utf8').catch(() => null);
      if (pend) {
        const p = JSON.parse(pend);
        const rec = (await this.store.listRecords(agent)).find(r => r.sha256 === p.innerSha256 && r.size === p.innerSize && r.remoteUploadId === id)
          || (await this.store.listRecords(agent)).find(r => r.sha256 === p.innerSha256 && r.size === p.innerSize && Date.parse(r.createdAt) >= Date.parse(p.startedAt) - 1000);
        if (rec) return this.finishCommitted(agent, id, objs, env, rec, p.scan || null);
      }

      // 3. Pinned download.
      tmp = await fsp.mkdtemp(path.join(this.base, 'tmp', agent, `${id}-`));
      await fsp.chmod(tmp, 0o700);
      const cipherFile = path.join(tmp, 'archive.tar.zst.age');
      const ch = crypto.createHash('sha256'); let got = 0;
      const out = fs.createWriteStream(cipherFile, { mode: 0o600 });
      try {
        for (let i = 0; i < env.totalChunks; i++) {
          const o = objs.chunks.get(i);
          let r;
          try { r = await this.objects.getStream(o.key, { generation: o.generation }); }
          catch (e) { if (e.code === 'generation_mismatch' || e.code === 'not_found') throw new Reject('generation_changed', `chunk ${i} changed or vanished during the pull`); throw e; }
          let n = 0;
          await pipeline(r.stream, new Transform({ transform(c, e, cb) { n += c.length; got += c.length; if (n > o.size || got > env.cipherSize) return cb(new Reject('size_mismatch', 'object is larger than listed')); ch.update(c); cb(null, c); } }), out, { end: false });
          if (n !== o.size) throw new Reject('size_mismatch', `chunk ${i} size does not match the listing`);
        }
      } finally { await new Promise(r => out.end(r)); }
      // Re-check every generation: a swap during the pull rejects.
      for (const o of [objs.complete, objs.manifest, ...objs.chunks.values()]) {
        const h = await this.objects.head(o.key);
        if (!h || h.generation !== o.generation) throw new Reject('generation_changed', 'an inbox object changed during the pull');
      }
      if (ch.digest('hex') !== env.cipherSha256 || got !== env.cipherSize) throw new Reject('cipher_sha_mismatch', 'ciphertext sha256 does not match the envelope');

      // 4. Decrypt, capped at the claimed inner size.
      const innerFile = path.join(tmp, 'archive.tar.zst');
      let h;
      try { h = await R.decryptStreamTo(fs.createReadStream(cipherFile), this.ageIdentity, fs.createWriteStream(innerFile, { mode: 0o600 }), { maxOutputBytes: env.innerSize }); }
      catch (e) { throw new Reject(e.code === 'too_large' ? 'too_large' : 'decrypt_failed', e.code === 'too_large' ? 'decrypted archive is larger than claimed' : 'age decrypt failed'); }
      await fsp.rm(cipherFile, { force: true });
      if (h.innerSha256 !== env.innerSha256 || h.innerSize !== env.innerSize) throw new Reject('inner_sha_mismatch', 'decrypted archive sha256 does not match the envelope');

      // 5. Manifest (pinned) and a capped decode + listing.
      let mBuf;
      try {
        const mObj = await this.objects.getBuffer(objs.manifest.key, { generation: objs.manifest.generation, maxBytes: R.MAX_MANIFEST + MB });
        mBuf = await age.decryptBuffer(mObj.body, this.ageIdentity, { maxOutputBytes: R.MAX_MANIFEST });
      } catch (e) {
        if (e.code === 'generation_mismatch') throw new Reject('generation_changed', 'manifest changed during the pull');
        if (e.code === 'storage_error') throw e;
        throw new Reject('bad_manifest', 'manifest could not be read or decrypted');
      }
      const mSha = crypto.createHash('sha256').update(mBuf).digest('hex');
      if (mSha !== env.manifestSha256) throw new Reject('bad_manifest', 'manifest sha256 does not match the envelope');
      let manifest;
      try { manifest = A.validateManifest(JSON.parse(mBuf.toString('utf8'))); C.checkManifestShape(manifest); }
      catch (e) { throw new Reject('bad_manifest', String(e.message).slice(0, 120)); }

      const declared = manifest.files.reduce((s, f) => s + Math.max(0, Number(f.size) || 0), 0);
      const tarBound = C.estimateMaxBytes(manifest.files.map(f => ({ type: f.type || 'file', size: Number(f.size) || 0 })), mBuf.length);
      const headroom = this.store.freeBytes() - sc.minFreeBytes - env.innerSize; // the store copy still has to land
      const cap = Math.min(tarBound, this.cfg.maxUncompressedBytes, Math.max(0, headroom));
      if (declared > this.cfg.maxUncompressedBytes) throw new Reject('too_large', 'manifest declares more than maxUncompressedBytes');
      if (cap <= 0) { const e = new A.ArchiveError(507, 'low_disk', 'not enough free disk above the floor to verify'); throw e; }
      const reader = new TarReader();
      await zstdDecodeCapped(innerFile, cap, () => ({ stream: reader }));
      const cmp = compareToManifest(reader.entries, manifest, { readerErrors: reader.errors });
      if (!cmp.ok) throw new Reject(cmp.problems.some(p => /unsafe path/.test(p)) ? 'unsafe_path' : 'manifest_mismatch', String(cmp.problems[0] || 'archive does not match its manifest').slice(0, 160));
      const inTar = reader.entries.get('manifest.json');
      if (!inTar || inTar.sha256 !== mSha) throw new Reject('manifest_mismatch', 'manifest.json inside the archive differs from the uploaded manifest');

      // 6. Capped extract + fail-closed re-scan.
      const xdir = path.join(tmp, 'x'); await fsp.mkdir(xdir, { mode: 0o700 });
      await zstdDecodeCapped(innerFile, cap, () => tarExtractSink(xdir));
      const inv = await this.inventory(path.join(xdir, manifest.root), { useGitleaks: true, noDefaultExcludes: true });
      if (this.cfg.requireGitleaks && inv.tool !== 'gitleaks+builtin') throw new Reject('scan_unavailable', `host re-scan could not run gitleaks (${inv.tool}); refusing`);
      const serverDigest = scan.findingsDigest(inv.findings);
      let scanRec = { status: 'passed', tool: `host:${inv.tool}`, findings: 0 };
      if (inv.findings.length) {
        const hard = inv.findings.filter(f => scan.isNonOverridable(f.rule));
        if (hard.length) throw new Reject('secret_found', `host re-scan found ${hard.length} finding(s) that cannot be overridden`);
        const claim = env.secretScan || {};
        const ov = claim.status === 'overridden' ? scan.checkOverride(inv.findings, { digest: claim.digest, reason: claim.reason }) : null;
        if (!ov || !ov.ok) throw new Reject('secret_found', `host re-scan found ${inv.findings.length} finding(s) (digest ${serverDigest}) without a matching override`);
        scanRec = { status: 'overridden', tool: `host:${inv.tool}`, findings: ov.count, digest: ov.digest, reason: ov.reason };
      }
      await forceRm(xdir);

      // 7. Commit through the existing store.
      await fsp.writeFile(this.pendingFile(agent, id), JSON.stringify({ innerSha256: env.innerSha256, innerSize: env.innerSize, startedAt: this.now().toISOString(), scan: scanRec }), { mode: 0o600 });
      const rec = await this.commitToStore(agent, innerFile, env, manifest, mBuf, scanRec);
      return await this.finishCommitted(agent, id, objs, env, rec, scanRec);
    } catch (err) {
      if (err instanceof Reject) return this.reject(agent, id, objs, env, err);
      if (err instanceof A.ArchiveError) {
        if (err.code === 'low_disk' || err.code === 'busy') { this.logger.warn(`archive remote: deferring ${agent}/${id}: ${err.code}`); return { status: 'deferred', code: err.code }; }
        return this.reject(agent, id, objs, env, new Reject(err.code, err.message));
      }
      this.logger.warn(`archive remote: will retry ${agent}/${id}: ${String(err.code || err.message).slice(0, 120)}`);
      return { status: 'error', code: err.code || 'error' };
    } finally {
      if (tmp) await forceRm(tmp);
    }
  }

  async commitToStore(agent, innerFile, env, manifest, mBuf, scanRec) {
    const st = this.store;
    const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
    const up = await st.initUpload(agent, {
      name: env.name || manifest.root, size: env.innerSize, sha256: env.innerSha256,
      sourceHost: env.sourceHost || manifest.sourceHost, sourcePath: env.sourcePath || manifest.sourcePath, secretScan: scanRec,
    });
    try {
      await st.putManifest(agent, up.uploadId, mBuf, sha(mBuf));
      const fh = await fsp.open(innerFile, 'r');
      try {
        for (let i = 0; i < up.totalChunks; i++) {
          const len = Math.min(up.chunkSize, env.innerSize - i * up.chunkSize);
          const buf = Buffer.alloc(len);
          const { bytesRead } = await fh.read(buf, 0, len, i * up.chunkSize);
          if (bytesRead !== len) throw new Error('short read of the decrypted archive');
          await st.putChunk(agent, up.uploadId, i, buf, sha(buf));
        }
      } finally { await fh.close(); }
      return await st.commit(agent, up.uploadId, {});
    } catch (e) {
      try { await st.abort(agent, up.uploadId); } catch {}
      throw e;
    }
  }

  async finishCommitted(agent, id, objs, env, rec, scanRec) {
    const body = {
      type: 'receipt', status: 'committed', agent, uploadId: id, archiveId: rec.id,
      cipherSha256: env.cipherSha256, innerSha256: rec.sha256, size: rec.size, verified: true,
      manifestSha256: env.manifestSha256 || null,
      objectKey: P.complete(agent, id),
      notePath: rec.notePath || null, scan: scanRec ? { status: scanRec.status, tool: scanRec.tool, findings: scanRec.findings } : null,
    };
    await this.publishReceipt(agent, id, this.sign(body));
    await fsp.rm(this.pendingFile(agent, id), { force: true });
    await this.deleteInbox(objs);
    this.logger.log(`archive remote: committed ${agent}/${rec.id} from upload ${id}`);
    return { status: 'committed', archiveId: rec.id };
  }

  // ── restore ──────────────────────────────────────────────────────────

  async processRestores(agent) {
    const prefix = `outbox/${agent}/requests/`;
    const out = [];
    for (const o of await this.objects.list(prefix)) {
      const m = /^([a-f0-9]{32})\.json$/.exec(o.key.slice(prefix.length));
      if (!m) { this.logger.warn('archive remote: skipping unexpected request key'); continue; }
      const rid = m[1];
      let ticket;
      try {
        if (await this.objects.head(P.ticket(agent, rid))) { await this.objects.delete(o.key, { ifGenerationMatch: o.generation }); continue; }
        let req;
        try { req = JSON.parse((await this.objects.getBuffer(o.key, { generation: o.generation, maxBytes: 16 * 1024 })).body.toString('utf8')); }
        catch (e) { if (e.code === 'storage_error') throw e; throw new Reject('bad_request', 'request is not readable JSON'); }
        if (!req || req.agent !== agent || req.requestId !== rid) throw new Reject('bad_request', 'request agent or id does not match its path');
        if (!R.ID_RE.test(String(req.archiveId || ''))) throw new Reject('bad_request', 'bad archive id');
        try { age.parseRecipient(req.recipient); } catch { throw new Reject('bad_request', 'recipient is not an age X25519 public key'); }
        let rec;
        try { rec = await this.store.getRecord(agent, req.archiveId); } catch { throw new Reject('not_found', 'archive not found for this agent'); }
        ticket = await this.stageRestore(agent, rid, req, rec);
      } catch (err) {
        if (!(err instanceof Reject)) { this.logger.warn(`archive remote: restore ${rid} will retry: ${String(err.code || err.message).slice(0, 120)}`); continue; }
        ticket = { type: 'ticket', status: 'rejected', agent, requestId: rid, archiveId: null, code: err.code, expiresAt: new Date(this.now().getTime() + this.cfg.ticketTtlMinutes * 60000).toISOString() };
        try { const r = JSON.parse((await this.objects.getBuffer(o.key, { maxBytes: 16 * 1024 })).body.toString('utf8')); if (R.ID_RE.test(String(r.archiveId))) ticket.archiveId = r.archiveId; } catch {}
      }
      try { await this.objects.put(P.ticket(agent, rid), Buffer.from(JSON.stringify(this.sign(ticket))), { ifGenerationMatch: 0 }); }
      catch (e) { if (e.code !== 'precondition_failed') { this.logger.warn('archive remote: ticket write failed'); continue; } }
      await this.objects.delete(o.key, { ifGenerationMatch: o.generation }).catch(() => {});
      out.push({ requestId: rid, status: ticket.status });
    }
    return out;
  }

  async stageRestore(agent, rid, req, rec) {
    const tmp = await fsp.mkdtemp(path.join(this.base, 'tmp', agent, `r-${rid}-`));
    try {
      this.store.assertDisk(rec.size + 64 * 1024);
      const file = path.join(tmp, 'o.age');
      const ch = crypto.createHash('sha256'); let cs = 0;
      const enc = new age.Encryptor(req.recipient);
      const ws = fs.createWriteStream(file, { mode: 0o600 });
      const sink = new Writable({
        write(c, e, cb) { const b = enc.update(c); ch.update(b); cs += b.length; ws.write(b) ? cb() : ws.once('drain', cb); },
        final(cb) { const b = enc.final(); ch.update(b); cs += b.length; ws.end(b, cb); },
      });
      await this.store.streamVerified(agent, rec.id, sink);
      await new Promise((r, j) => { if (ws.closed) r(); else { ws.on('close', r); ws.on('error', j); } });
      const mBuf = await fsp.readFile(this.store.manifestFile(agent, rec.id));
      await this.objects.put(P.objectManifest(agent, rid), await age.encryptBuffer(mBuf, req.recipient), { ifGenerationMatch: 0 });
      await this.objects.put(P.object(agent, rid), { file, size: cs }, { ifGenerationMatch: 0 });
      return {
        type: 'ticket', status: 'ready', agent, requestId: rid, archiveId: rec.id,
        objectKey: P.object(agent, rid), manifestKey: P.objectManifest(agent, rid),
        cipherSha256: ch.digest('hex'), cipherSize: cs, innerSha256: rec.sha256, size: rec.size,
        manifestSha256: crypto.createHash('sha256').update(mBuf).digest('hex'),
        expiresAt: new Date(this.now().getTime() + this.cfg.ticketTtlMinutes * 60000).toISOString(),
      };
    } finally { await fsp.rm(tmp, { recursive: true, force: true }); }
  }

  /** Delete tickets and staged objects past their expiry (hours, not days). */
  async expireOutbox(agent) {
    const prefix = `outbox/${agent}/tickets/`;
    const nowMs = this.now().getTime();
    for (const o of await this.objects.list(prefix)) {
      const m = /^([a-f0-9]{32})\.json$/.exec(o.key.slice(prefix.length));
      let expired = !m;
      if (m) {
        try { expired = Date.parse(R.verifyDoc((await this.objects.getBuffer(o.key, { maxBytes: R.MAX_SIGNED })).body, crypto.createPublicKey(this.signKey)).expiresAt) <= nowMs; }
        catch { expired = true; }
      }
      if (!expired) continue;
      if (m) for (const k of [P.object(agent, m[1]), P.objectManifest(agent, m[1])]) await this.objects.delete(k).catch(() => {});
      await this.objects.delete(o.key).catch(() => {});
    }
    // Objects without a ticket (crash between put and ticket) older than the TTL.
    for (const o of await this.objects.list(`outbox/${agent}/objects/`)) {
      const m = /^([a-f0-9]{32})\./.exec(o.key.slice(`outbox/${agent}/objects/`.length));
      if (m && await this.objects.head(P.ticket(agent, m[1]))) continue;
      if (o.updated && nowMs - Date.parse(o.updated) > this.cfg.ticketTtlMinutes * 60000) await this.objects.delete(o.key).catch(() => {});
    }
  }

  async cleanTmp(agent) {
    const d = path.join(this.base, 'tmp', agent);
    for (const n of await fsp.readdir(d).catch(() => [])) await forceRm(path.join(d, n));
  }
}

/**
 * Build and start the poller from config/archive.json. Returns null (and does
 * nothing) unless `remote.enabled` is true.
 */
function startFromConfig({ store, logger = console, file = process.env.OVERCLAW_ARCHIVE_CONFIG || path.join(__dirname, '..', 'config', 'archive.json'), autoStart = true } = {}) {
  if (!store) return null;
  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  const cfg = parseRemoteConfig(raw);
  if (!cfg) return null;
  const ri = new RemoteIngest({
    store, cfg, logger,
    objects: createObjectStore(cfg),
    ageIdentity: readSecretFile(cfg.ageKeyFile, 'ageKeyFile'),
    signKey: crypto.createPrivateKey(readSecretFile(cfg.receiptKeyFile, 'receiptKeyFile')),
  });
  if (autoStart) ri.start();
  logger.log(`Brain Archive remote ingest enabled (pilot agent ${cfg.pilotAgent}, poll ${cfg.pollSeconds}s)`);
  return ri;
}

module.exports = { RemoteIngest, Reject, parseRemoteConfig, startFromConfig, zstdDecodeCapped };
