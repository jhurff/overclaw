'use strict';
/**
 * Brain Archive remote ingest, Phase 1: the shared pieces (object paths,
 * signed receipts and tickets) and the agent side (push, restore, keygen).
 * See docs/archive-remote-ingest.md, "Phase 1".
 *
 * Transport: an object store (GCS in Phase 1, see archiveObjectStore.js).
 * The agent never talks to the OverClaw host. It writes age ciphertext under
 * inbox/<agent>/, then reads a receipt the host signed with an Ed25519 key.
 * The receipt public key is PINNED in the agent's config: it is never read
 * from the bucket or from the receipt itself.
 *
 * Never prints secrets: key files are read, used and dropped; logs carry ids,
 * sizes and hashes only.
 */
const crypto = require('crypto');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { Writable, Transform } = require('stream');
const { pipeline } = require('stream/promises');
const age = require('./archiveAge');
const scan = require('./archiveScan');
const C = require('./archiveClient');
const { TarReader, compareToManifest } = require('./archiveTar');
const { createObjectStore } = require('./archiveObjectStore');

const MB = 1024 * 1024;
const AGENT_RE = /^[a-z][a-z0-9-]{0,31}$/;
const HEX32 = /^[a-f0-9]{32}$/;
const SHA_RE = /^[a-f0-9]{64}$/;
const ID_RE = /^[0-9]{8}-[0-9]{6}-[a-z0-9-]{1,48}-[a-f0-9]{6}$/;
const CIPHER_CHUNK = 8 * MB;
const MAX_ENVELOPE = 64 * 1024;
const MAX_SIGNED = 64 * 1024;
const MAX_MANIFEST = 64 * MB;
const SIG_DOMAIN = 'overclaw-archive-remote-v1\n';

// ── paths ────────────────────────────────────────────────────────────────

const P = {
  uploadPrefix: (agent, id) => `inbox/${agent}/uploads/${id}/`,
  manifest: (agent, id) => `inbox/${agent}/uploads/${id}/manifest.json.age`,
  chunk: (agent, id, i) => `inbox/${agent}/uploads/${id}/chunk-${String(i).padStart(6, '0')}`,
  complete: (agent, id) => `inbox/${agent}/uploads/${id}/complete.json`,
  receipt: (agent, id) => `receipts/${agent}/${id}.json`,
  request: (agent, rid) => `outbox/${agent}/requests/${rid}.json`,
  ticket: (agent, rid) => `outbox/${agent}/tickets/${rid}.json`,
  object: (agent, rid) => `outbox/${agent}/objects/${rid}.tar.zst.age`,
  objectManifest: (agent, rid) => `outbox/${agent}/objects/${rid}.manifest.json.age`,
};

function assertAgent(agent) {
  if (!AGENT_RE.test(String(agent || ''))) throw new Error('agent must be a plain lowercase name (a-z, 0-9, -)');
  return agent;
}

// ── signing ──────────────────────────────────────────────────────────────

/** Deterministic JSON: sorted keys, no whitespace. */
function canonical(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
}

const ED_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

/** Accepts the raw 32-byte public key as base64 (what agent configs pin) or a PEM. */
function parseReceiptPublicKey(s) {
  const t = String(s || '').trim();
  if (!t) throw new Error('receiptPublicKey is not set: pin the host receipt public key in the agent config');
  if (t.includes('BEGIN PUBLIC KEY')) {
    const k = crypto.createPublicKey(t);
    if (k.asymmetricKeyType !== 'ed25519') throw new Error('receiptPublicKey must be Ed25519');
    return k;
  }
  const raw = Buffer.from(t, 'base64');
  if (raw.length !== 32) throw new Error('receiptPublicKey must be a base64 Ed25519 public key (32 bytes)');
  return crypto.createPublicKey({ key: Buffer.concat([ED_SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
}
const rawEdPublic = (k) => k.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64');

function signDoc(body, privateKey) {
  const sig = crypto.sign(null, Buffer.from(SIG_DOMAIN + canonical(body)), privateKey);
  return { v: 1, body, sig: sig.toString('base64') };
}

/**
 * Verify a signed receipt or ticket with the pinned key. Returns the body or
 * throws. `expect` fields must match exactly (type, agent, uploadId, ...).
 */
function verifyDoc(buf, publicKey, expect = {}) {
  let doc;
  try { doc = JSON.parse(Buffer.isBuffer(buf) ? buf.toString('utf8') : buf); } catch { throw new Error('signed document is not JSON'); }
  if (!doc || doc.v !== 1 || !doc.body || typeof doc.body !== 'object' || typeof doc.sig !== 'string') throw new Error('signed document is malformed');
  const sig = Buffer.from(doc.sig, 'base64');
  if (sig.length !== 64 || !crypto.verify(null, Buffer.from(SIG_DOMAIN + canonical(doc.body)), publicKey, sig)) throw new Error('signature does not verify under the pinned host key');
  for (const [k, v] of Object.entries(expect)) {
    if (doc.body[k] !== v) throw new Error(`signed document field ${k} does not match`);
  }
  return doc.body;
}

// ── agent config ─────────────────────────────────────────────────────────

const DEFAULT_CLIENT_CONFIG = path.join(os.homedir(), '.config', 'overclaw', 'archive-remote.json');

/**
 * Agent-side remote config (JSON). Example: config/archive-remote.example.json.
 * { provider, bucket, endpoint?, credentialFile, agent, hostAgeRecipient, receiptPublicKey, pollSeconds?, receiptTimeoutSeconds? }
 */
function loadClientConfig(file = process.env.OVERCLAW_ARCHIVE_REMOTE_CONFIG || DEFAULT_CLIENT_CONFIG, env = process.env) {
  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { throw new Error(`cannot read the remote config ${file}: ${e.code || e.message}`); }
  return parseClientConfig(raw, env);
}

function parseClientConfig(raw, env = process.env) {
  const c = raw && typeof raw === 'object' ? raw : {};
  const agent = assertAgent(String(env.OVERCLAW_AGENT || c.agent || ''));
  age.parseRecipient(c.hostAgeRecipient);
  const receiptKey = parseReceiptPublicKey(c.receiptPublicKey);
  const expand = (p) => (p ? String(p).replace(/^~(?=\/)/, os.homedir()) : p);
  return {
    provider: c.provider || 'gcs', bucket: c.bucket, endpoint: c.endpoint, credentialFile: expand(c.credentialFile), emulatorNoAuth: c.emulatorNoAuth === true,
    agent, hostAgeRecipient: String(c.hostAgeRecipient).trim(), receiptKey,
    pollSeconds: Math.max(1, Number(c.pollSeconds) || 10),
    receiptTimeoutSeconds: Math.max(5, Number(c.receiptTimeoutSeconds) || 1800),
  };
}

// ── polling helper ───────────────────────────────────────────────────────

/**
 * Poll `key` until it holds a document that verifies, or time runs out.
 * Documents that do not verify are ignored (they are not from the host).
 */
async function waitForSigned({ objects, key, publicKey, expect, timeoutMs, pollMs, sleep, log = () => {}, now = () => Date.now() }) {
  const deadline = now() + timeoutMs;
  let lastBad = null;
  for (;;) {
    let buf = null;
    try { buf = (await objects.getBuffer(key, { maxBytes: MAX_SIGNED })).body; }
    catch (e) { if (e.code !== 'not_found') throw e; }
    if (buf) {
      try { return verifyDoc(buf, publicKey, expect); }
      catch (e) { if (lastBad !== e.message) log(`Ignoring ${key}: ${e.message}`); lastBad = e.message; }
    }
    if (now() >= deadline) {
      const err = new Error(lastBad ? `no valid host-signed document at ${key} (${lastBad})` : `timed out waiting for ${key}`);
      err.code = lastBad ? 'bad_signature' : 'timeout';
      throw err;
    }
    await sleep(pollMs);
  }
}

// ── push ─────────────────────────────────────────────────────────────────

/**
 * Takes the plaintext tar.zst stream, hashes it (innerSha256), encrypts it with
 * age and uploads the ciphertext in CIPHER_CHUNK objects. Exposes `total`,
 * `hash` and `index` so archiveClient.streamTarZst can drive it unchanged.
 */
class RemoteUploader extends Writable {
  constructor({ objects, agent, uploadId, recipient, chunkSize = CIPHER_CHUNK, retries = 4, sleep, onProgress = () => {} }) {
    super({ highWaterMark: 1 * MB });
    Object.assign(this, { objects, agent, uploadId, chunkSize, retries, sleep, onProgress });
    this.enc = new age.Encryptor(recipient);
    this.hash = crypto.createHash('sha256'); this.total = 0;
    this.cipherHash = crypto.createHash('sha256'); this.cipherSize = 0;
    this.parts = []; this.len = 0; this.index = 0;
  }

  async _send(buf) {
    const key = P.chunk(this.agent, this.uploadId, this.index);
    for (let attempt = 0; ; attempt++) {
      try { await this.objects.put(key, buf, { ifGenerationMatch: 0 }); break; }
      catch (err) {
        if (err.code === 'precondition_failed' && attempt > 0) break; // an earlier attempt landed
        const fatal = ['forbidden', 'bad_key', 'precondition_failed'].includes(err.code);
        if (fatal || attempt >= this.retries) throw err;
        await this.sleep(Math.min(30000, 1000 * 2 ** attempt));
      }
    }
    this.index += 1;
    this.onProgress(this.index);
  }

  async _take(cipher, flush) {
    if (cipher.length) {
      this.cipherHash.update(cipher); this.cipherSize += cipher.length;
      this.parts.push(cipher); this.len += cipher.length;
    }
    while (this.len >= this.chunkSize || (flush && this.len > 0)) {
      const all = this.parts.length === 1 ? this.parts[0] : Buffer.concat(this.parts);
      const n = Math.min(this.chunkSize, all.length);
      const buf = Buffer.from(all.subarray(0, n)); const rest = all.subarray(n);
      this.parts = rest.length ? [rest] : []; this.len = rest.length;
      await this._send(buf);
    }
  }

  _write(chunk, enc, cb) {
    this.hash.update(chunk); this.total += chunk.length;
    let cipher;
    try { cipher = this.enc.update(chunk); } catch (e) { return cb(e); }
    this._take(cipher, false).then(() => cb(), cb);
  }

  _final(cb) {
    let cipher;
    try { cipher = this.enc.final(); } catch (e) { return cb(e); }
    this._take(cipher, true).then(() => cb(), cb);
  }
}

/**
 * Scan, encrypt, upload to inbox/<agent>/uploads/<id>/, then wait for the
 * host-signed receipt. With deleteLocal, the folder is removed only after a
 * committed receipt verifies AND a host-staged copy (restore ticket) decrypts,
 * hashes, decodes and lists exactly like the manifest.
 */
async function pushRemote({ folder, cfg, objects, opts = {}, log = () => {}, sleep = ms => new Promise(r => setTimeout(r, ms)), hooks = {} }) {
  C.requireTools();
  objects = objects || createObjectStore(cfg);
  const agent = assertAgent(cfg.agent);
  const { real, parent, name } = await C.resolveRootFolder(folder, { home: opts.home });
  const workBase = path.resolve(opts.workDir || os.tmpdir());
  if ((workBase + path.sep).startsWith(real + path.sep)) throw new Error('--work-dir must be outside the folder being archived');
  const stage = await fsp.mkdtemp(path.join(workBase, 'oc-archive-remote-'));
  try {
    log(`Scanning ${real} ...`);
    const invOpts = {
      maxScanBytes: opts.maxScanBytes, useGitleaks: !opts.noGitleaks,
      exclude: opts.exclude, noDefaultExcludes: !!opts.noDefaultExcludes,
    };
    const inv = await scan.inventory(real, invOpts);
    const { findings } = inv;
    const digest = scan.findingsDigest(findings);
    let scanClaim = { status: 'passed', tool: inv.tool, findings: 0 };
    if (findings.length) {
      const hard = findings.filter(f => scan.isNonOverridable(f.rule));
      log(`Scan (${inv.tool}) found ${findings.length} finding(s). Matched values are never shown.${hard.length ? '' : ` Digest ${digest}:`}`);
      for (const f of findings.slice(0, 200)) log(`  ${f.rule}  ${f.file}${f.line ? ':' + f.line : ''}${scan.isNonOverridable(f.rule) ? '  (cannot be overridden)' : ''}`);
      const ov = opts.allowSecrets ? scan.checkOverride(findings, { digest: opts.allowSecrets, reason: opts.allowReason }) : null;
      if (!ov || !ov.ok) {
        if (ov) log(ov.error);
        else log(hard.length ? `Blocked. ${hard.length} finding(s) can never be overridden.` : `Blocked. Fix these, or re-run with --allow-secrets ${digest} --allow-reason "<why>".`);
        return { status: 'blocked', findings, digest };
      }
      log(`Override accepted (${ov.count} finding(s), digest ${ov.digest}). The host re-scans and must agree.`);
      scanClaim = { status: 'overridden', tool: inv.tool, findings: ov.count, digest: ov.digest, reason: ov.reason };
    } else log(`Scan (${inv.tool}): no findings in ${inv.entries.length} entries.`);

    const manifest = C.manifestFromEntries(name, inv.entries, { sourcePath: real, excludes: inv.excludes });
    const manifestBuf = Buffer.from(JSON.stringify(manifest));
    if (opts.dryRun) return { status: 'dry-run', entries: inv.entries.length, digest };

    if (hooks.afterScan) await hooks.afterScan({ real, entries: inv.entries });
    await fsp.writeFile(path.join(stage, 'manifest.json'), manifestBuf, { mode: 0o600 });
    const tool = C.resolveTar();
    const extraLists = [];
    if (tool.flavor === 'bsd') {
      const split = C.bsdTarNameBatches(name, inv.entries);
      await fsp.writeFile(path.join(stage, 'files.list'), split.main.join('\0') + '\0', { mode: 0o600 });
      for (let i = 0; i < split.extraBatches.length; i++) {
        const lp = path.join(stage, 'hardlinks-' + i + '.list');
        await fsp.writeFile(lp, split.extraBatches[i].join('\0') + '\0', { mode: 0o600 });
        extraLists.push(lp);
      }
    } else {
      const list = [name, ...inv.entries.map(e => name + '/' + e.path)];
      await fsp.writeFile(path.join(stage, 'files.list'), list.join('\0') + '\0', { mode: 0o600 });
    }
    const excludePatterns = (inv.excludes && inv.excludes.patterns) || [];
    const compiledExcludes = excludePatterns.length ? scan.resolveExcludes({ exclude: excludePatterns, noDefaultExcludes: true }) : [];

    const uploadId = crypto.randomBytes(16).toString('hex');
    await objects.put(P.manifest(agent, uploadId), await age.encryptBuffer(manifestBuf, cfg.hostAgeRecipient), { ifGenerationMatch: 0 });
    log(`Upload ${uploadId}: encrypting to the host key and streaming ${inv.entries.length} entries ...`);
    const uploader = new RemoteUploader({
      objects, agent, uploadId, recipient: cfg.hostAgeRecipient, sleep, chunkSize: opts.cipherChunkSize || CIPHER_CHUNK,
      onProgress: (n) => { if (n % 10 === 0) log(`  uploaded ${n} encrypted chunks`); },
    });
    const res = await C.streamTarZst({ stage, parent, rootName: name, level: Number(opts.level) || 3, uploader, tar: tool, extraLists });
    const cmp = compareToManifest(res.entries, manifest, { readerErrors: res.readerErrors });
    if (!cmp.ok) throw new Error(`the stream does not match the manifest (${cmp.problemCount} problem(s)), e.g. ${cmp.problems.slice(0, 3).join('; ')}`);
    const moved = await C.rewalkProblems(real, inv.entries, { excludes: compiledExcludes });
    if (moved.length) throw new Error(`the folder changed while it was being archived (${moved.slice(0, 3).join('; ')}); not marking the upload complete, run the push again`);

    const sent = {
      uploadId, innerSha256: res.sha256, innerSize: res.size,
      cipherSha256: uploader.cipherHash.digest('hex'), cipherSize: uploader.cipherSize, totalChunks: res.totalChunks,
      manifestSha256: crypto.createHash('sha256').update(manifestBuf).digest('hex'),
      objectKey: P.complete(agent, uploadId),
    };
    const envelope = {
      v: 1, agent, ...sent, chunkSize: uploader.chunkSize,
      name, sourceHost: manifest.sourceHost, sourcePath: real, secretScan: scanClaim, createdAt: new Date().toISOString(),
    };
    if (hooks.beforeComplete) await hooks.beforeComplete({ uploadId, envelope });
    await objects.put(P.complete(agent, uploadId), Buffer.from(JSON.stringify(envelope)), { ifGenerationMatch: 0 });
    log(`Uploaded ${sent.totalChunks} encrypted chunk(s), ${sent.cipherSize} bytes. Waiting for the host-signed receipt ...`);
    if (opts.noWait) return { status: 'uploaded', ...sent };

    const body = await waitForSigned({
      objects, key: P.receipt(agent, uploadId), publicKey: cfg.receiptKey, log, sleep,
      expect: { type: 'receipt', agent, uploadId },
      timeoutMs: (opts.receiptTimeoutSeconds || cfg.receiptTimeoutSeconds) * 1000, pollMs: (opts.pollSeconds || cfg.pollSeconds) * 1000,
    });
    if (body.status !== 'committed') {
      log(`Host rejected upload ${uploadId}: ${body.code || 'rejected'}${body.message ? ' (' + body.message + ')' : ''}. Local folder kept.`);
      return { status: 'rejected', uploadId, code: body.code, message: body.message };
    }
    if (body.innerSha256 !== sent.innerSha256 || body.cipherSha256 !== sent.cipherSha256 || body.size !== sent.innerSize || body.verified !== true || !ID_RE.test(String(body.archiveId)) || body.manifestSha256 !== sent.manifestSha256 || body.objectKey !== sent.objectKey) {
      throw new Error('the signed receipt does not match what this push uploaded; local folder kept');
    }
    log(`Committed ${body.archiveId} (host verified, re-scanned and signed the receipt).`);
    const result = { status: 'committed', id: body.archiveId, uploadId, size: body.size, sha256: body.innerSha256, notePath: body.notePath || null, deleted: false };

    if (opts.deleteLocal) {
      log('Requesting a host-staged copy to verify before deleting anything ...');
      try {
        const v = await fetchRestore({ cfg, objects, archiveId: body.archiveId, log, sleep, opts, verifyOnly: { manifest, innerSha256: sent.innerSha256, size: sent.innerSize } });
        log(`Host copy verified: sha256, zstd decode and ${v.entries} tar entries match the manifest.`);
      } catch (err) {
        log(`Local folder kept: could not verify the host copy (${String(err.message).slice(0, 200)}).`);
        result.deleteRefused = 'download-verify-failed'; return result;
      }
      const after = await C.resolveRootFolder(folder, { home: opts.home });
      const problems = after.real === real ? await C.folderProblems(real, inv.entries, { excludes: compiledExcludes }) : ['folder path now resolves elsewhere'];
      if (problems.length) { log(`Local folder kept: it no longer matches what was archived (${problems.slice(0, 3).join('; ')}).`); result.deleteRefused = 'folder-changed'; return result; }
      const leftover = await C.existingExcludedPaths(real, compiledExcludes);
      if (leftover.length && !opts.deleteExcluded) {
        const sample = leftover.slice(0, 10).join(', ');
        const more = leftover.length > 10 ? ` and ${leftover.length - 10} more` : '';
        log(`Local folder kept: ${leftover.length} excluded path(s) were not archived and would be deleted (${sample}${more}). Re-run with --delete-excluded if you mean to remove them too.`);
        result.deleteRefused = 'excluded-paths-present';
        result.excludedPaths = leftover;
        return result;
      }
      if (leftover.length) log(`--delete-excluded: removing ${leftover.length} excluded path(s) that were not archived, along with the rest of the folder.`);
      await fsp.rm(real, { recursive: true, force: true });
      result.deleted = true;
      log(`Deleted local folder ${real}`);
    }
    return result;
  } finally {
    await fsp.rm(stage, { recursive: true, force: true });
  }
}

// ── restore ──────────────────────────────────────────────────────────────

/** Hash -> age decrypt (capped) -> hash -> sink. Returns { cipherSha256, cipherSize, innerSha256, innerSize }. */
async function decryptStreamTo(readable, identity, sink, { maxOutputBytes = Infinity } = {}) {
  const ch = crypto.createHash('sha256'); const ih = crypto.createHash('sha256');
  let cs = 0; let is = 0;
  const dec = new age.Decryptor(identity, { maxOutputBytes });
  await pipeline(readable, new Transform({
    transform(c, e, cb) { try { ch.update(c); cs += c.length; const p = dec.update(c); if (p.length) { ih.update(p); is += p.length; this.push(p); } cb(); } catch (err) { cb(err); } },
    flush(cb) { try { const p = dec.final(); if (p.length) { ih.update(p); is += p.length; this.push(p); } cb(); } catch (err) { cb(err); } },
  }), sink);
  return { cipherSha256: ch.digest('hex'), cipherSize: cs, innerSha256: ih.digest('hex'), innerSize: is };
}

/**
 * Ask the host for a copy of `archiveId`: write a request with a one-time age
 * recipient, wait for the host-signed ticket, download and decrypt the staged
 * objects, and verify every hash. With verifyOnly, nothing is written to disk:
 * the plaintext is decoded by zstd and listed by the tar reader in memory.
 */
async function fetchRestore({ cfg, objects, archiveId, log = () => {}, sleep, opts = {}, verifyOnly = null, outFile = null }) {
  const agent = assertAgent(cfg.agent);
  if (!ID_RE.test(String(archiveId || ''))) throw new Error('bad archive id');
  const one = age.generateIdentity();
  const requestId = crypto.randomBytes(16).toString('hex');
  await objects.put(P.request(agent, requestId), Buffer.from(JSON.stringify({ v: 1, agent, requestId, archiveId, recipient: one.recipient, createdAt: new Date().toISOString() })), { ifGenerationMatch: 0 });
  log(`Restore request ${requestId} for ${archiveId}; waiting for the host-signed ticket ...`);
  const t = await waitForSigned({
    objects, key: P.ticket(agent, requestId), publicKey: cfg.receiptKey, log, sleep,
    expect: { type: 'ticket', agent, requestId, archiveId },
    timeoutMs: (opts.receiptTimeoutSeconds || cfg.receiptTimeoutSeconds) * 1000, pollMs: (opts.pollSeconds || cfg.pollSeconds) * 1000,
  });
  if (t.status !== 'ready') throw new Error(`host refused the restore: ${t.code || t.status}`);
  if (Date.parse(t.expiresAt) < Date.now()) throw new Error('the restore ticket has expired; request again');
  if (t.objectKey !== P.object(agent, requestId) || t.manifestKey !== P.objectManifest(agent, requestId)) throw new Error('ticket names an unexpected object');
  if (!SHA_RE.test(String(t.innerSha256)) || !SHA_RE.test(String(t.cipherSha256)) || !Number.isSafeInteger(t.size)) throw new Error('ticket is missing hashes');
  if (verifyOnly && (t.innerSha256 !== verifyOnly.innerSha256 || t.size !== verifyOnly.size)) throw new Error('ticket hashes do not match the pushed archive');

  const mObj = await objects.getBuffer(t.manifestKey, { maxBytes: MAX_MANIFEST + 1 * MB });
  const manifestBuf = await age.decryptBuffer(mObj.body, one.identity, { maxOutputBytes: MAX_MANIFEST });
  if (crypto.createHash('sha256').update(manifestBuf).digest('hex') !== t.manifestSha256) throw new Error('staged manifest does not match the ticket');
  const manifest = JSON.parse(manifestBuf.toString('utf8'));
  C.checkManifestShape(manifest);

  const got = await objects.getStream(t.objectKey);
  if (verifyOnly) {
    const z = spawn('zstd', ['-q', '-dc'], { stdio: ['pipe', 'pipe', 'pipe'] });
    const reader = new TarReader(); let zerr = '';
    z.stderr.on('data', d => { if (zerr.length < 2000) zerr += d; });
    z.stdin.on('error', () => {});
    const zDone = new Promise(r => { z.on('close', r); z.on('error', () => r(-1)); });
    const rDone = new Promise(r => { reader.on('finish', () => r(null)); reader.on('error', r); });
    z.stdout.pipe(reader);
    let h;
    try { h = await decryptStreamTo(got.stream, one.identity, z.stdin, { maxOutputBytes: t.size }); }
    catch (e) { try { z.kill('SIGKILL'); } catch {} throw e; }
    const zc = await zDone; const rerr = await rDone;
    if (h.cipherSha256 !== t.cipherSha256 || h.innerSha256 !== t.innerSha256 || h.innerSize !== t.size) throw new Error('staged copy failed its hash check');
    if (zc !== 0) throw new Error('zstd decode of the staged copy failed: ' + zerr.trim().slice(0, 120));
    if (rerr) throw new Error('tar read failed: ' + String(rerr.message).slice(0, 120));
    const cmp = compareToManifest(reader.entries, verifyOnly.manifest, { readerErrors: reader.errors });
    if (!cmp.ok) throw new Error(`staged copy does not match the manifest, e.g. ${cmp.problems.slice(0, 2).join('; ')}`);
    return { entries: reader.entries.size, ticket: t };
  }
  const h = await decryptStreamTo(got.stream, one.identity, fs.createWriteStream(outFile, { mode: 0o600 }), { maxOutputBytes: t.size });
  if (h.cipherSha256 !== t.cipherSha256 || h.innerSha256 !== t.innerSha256 || h.innerSize !== t.size) throw new Error('downloaded copy failed its hash check');
  return { ticket: t, manifest };
}

/**
 * Remote restore: fetch via a host ticket into a private temp folder under
 * dest, then the same checks as the local restore (tar listing vs manifest,
 * extract with --no-same-owner --no-same-permissions, per-file verify) before
 * anything in dest is touched.
 */
async function restoreRemote({ cfg, objects, id, dest, noExtract = false, force = false, verifyFiles = true, log = () => {}, sleep = ms => new Promise(r => setTimeout(r, ms)), opts = {} }) {
  objects = objects || createObjectStore(cfg);
  const destDir = path.resolve(dest || '.');
  await fsp.mkdir(destDir, { recursive: true });
  const work = await fsp.mkdtemp(path.join(destDir, '.overclaw-restore-'));
  try {
    const file = path.join(work, `${id}.tar.zst`);
    const { manifest, ticket } = await fetchRestore({ cfg, objects, archiveId: id, log, sleep, opts, outFile: file });
    log(`Downloaded and verified sha256 ${ticket.innerSha256}`);
    if (noExtract) {
      const final = path.join(destDir, `${id}.tar.zst`);
      if (fs.existsSync(final)) throw new Error(`${final} already exists`);
      await fsp.rename(file, final);
      return { file: final };
    }
    C.requireTools();
    const listing = await C.runTarListing(file);
    const cmp = compareToManifest(listing.entries, manifest, { readerErrors: listing.readerErrors });
    if (!cmp.ok) throw new Error(`refusing to extract: the archive does not match its manifest, e.g. ${cmp.problems.slice(0, 3).join('; ')}`);
    const xdir = path.join(work, 'x'); await fsp.mkdir(xdir, { mode: 0o700 });
    await C.extractTarZst(file, xdir);
    const extracted = path.join(xdir, manifest.root);
    if (verifyFiles) {
      const v = await C.verifyAgainstManifest(extracted, manifest);
      if (v.bad.length) throw new Error(`${v.bad.length} extracted file(s) do not match the manifest`);
      log(`Verified ${v.checked} files against the manifest.`);
    }
    const target = path.join(destDir, manifest.root);
    if (await fsp.lstat(target).catch(() => null)) {
      if (!force) throw new Error(`${target} already exists; pass --force (moves it aside) or pick another dest`);
      await fsp.rename(target, `${target}.old-${Date.now()}`);
    }
    await fsp.rename(extracted, target);
    return { target };
  } finally {
    await fsp.rm(work, { recursive: true, force: true });
  }
}

// ── keygen (local files only; no cloud calls) ────────────────────────────

/**
 * Write the host key pair files for remote ingest into `dir` (mode 0700/0600):
 * archive-age.key (age identity) and archive-receipt.key (Ed25519 PKCS#8 PEM).
 * Returns ONLY the public halves, which go into agent configs.
 */
async function keygen(dir) {
  const d = path.resolve(dir);
  await fsp.mkdir(d, { recursive: true, mode: 0o700 });
  const ageFile = path.join(d, 'archive-age.key');
  const sigFile = path.join(d, 'archive-receipt.key');
  for (const f of [ageFile, sigFile]) if (fs.existsSync(f)) throw new Error(`${f} already exists; refusing to overwrite a key`);
  const a = age.generateIdentity();
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  await fsp.writeFile(ageFile, `# overclaw archive host age identity\n# public key: ${a.recipient}\n${a.identity}\n`, { mode: 0o600, flag: 'wx' });
  await fsp.writeFile(sigFile, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600, flag: 'wx' });
  return { ageKeyFile: ageFile, receiptKeyFile: sigFile, hostAgeRecipient: a.recipient, receiptPublicKey: rawEdPublic(publicKey) };
}

module.exports = {
  P, AGENT_RE, HEX32, SHA_RE, ID_RE, CIPHER_CHUNK, MAX_ENVELOPE, MAX_SIGNED, MAX_MANIFEST,
  canonical, signDoc, verifyDoc, parseReceiptPublicKey, rawEdPublic,
  loadClientConfig, parseClientConfig, waitForSigned, RemoteUploader, pushRemote, fetchRestore, restoreRemote, decryptStreamTo, keygen,
};
