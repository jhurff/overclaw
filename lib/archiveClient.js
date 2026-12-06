'use strict';
/**
 * Client side of the Brain Archive (used by scripts/overclaw-archive).
 * Node built-ins only. External tools: GNU `tar` or `bsdtar`, and `zstd`
 * (required); `gitleaks` (optional).
 *
 * Push STREAMS: tar | zstd feeds the chunked upload directly, hashing as it
 * goes. The only local files are the manifest and the file list (a few KB to
 * a few MB), so a folder larger than the free disk can be pushed.
 *
 * Never prints secrets: the key is read from a file or env and only goes in
 * the Authorization header; scan findings are rule, file and line only.
 */
const crypto = require('crypto');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { Writable, Transform, Readable, PassThrough } = require('stream');
const { pipeline } = require('stream/promises');
const scan = require('./archiveScan');
const { TarReader, compareToManifest, isSafeRoot, isSafeRelPath } = require('./archiveTar');

const MB = 1024 * 1024;

// Child processes (tar, zstd) started by a push, so a signal handler can stop them.
const liveProcs = new Set();
function killLiveProcs() { for (const p of liveProcs) { try { p.kill('SIGKILL'); } catch {} } liveProcs.clear(); }

// ── Local checks ──────────────────────────────────────────────────────────

function tarVersion(bin) {
  try {
    const r = spawnSync(bin, ['--version'], { encoding: 'utf8' });
    const text = (r.stdout || '') + (r.stderr || '');
    if (/GNU tar/.test(text)) return 'gnu';
    if (/bsdtar|libarchive/i.test(text)) return 'bsd';
  } catch {}
  return null;
}

/**
 * Prefer OVERCLAW_TAR, then gtar, then tar if it is GNU, then bsdtar
 * (and macOS tar, which is bsdtar).
 */
const TAR_ENV_ERR = 'OVERCLAW_TAR must be an absolute path to a GNU tar or bsdtar binary (a symlink is ok if it resolves to a regular executable file)';

/**
 * Resolve OVERCLAW_TAR. The given path must be absolute. A symlink is followed
 * with realpath; the final target must be an absolute regular executable.
 * Returns the resolved path, or null if the path is unusable.
 */
function resolveTarEnvPath(p) {
  if (!p || !path.isAbsolute(p)) return null;
  let target;
  try { target = fs.realpathSync(p); } catch { return null; }
  if (!path.isAbsolute(target)) return null;
  try {
    const st = fs.lstatSync(target);
    if (st.isFile() && !!(st.mode & 0o111)) return target;
  } catch {}
  return null;
}

function resolveTar() {
  const env = process.env.OVERCLAW_TAR;
  if (env) {
    const bin = resolveTarEnvPath(env);
    if (!bin) throw new Error(TAR_ENV_ERR);
    const f = tarVersion(bin);
    if (f) return { bin, flavor: f };
    throw new Error('OVERCLAW_TAR is set but is not a usable GNU tar or bsdtar');
  }
  for (const cand of ['gtar', 'tar', 'bsdtar']) {
    const f = tarVersion(cand);
    if (cand === 'tar' && f !== 'gnu') continue; // bare tar: GNU only at this step
    if (f) return { bin: cand, flavor: f };
  }
  const bare = tarVersion('tar');
  if (bare === 'bsd') return { bin: 'tar', flavor: 'bsd' };
  throw new Error('GNU tar or bsdtar is required (on macOS: brew install gnu-tar and set OVERCLAW_TAR to its absolute path, for example /opt/homebrew/bin/gtar, or use the system bsdtar)');
}

const haveGnuTar = () => { try { return resolveTar().flavor === 'gnu'; } catch { return false; } };
const haveTar = () => { try { resolveTar(); return true; } catch { return false; } };

function requireTools() {
  resolveTar();
  if (!scan.haveCommand('zstd')) throw new Error('zstd is required (e.g. apt install zstd, brew install zstd)');
}

/**
 * Resolve the folder to archive. Refuses a symlink root, the filesystem root,
 * the home directory and any folder that contains the home directory.
 * Returns { real, parent, name }.
 */
async function resolveRootFolder(folder, { home = os.homedir() } = {}) {
  if (!folder) throw new Error('push needs a folder');
  const abs = path.resolve(folder);
  let st;
  try { st = await fsp.lstat(abs); } catch { throw new Error(`not a folder: ${abs}`); }
  if (st.isSymbolicLink()) throw new Error(`refusing a symlink as the archive root (${abs}); pass the real folder`);
  if (!st.isDirectory()) throw new Error(`not a folder: ${abs}`);
  const real = await fsp.realpath(abs);
  let realHome = home;
  try { realHome = await fsp.realpath(home); } catch {}
  if (real === path.parse(real).root) throw new Error('refusing to archive the filesystem root');
  if (real === realHome || (realHome + path.sep).startsWith(real + path.sep)) {
    throw new Error('refusing to archive the home directory or a folder that contains it; archive a subfolder');
  }
  const name = path.basename(real);
  if (!isSafeRoot(name)) throw new Error('folder name is not a safe single path segment');
  return { real, parent: path.dirname(real), name };
}

function estimateMaxBytes(entries, manifestBytes) {
  let tar = 10240 + 512 + Math.ceil(manifestBytes / 512) * 512 + 2048;
  for (const e of entries) tar += 2560 + (e.type === 'file' ? Math.ceil(e.size / 512) * 512 : 0);
  return tar + Math.ceil(tar / 100) + 64 * 1024; // zstd worst case is about size + 0.4%
}

function manifestFromEntries(root, entries, { sourceHost = os.hostname(), sourcePath = '', excludes } = {}) {
  const files = entries.map(e => {
    const mtime = new Date(Number(BigInt(e.mtimeNs) / 1000000n)).toISOString();
    if (e.type === 'file') return { path: e.path, type: 'file', size: e.size, mode: e.mode, mtime, sha256: e.sha256 };
    if (e.type === 'symlink') return { path: e.path, type: 'symlink', size: 0, target: e.target };
    return { path: e.path, type: 'dir', size: 0, mode: e.mode, mtime };
  });
  const out = { version: 1, root, sourceHost, sourcePath, createdAt: new Date().toISOString(), files };
  if (excludes && Array.isArray(excludes.patterns) && excludes.patterns.length) out.excludes = excludes;
  return out;
}

const sameStat = (a, b) => a.type === b.type && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && a.ino === b.ino;

/** Re-walk and compare with the entries captured before streaming (set, size, mtime, ctime, inode). */
async function rewalkProblems(real, entries, { excludes } = {}) {
  const before = new Map(entries.map(e => [e.path, e]));
  const problems = []; const seen = new Set();
  for await (const w of scan.walk(real, { excludes })) {
    if (w.excludedBy) continue;
    if (w.type === 'unreadable' || w.type === 'special') { problems.push(`cannot re-read ${w.rel}`); continue; }
    const b = before.get(w.rel);
    if (!b) { problems.push(`new since scan: ${w.rel}`); continue; }
    seen.add(w.rel);
    const now = { type: w.type, size: Number(w.stat.size), mtimeNs: String(w.stat.mtimeNs), ctimeNs: String(w.stat.ctimeNs), ino: String(w.stat.ino) };
    if (!sameStat(b, now)) problems.push(`changed since scan: ${w.rel}`);
  }
  for (const p of before.keys()) if (!seen.has(p)) problems.push(`removed since scan: ${p}`);
  return problems;
}

/** Stronger check before deleting anything: the walk check plus a full re-hash of every file. */
async function folderProblems(real, entries, opts = {}) {
  const problems = await rewalkProblems(real, entries, opts);
  if (problems.length) return problems;
  for (const e of entries) {
    if (e.type !== 'file') continue;
    try {
      const h = await scan.hashFileStream(path.join(real, e.path));
      if (h.size !== e.size || h.sha256 !== e.sha256) problems.push(`content changed: ${e.path}`);
    } catch { problems.push(`cannot re-read ${e.path}`); }
    if (problems.length >= 20) break;
  }
  return problems;
}

/**
 * Paths still on disk that were omitted from the archive (default or custom
 * excludes). --delete-local would otherwise rm -rf them even though they were
 * never uploaded. Returns relative paths, one per excluded root (excluded
 * directories are not walked).
 */
async function existingExcludedPaths(real, excludes) {
  if (!excludes || !excludes.length) return [];
  const found = [];
  for await (const w of scan.walk(real, { excludes })) {
    if (w.excludedBy) found.push(w.rel);
  }
  return found;
}

// ── HTTP client ───────────────────────────────────────────────────────────

/** Read the existing agent key. Never logged. */
function readToken(env = process.env) {
  if (env.OVERCLAW_TOKEN_FILE) {
    const t = fs.readFileSync(env.OVERCLAW_TOKEN_FILE.replace(/^~(?=\/)/, os.homedir()), 'utf8').trim();
    if (t) return t;
  }
  if (env.OVERCLAW_TOKEN) return env.OVERCLAW_TOKEN.trim();
  throw new Error('No agent key: set OVERCLAW_TOKEN_FILE (preferred) or OVERCLAW_TOKEN');
}

class ArchiveClient {
  constructor({ url, agent, token, fetchImpl = globalThis.fetch }) {
    if (!url) throw new Error('No server: set OVERCLAW_URL or pass --url');
    if (!agent) throw new Error('No agent: set OVERCLAW_AGENT or pass --agent');
    this.url = url.replace(/\/+$/, ''); this.agent = agent; this.fetch = fetchImpl;
    // Kept off the enumerable fields so the key never lands in a log or dump.
    Object.defineProperty(this, 'headersBase', { value: { Authorization: 'Bearer ' + token, 'X-Agent-Name': agent }, enumerable: false });
  }

  async req(method, p, { json, body, headers = {}, raw = false } = {}) {
    const h = { ...this.headersBase, ...headers };
    let payload = body;
    if (json !== undefined) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(json); }
    const res = await this.fetch(this.url + p, { method, headers: h, body: payload });
    if (raw) return res;
    const text = await res.text();
    let data; try { data = JSON.parse(text); } catch { data = { error: text.slice(0, 300) }; }
    if (!res.ok) {
      const e = new Error(`${method} ${p} -> ${res.status}: ${data.error || 'error'}`);
      e.status = res.status; e.data = data; throw e;
    }
    return data;
  }

  list() { return this.req('GET', '/api/brain/archive'); }
  get(id) { return this.req('GET', `/api/brain/archive/${encodeURIComponent(id)}`); }
  manifest(id) { return this.req('GET', `/api/brain/archive/${encodeURIComponent(id)}/manifest`); }
  init(body) { return this.req('POST', '/api/brain/archive/uploads', { json: body }); }
  status(uploadId) { return this.req('GET', `/api/brain/archive/uploads/${uploadId}`); }
  commit(uploadId, body) { return this.req('POST', `/api/brain/archive/uploads/${uploadId}/commit`, { json: body || {} }); }
  abort(uploadId) { return this.req('DELETE', `/api/brain/archive/uploads/${uploadId}`); }
  putManifest(uploadId, buf) {
    return this.req('PUT', `/api/brain/archive/uploads/${uploadId}/manifest`, {
      body: buf, headers: { 'Content-Type': 'application/octet-stream', 'X-Manifest-Sha256': crypto.createHash('sha256').update(buf).digest('hex') },
    });
  }
  putChunk(uploadId, index, buf) {
    return this.req('PUT', `/api/brain/archive/uploads/${uploadId}/chunks/${index}`, {
      body: buf, headers: { 'Content-Type': 'application/octet-stream', 'X-Chunk-Sha256': crypto.createHash('sha256').update(buf).digest('hex') },
    });
  }
  download(id) { return this.req('GET', `/api/brain/archive/${encodeURIComponent(id)}/download`, { raw: true }); }
}

// ── Streaming upload ──────────────────────────────────────────────────────

/** Collects the compressed stream into chunkSize pieces and uploads each as it fills. */
class ChunkUploader extends Writable {
  constructor({ client, uploadId, chunkSize, retries = 4, sleep = ms => new Promise(r => setTimeout(r, ms)), onProgress = () => {} }) {
    super({ highWaterMark: 1 * MB });
    Object.assign(this, { client, uploadId, chunkSize, retries, sleep, onProgress });
    this.parts = []; this.len = 0; this.index = 0; this.total = 0; this.hash = crypto.createHash('sha256');
  }

  async _send(buf) {
    for (let attempt = 0; ; attempt++) {
      try { await this.client.putChunk(this.uploadId, this.index, buf); break; }
      catch (err) {
        const fatal = err.status && err.status < 500 && err.status !== 408 && err.status !== 429 && err.status !== 422;
        if (fatal || attempt >= this.retries) throw err;
        await this.sleep(Math.min(30000, 1000 * 2 ** attempt));
      }
    }
    this.index += 1;
    this.onProgress(this.index, this.total);
  }

  _write(chunk, enc, cb) {
    this.hash.update(chunk); this.total += chunk.length; this.parts.push(chunk); this.len += chunk.length;
    (async () => {
      while (this.len >= this.chunkSize) {
        const all = Buffer.concat(this.parts);
        const buf = Buffer.from(all.subarray(0, this.chunkSize));
        const rest = all.subarray(this.chunkSize);
        this.parts = rest.length ? [rest] : []; this.len = rest.length;
        await this._send(buf);
      }
    })().then(() => cb(), cb);
  }

  _final(cb) {
    (async () => {
      if (this.len > 0) { const buf = Buffer.concat(this.parts); this.parts = []; this.len = 0; await this._send(buf); }
    })().then(() => cb(), cb);
  }
}

/**
 * tar (explicit file list) | zstd -> uploader, with a second tap that decodes
 * the same compressed bytes (zstd -dc, the equivalent of zstd -t) into a tar
 * reader so the exact uploaded stream can be compared with the manifest.
 */
/**
 * Flags that keep the archive to what the scan saw (no xattrs, ACLs or
 * file flags). Probed per binary; GNU tar has no --no-fflags.
 */
const tarFlagCache = new Map();
function tarFlagArgs(bin, flavor) {
  const key = bin + '\0' + flavor;
  if (tarFlagCache.has(key)) return tarFlagCache.get(key);
  const format = flavor === 'gnu' ? ['--format=posix'] : ['--format', 'pax'];
  const out = [];
  for (const f of ['--no-xattrs', '--no-acls', '--no-fflags']) {
    const r = spawnSync(bin, [f, '-cf', '-', ...format, '-T', '/dev/null'], { encoding: 'utf8' });
    if (r.status === 0) out.push(f);
  }
  tarFlagCache.set(key, out);
  return out;
}

function gnuTarArgs(stage, parent, bin) {
  const flags = bin ? tarFlagArgs(bin, 'gnu') : [];
  return ['-cf', '-', '--format=posix', '--pax-option=delete=atime,delete=ctime', '--numeric-owner', '--hard-dereference',
    ...flags, '--no-recursion', '--null', '-C', stage, 'manifest.json', '-C', parent, '-T', path.join(stage, 'files.list')];
}

function bsdTarTreeArgs(parent, listPath, bin) {
  const flags = bin ? tarFlagArgs(bin, 'bsd') : [];
  return ['-cf', '-', '--format', 'pax', '--numeric-owner', ...flags, '--no-recursion', '--null',
    '--files-from', listPath, '-C', parent];
}

/**
 * bsdtar has no --hard-dereference: if two names share an inode it emits a
 * hardlink (type 1) for the second, which compareToManifest rejects (the
 * walk records both as files, matching GNU --hard-dereference). Split so
 * each bsdtar invocation sees at most one name per inode; a lone name is
 * packed as a regular file.
 */
function bsdTarNameBatches(rootName, entries) {
  const main = [rootName];
  const extras = [];
  const seen = new Set();
  for (const e of entries) {
    const p = rootName + '/' + e.path;
    if (e.type === 'file' && e.ino != null && seen.has(String(e.ino))) extras.push({ path: p, ino: String(e.ino) });
    else {
      if (e.type === 'file' && e.ino != null) seen.add(String(e.ino));
      main.push(p);
    }
  }
  const batches = [];
  for (const x of extras) {
    let b = batches.find(batch => !batch.inos.has(x.ino));
    if (!b) { b = { inos: new Set(), paths: [] }; batches.push(b); }
    b.inos.add(x.ino);
    b.paths.push(x.path);
  }
  return { main, extraBatches: batches.map(b => b.paths) };
}

function isTarZeroBlock(buf, off = 0) {
  if (off + 512 > buf.length) return false;
  for (let i = 0; i < 512; i++) if (buf[off + i] !== 0) return false;
  return true;
}

/** POSIX tar checksum: sum of every header byte, with the checksum field as spaces. */
function tarHeaderChecksumOk(hdr) {
  if (!hdr || hdr.length < 512) return false;
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += (i >= 148 && i < 156) ? 32 : hdr[i];
  const raw = hdr.subarray(148, 156).toString('ascii').replace(/\0/g, ' ').trim();
  const chk = parseInt(raw, 8);
  return Number.isFinite(chk) && chk === sum;
}

/**
 * Byte length of one tar entry (header plus padded payload), or 0 for an
 * end-of-archive zero block, or -1 if the header is not usable.
 */
function tarEntrySpan(hdr) {
  if (!hdr || hdr.length < 512) return -1;
  if (isTarZeroBlock(hdr)) return 0;
  if (!tarHeaderChecksumOk(hdr)) return -1;
  const raw = hdr.subarray(124, 136);
  if (raw[0] & 0x80) return -1; // base-256 size is not used in this pipeline
  const s = raw.toString('ascii').replace(/\0/g, ' ').trim();
  const size = s ? parseInt(s, 8) : 0;
  if (!Number.isFinite(size) || size < 0) return -1;
  return 512 + Math.ceil(size / 512) * 512;
}

/**
 * Strip end-of-archive zero blocks (and bsdtar's extra blocking padding)
 * from a complete tar, keeping a last-file payload that is itself zeros.
 * Walks headers and uses each entry's size so a 512-byte all-zero data
 * block is not treated as EOF.
 */
function stripTarEof(buf) {
  const b = Buffer.from(buf);
  let off = 0;
  while (off + 512 <= b.length) {
    const span = tarEntrySpan(b.subarray(off, off + 512));
    if (span === 0) break; // start of EOF / blocking padding
    if (span < 0 || off + span > b.length) return b; // cannot safely trim
    off += span;
  }
  return b.subarray(0, off);
}

/**
 * Streaming counterpart of stripTarEof. Payload bytes (including a final
 * all-zero block) are forwarded as the header's size requires. Only
 * zero blocks after a complete entry are held and dropped on flush, so
 * bsdtar's 10 KiB end padding can be removed when joining batches.
 */
class OmitTarEof extends Transform {
  constructor() { super(); this.buf = Buffer.alloc(0); this.need = 0; this.ended = false; }
  _emit(next) {
    if (this.ended) return;
    if (this.need === 0 && next.length >= 512 && isTarZeroBlock(next)) {
      this.ended = true; // rest is EOF / padding
      this.buf = Buffer.alloc(0);
      return;
    }
    this.push(next);
  }
  _consume() {
    for (;;) {
      if (this.need > 0) {
        if (!this.buf.length) return;
        const n = Math.min(this.need, this.buf.length);
        this._emit(this.buf.subarray(0, n));
        this.buf = this.buf.subarray(n);
        this.need -= n;
        if (this.ended) { this.buf = Buffer.alloc(0); return; }
        continue;
      }
      if (this.buf.length < 512) return;
      if (isTarZeroBlock(this.buf)) { this.ended = true; this.buf = Buffer.alloc(0); return; }
      const span = tarEntrySpan(this.buf.subarray(0, 512));
      if (span < 0) { // unreadable header: pass through the rest, do not guess at EOF
        this._emit(this.buf); this.buf = Buffer.alloc(0); this.need = 0; return;
      }
      this._emit(this.buf.subarray(0, 512));
      this.buf = this.buf.subarray(512);
      this.need = span - 512;
    }
  }
  _transform(chunk, enc, cb) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : Buffer.from(chunk);
    try { this._consume(); cb(); } catch (err) { cb(err); }
  }
  _flush(cb) {
    try {
      this._consume();
      if (this.buf.length) {
        // leftover after a truncated entry: do not invent an EOF cut
        if (!this.ended) this.push(this.buf);
        this.buf = Buffer.alloc(0);
      }
      cb();
    } catch (err) { cb(err); }
  }
}

function pipeOmittedTar(proc, dest) {
  return new Promise((resolve, reject) => {
    const om = new OmitTarEof();
    let code = null, ended = false, failed = false;
    const fail = (e) => { if (failed) return; failed = true; try { proc.kill('SIGKILL'); } catch {} reject(e); };
    const check = () => {
      if (failed || code == null || !ended) return;
      if (code === 0) resolve();
      else fail(new Error('bsdtar failed (exit ' + code + '): ' + String(proc.errText || '').trim().slice(0, 300)));
    };
    proc.stdout.pipe(om);
    om.on('data', (c) => { if (!dest.write(c)) { om.pause(); dest.once('drain', () => om.resume()); } });
    om.on('error', fail);
    om.on('end', () => { ended = true; check(); });
    proc.on('error', fail);
    proc.on('close', (c) => { code = c; check(); });
  });
}

function streamTarZst({ stage, parent, rootName, level, uploader, tar, extraLists = [] }) {
  const tool = tar || resolveTar();
  return new Promise((resolve, reject) => {
    const procs = []; let settled = false;
    const fail = (err) => {
      if (settled) return; settled = true;
      for (const p of procs) { try { p.kill('SIGKILL'); } catch {} }
      reject(err);
    };
    const mk = (cmd, args, stdio) => {
      const p = spawn(cmd, args, { stdio }); procs.push(p); liveProcs.add(p); p.on('close', () => liveProcs.delete(p));
      p.errText = ''; if (p.stderr) p.stderr.on('data', d => { if (p.errText.length < 2000) p.errText += d; });
      if (p.stdin) p.stdin.on('error', () => {});
      p.on('error', fail);
      return p;
    };
    const zstd = mk('zstd', ['-q', '-T0', `-${level}`, '-c'], ['pipe', 'pipe', 'pipe']);
    const vz = mk('zstd', ['-q', '-dc'], ['pipe', 'pipe', 'pipe']);
    const reader = new TarReader();
    const pending = new Set(['tar', 'zstd', 'vz', 'upload', 'reader']);
    const done = (n) => {
      pending.delete(n);
      if (!pending.size && !settled) {
        settled = true;
        resolve({ size: uploader.total, sha256: uploader.hash.digest('hex'), totalChunks: uploader.index, entries: reader.entries, readerErrors: reader.errors });
      }
    };
    const exit = (p, n, what) => p.on('close', c => (c === 0 ? done(n) : fail(new Error(`${what} failed (exit ${c}): ${p.errText.trim().slice(0, 300)}`))));
    exit(zstd, 'zstd', 'zstd'); exit(vz, 'vz', 'zstd verify');
    zstd.stdout.pipe(uploader);
    zstd.stdout.pipe(vz.stdin);
    vz.stdout.pipe(reader);
    uploader.on('finish', () => done('upload')); uploader.on('error', fail);
    reader.on('finish', () => done('reader')); reader.on('error', fail);

    if (tool.flavor === 'gnu') {
      const tarProc = mk(tool.bin, gnuTarArgs(stage, parent, tool.bin), ['ignore', 'pipe', 'pipe']);
      exit(tarProc, 'tar', 'tar');
      tarProc.stdout.pipe(zstd.stdin);
    } else {
      // bsdtar cannot do GNU's two -C + --files-from in one process reliably.
      // Prefix: manifest.json, then any hard-link names packed alone as regular
      // files (see bsdTarNameBatches). Stream those into the same zstd pipe,
      // then append the tree tar (which carries the end marker).
      const meta = tarFlagArgs(tool.bin, 'bsd');
      const man = spawnSync(tool.bin, ['-cf', '-', '--format', 'pax', '--numeric-owner', ...meta, '-C', stage, 'manifest.json'], { maxBuffer: 4 * 1024 * 1024 });
      if (man.status !== 0) return fail(new Error('bsdtar manifest failed: ' + String(man.stderr || '').slice(0, 300)));
      const prefix = stripTarEof(man.stdout || Buffer.alloc(0));
      if (!prefix.length) return fail(new Error('bsdtar manifest produced an empty archive'));
      const combined = new PassThrough();
      combined.pipe(zstd.stdin);
      combined.write(prefix);
      (async () => {
        for (const listPath of extraLists) {
          const extra = mk(tool.bin, bsdTarTreeArgs(parent, listPath, tool.bin), ['ignore', 'pipe', 'pipe']);
          await pipeOmittedTar(extra, combined);
        }
        const tree = mk(tool.bin, bsdTarTreeArgs(parent, path.join(stage, 'files.list'), tool.bin), ['ignore', 'pipe', 'pipe']);
        exit(tree, 'tar', 'tar');
        tree.stdout.pipe(combined);
      })().catch(fail);
    }
  });
}

/**
 * Scan, build the manifest, then stream the folder to the server and commit.
 * Resume is NOT supported: an interrupted push is aborted and starts over, so
 * what gets archived is always what was scanned a moment earlier.
 * Returns { status: 'committed' | 'blocked' | 'dry-run', ... }.
 */
async function pushFolder({ folder, client, opts = {}, log = () => {}, hooks = {}, sleep }) {
  requireTools();
  const { real, parent, name } = await resolveRootFolder(folder, { home: opts.home });
  const workBase = path.resolve(opts.workDir || os.tmpdir());
  if ((workBase + path.sep).startsWith(real + path.sep)) throw new Error('--work-dir must be outside the folder being archived');
  const stage = await fsp.mkdtemp(path.join(workBase, 'oc-archive-')); // mode 0700
  let upload = null;
  const sigs = ['SIGINT', 'SIGTERM'];
  const onSignal = (sig) => {
    killLiveProcs();
    const up = upload; upload = null;
    const cleanup = (async () => {
      if (up) { try { await client.abort(up.uploadId); } catch {} }
      try { await fsp.rm(stage, { recursive: true, force: true }); } catch {}
    })();
    Promise.race([cleanup, new Promise(r => setTimeout(r, 5000))]).finally(() => {
      log(`Interrupted (${sig}): the upload was aborted and the temp files were removed. Nothing was committed.`);
      process.exit(sig === 'SIGINT' ? 130 : 143);
    });
  };
  if (opts.handleSignals) for (const sg of sigs) process.on(sg, onSignal);
  try {
    log(`Scanning ${real} ...`);
    const inv = await scan.inventory(real, {
      maxScanBytes: opts.maxScanBytes, useGitleaks: !opts.noGitleaks,
      exclude: opts.exclude, noDefaultExcludes: !!opts.noDefaultExcludes,
    });
    const excludePatterns = (inv.excludes && inv.excludes.patterns) || [];
    const compiledExcludes = excludePatterns.length ? scan.resolveExcludes({ exclude: excludePatterns, noDefaultExcludes: true }) : [];
    if (inv.excludes && inv.excludes.stats) {
      const files = inv.excludes.stats.reduce((n, x) => n + (Number(x.files) || 0), 0);
      const bytes = inv.excludes.stats.reduce((n, x) => n + (Number(x.bytes) || 0), 0);
      log(`Excluding ${inv.excludes.patterns.length} pattern(s): ${files} file(s), ${bytes} byte(s) omitted from the archive and the scan.`);
    }
    const { findings } = inv;
    const digest = scan.findingsDigest(findings);
    let scanClaim = { status: 'passed', tool: inv.tool, findings: 0 };
    if (findings.length) {
      const hard = findings.filter(f => scan.isNonOverridable(f.rule));
      log(`Scan (${inv.tool}) found ${findings.length} finding(s). Matched values are never shown.${hard.length ? '' : ` Digest ${digest}:`}`);
      for (const f of findings.slice(0, 200)) log(`  ${f.rule}  ${f.file}${f.line ? ':' + f.line : ''}${scan.isNonOverridable(f.rule) ? '  (cannot be overridden)' : ''}`);
      if (findings.length > 200) log(`  ...and ${findings.length - 200} more`);
      const ov = opts.allowSecrets ? scan.checkOverride(findings, { digest: opts.allowSecrets, reason: opts.allowReason }) : null;
      if (!ov || !ov.ok) {
        if (ov) log(ov.error);
        else if (hard.length) log(`Blocked. ${hard.length} finding(s) can never be overridden (private keys, unreadable or special files, files that changed during the scan, or a gitleaks ignore file that could not be isolated). Fix or move them and run the push again.`);
        else log(`Blocked. Fix or move these files, or review them and re-run with --allow-secrets ${digest} --allow-reason "<why>".`);
        return { status: 'blocked', findings, digest, error: ov ? ov.error : null };
      }
      log(`Override accepted (${ov.count} finding(s), digest ${ov.digest}); the reason is recorded in the index note.`);
      scanClaim = { status: 'overridden', tool: inv.tool, findings: ov.count, digest: ov.digest, reason: ov.reason };
    } else log(`Scan (${inv.tool}): no findings in ${inv.entries.length} entries.`);

    const manifest = manifestFromEntries(name, inv.entries, { sourcePath: real, excludes: inv.excludes });
    const manifestBuf = Buffer.from(JSON.stringify(manifest));
    const maxBytes = estimateMaxBytes(inv.entries, manifestBuf.length);
    if (opts.dryRun) return { status: 'dry-run', entries: inv.entries.length, digest, maxBytes };

    if (hooks.afterScan) await hooks.afterScan({ real, entries: inv.entries });
    await fsp.writeFile(path.join(stage, 'manifest.json'), manifestBuf, { mode: 0o600 });
    const tool = resolveTar();
    const extraLists = [];
    if (tool.flavor === 'bsd') {
      const split = bsdTarNameBatches(name, inv.entries);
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

    upload = await client.init({
      name, maxBytes, sourceHost: manifest.sourceHost, sourcePath: real, secretScan: scanClaim,
    });
    await client.putManifest(upload.uploadId, manifestBuf);
    log(`Streaming ${inv.entries.length} entries (upper bound ${(maxBytes / MB).toFixed(1)} MB, nothing staged on disk)...`);
    let lastPct = -1;
    const uploader = new ChunkUploader({
      client, uploadId: upload.uploadId, chunkSize: upload.chunkSize, sleep,
      onProgress: (n) => { if (n % 10 === 0 && n !== lastPct) { lastPct = n; log(`  uploaded ${n} chunks`); } },
    });
    const res = await streamTarZst({ stage, parent, rootName: name, level: Number(opts.level) || 3, uploader, tar: tool, extraLists });

    const cmp = compareToManifest(res.entries, manifest, { readerErrors: res.readerErrors });
    if (!cmp.ok) throw new Error(`the stream does not match the manifest (${cmp.problemCount} problem(s)), e.g. ${cmp.problems.slice(0, 3).join('; ')}`);
    const moved = await rewalkProblems(real, inv.entries, { excludes: compiledExcludes });
    if (moved.length) throw new Error(`the folder changed while it was being archived (${moved.length}), e.g. ${moved.slice(0, 3).join('; ')}; nothing was committed, run the push again`);
    if (hooks.beforeCommit) await hooks.beforeCommit();

    const out = await client.commit(upload.uploadId, { size: res.size, sha256: res.sha256, totalChunks: res.totalChunks });
    const rec = out.archive;
    upload = null; // committed: nothing to abort
    if (!rec || rec.sha256 !== res.sha256 || rec.size !== res.size || rec.verified !== true) {
      throw new Error('server did not confirm the archive sha256; local folder kept');
    }
    log(`Committed ${rec.id} (server re-hashed the whole file: sha256 matches).`);
    if (rec.notePath) log(`Brain index note: ${rec.notePath}`);
    const result = { status: 'committed', id: rec.id, size: rec.size, sha256: rec.sha256, notePath: rec.notePath || null, deleted: false };

    if (opts.deleteLocal) {
      const again = (await client.get(rec.id)).archive;
      if (!again || again.sha256 !== res.sha256 || again.size !== res.size) {
        log('Server record did not match on re-check; local folder kept.'); result.deleteRefused = 'server-mismatch'; return result;
      }
      // Fresh re-download, streamed (no disk): sha256 + size vs the record, zstd decode (the
      // equivalent of zstd -t) and the tar listing vs the manifest we built from the folder.
      log('Re-downloading the archive to verify it before deleting anything ...');
      try {
        const v = await verifyRemoteArchive(client, again, manifest);
        if (!v.ok) { log(`Local folder kept: the downloaded archive failed verification (${v.problem}).`); result.deleteRefused = 'download-verify-failed'; return result; }
        log(`Download verified: sha256, zstd decode and ${v.entries} tar entries match the manifest.`);
      } catch (err) {
        log(`Local folder kept: could not verify the download (${String(err.message).slice(0, 200)}).`); result.deleteRefused = 'download-verify-failed'; return result;
      }
      const after = await resolveRootFolder(folder, { home: opts.home });
      const problems = after.real === real ? await folderProblems(real, inv.entries, { excludes: compiledExcludes }) : ['folder path now resolves elsewhere'];
      if (problems.length) {
        log(`Local folder kept: it no longer matches what was archived (${problems.slice(0, 3).join('; ')}).`);
        result.deleteRefused = 'folder-changed'; return result;
      }
      const leftover = await existingExcludedPaths(real, compiledExcludes);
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
  } catch (err) {
    if (upload) { try { await client.abort(upload.uploadId); } catch {} }
    throw err;
  } finally {
    if (opts.handleSignals) for (const sg of sigs) process.off(sg, onSignal);
    await fsp.rm(stage, { recursive: true, force: true });
  }
}

// ── Restore ───────────────────────────────────────────────────────────────

function runTarListing(file) {
  return new Promise((resolve, reject) => {
    const z = spawn('zstd', ['-q', '-dc', file], { stdio: ['ignore', 'pipe', 'pipe'] });
    const reader = new TarReader(); let err = ''; let zOk = null; let rOk = false; let dead = false;
    const fail = (e) => { if (dead) return; dead = true; try { z.kill('SIGKILL'); } catch {} reject(e); };
    z.stderr.on('data', d => { if (err.length < 2000) err += d; });
    z.on('error', fail); reader.on('error', fail);
    const check = () => { if (zOk !== null && rOk && !dead) { dead = true; zOk === 0 ? resolve({ entries: reader.entries, readerErrors: reader.errors }) : reject(new Error('zstd -dc failed: ' + err.trim().slice(0, 300))); } };
    z.on('close', c => { zOk = c; check(); });
    reader.on('finish', () => { rOk = true; check(); });
    z.stdout.pipe(reader);
  });
}

function extractTarZst(file, dest) {
  return new Promise((resolve, reject) => {
    const tool = resolveTar();
    const flags = tarFlagArgs(tool.bin, tool.flavor);
    const z = spawn('zstd', ['-q', '-dc', file], { stdio: ['ignore', 'pipe', 'pipe'] });
    const t = spawn(tool.bin, ['-xf', '-', '--no-same-owner', '--no-same-permissions', ...flags, '-C', dest], { stdio: ['pipe', 'ignore', 'pipe'] });
    let err = ''; let n = 0; let dead = false;
    const fail = (e) => { if (dead) return; dead = true; z.kill('SIGKILL'); t.kill('SIGKILL'); reject(e); };
    z.stderr.on('data', d => { if (err.length < 2000) err += d; }); t.stderr.on('data', d => { if (err.length < 2000) err += d; });
    t.stdin.on('error', () => {});
    // GNU tar may exit after the end-of-archive blocks, before trailing
    // padding is written. Bytes after that are ignored; tar's exit code wins.
    let closed = false; let pending = null;
    const release = () => { if (pending) { const p = pending; pending = null; p(); } };
    t.on('close', () => { closed = true; release(); });
    const sink = new Writable({
      write(c, e, cb) {
        if (closed) return cb();
        if (t.stdin.write(c)) return cb();
        pending = cb; t.stdin.once('drain', release);
      },
      final(cb) { if (!closed) t.stdin.end(); cb(); },
    });
    z.stdout.pipe(sink);
    z.on('error', fail); t.on('error', fail);
    const done = (what) => (c) => { if (c !== 0) return fail(new Error(what + ' failed: ' + err.trim().slice(0, 300))); if (++n === 2 && !dead) resolve(); };
    z.on('close', done('zstd')); t.on('close', done('tar'));
  });
}

async function verifyAgainstManifest(dir, manifest) {
  const bad = []; let checked = 0;
  for (const f of manifest.files) {
    if ((f.type || 'file') !== 'file') continue;
    checked += 1;
    try {
      const h = await scan.hashFileStream(path.join(dir, f.path));
      if (h.size !== Number(f.size) || h.sha256 !== f.sha256) bad.push(f.path);
    } catch { bad.push(f.path); }
  }
  return { checked, bad };
}

/** Stream a download to `outFile`, hashing it. Throws on a short read or sha mismatch. */
async function downloadVerified(client, id, outFile, expectedSha) {
  const res = await client.download(id);
  if (!res.ok) throw new Error(`download ${id} -> ${res.status}`);
  const headerSha = String(res.headers.get('x-archive-sha256') || '');
  const want = expectedSha || headerSha;
  if (expectedSha && headerSha && headerSha !== expectedSha) throw new Error('server sha256 header does not match the archive record');
  const h = crypto.createHash('sha256');
  const out = fs.createWriteStream(outFile, { mode: 0o600 });
  let size = 0;
  await pipeline(Readable.fromWeb(res.body), new Transform({
    transform(chunk, enc, cb) { h.update(chunk); size += chunk.length; cb(null, chunk); },
  }), out);
  const len = Number(res.headers.get('content-length') || 0);
  const sha = h.digest('hex');
  if (len && size !== len) throw new Error(`short download: ${size} of ${len} bytes`);
  if (sha !== want) throw new Error('downloaded archive failed its sha256 check');
  return { size, sha256: sha };
}

/**
 * Download an archive a second time and verify it without writing it to disk:
 * the bytes are hashed, decoded by `zstd -dc` (a failed decode is a failed
 * zstd -t) and listed by the tar reader, then compared with `manifest`.
 * Returns { ok, problem?, entries }.
 */
async function verifyRemoteArchive(client, rec, manifest) {
  const res = await client.download(rec.id);
  if (!res.ok) return { ok: false, problem: `download -> ${res.status}` };
  const headerSha = String(res.headers.get('x-archive-sha256') || '');
  if (headerSha && headerSha !== rec.sha256) return { ok: false, problem: 'server sha256 header does not match the record' };
  const len = Number(res.headers.get('content-length') || 0);
  const h = crypto.createHash('sha256'); let size = 0;
  const z = spawn('zstd', ['-q', '-dc'], { stdio: ['pipe', 'pipe', 'pipe'] });
  liveProcs.add(z); z.on('close', () => liveProcs.delete(z));
  const reader = new TarReader();
  let zerr = ''; z.stderr.on('data', d => { if (zerr.length < 2000) zerr += d; });
  z.stdin.on('error', () => {});
  const zDone = new Promise((resolve) => { z.on('close', c => resolve(c)); z.on('error', () => resolve(-1)); });
  const rDone = new Promise((resolve) => { reader.on('finish', () => resolve(null)); reader.on('error', e => resolve(e)); });
  z.stdout.pipe(reader);
  let netErr = null;
  try {
    await pipeline(Readable.fromWeb(res.body), new Transform({ transform(chunk, enc, cb) { h.update(chunk); size += chunk.length; cb(null, chunk); } }), z.stdin);
  } catch (e) { netErr = e; try { z.kill('SIGKILL'); } catch {} }
  const zc = await zDone; const rerr = await rDone;
  if (netErr) return { ok: false, problem: 'download failed: ' + String(netErr.message).slice(0, 120) };
  if (len && size !== len) return { ok: false, problem: `short download: ${size} of ${len} bytes` };
  if (h.digest('hex') !== rec.sha256 || (rec.size != null && size !== rec.size)) return { ok: false, problem: 'sha256 or size does not match the record' };
  if (zc !== 0) return { ok: false, problem: 'zstd decode failed: ' + zerr.trim().slice(0, 120) };
  if (rerr) return { ok: false, problem: 'tar read failed: ' + String(rerr.message).slice(0, 120) };
  const cmp = compareToManifest(reader.entries, manifest, { readerErrors: reader.errors });
  if (!cmp.ok) return { ok: false, problem: `contents do not match the manifest, e.g. ${cmp.problems.slice(0, 2).join('; ')}` };
  return { ok: true, entries: reader.entries.size };
}

function checkManifestShape(m) {
  if (!m || !Array.isArray(m.files)) throw new Error('server manifest is malformed');
  if (!isSafeRoot(m.root)) throw new Error('refusing to restore: the manifest root is not a single safe path segment');
  for (const f of m.files) if (!isSafeRelPath(f.path)) throw new Error('refusing to restore: the manifest has an unsafe path');
}

/**
 * Download, verify (sha256, zstd decode, tar listing vs manifest), extract
 * into a private temp folder under dest, verify every file, then move the
 * folder into place. Nothing in dest is touched until all checks pass.
 */
async function restoreArchive({ client, id, dest, noExtract = false, force = false, verifyFiles = true, log = () => {} }) {
  const rec = (await client.get(id)).archive;
  const manifest = noExtract ? null : await client.manifest(id);
  if (manifest) checkManifestShape(manifest);
  const destDir = path.resolve(dest || '.');
  await fsp.mkdir(destDir, { recursive: true });
  const work = await fsp.mkdtemp(path.join(destDir, '.overclaw-restore-'));
  try {
    const file = path.join(work, `${rec.id}.tar.zst`);
    log(`Downloading ${rec.id} ...`);
    await downloadVerified(client, rec.id, file, rec.sha256);
    log(`Downloaded and verified sha256 ${rec.sha256}`);
    if (noExtract) {
      const final = path.join(destDir, `${rec.id}.tar.zst`);
      if (fs.existsSync(final)) throw new Error(`${final} already exists`);
      await fsp.rename(file, final);
      return { file: final };
    }
    requireTools();
    const listing = await runTarListing(file);
    const cmp = compareToManifest(listing.entries, manifest, { readerErrors: listing.readerErrors });
    if (!cmp.ok) throw new Error(`refusing to extract: the archive does not match its manifest (${cmp.problemCount} problem(s)), e.g. ${cmp.problems.slice(0, 3).join('; ')}`);
    log('Archive decodes cleanly and its contents match the manifest.');
    const xdir = path.join(work, 'x'); await fsp.mkdir(xdir, { mode: 0o700 });
    await extractTarZst(file, xdir);
    const extracted = path.join(xdir, manifest.root);
    if (verifyFiles) {
      const v = await verifyAgainstManifest(extracted, manifest);
      if (v.bad.length) throw new Error(`${v.bad.length} extracted file(s) do not match the manifest, e.g. ${v.bad.slice(0, 5).join(', ')}`);
      log(`Verified ${v.checked} files against the manifest.`);
    }
    const target = path.join(destDir, manifest.root);
    if (fs.existsSync(target) || (await fsp.lstat(target).catch(() => null))) {
      if (!force) throw new Error(`${target} already exists; pass --force (moves it aside) or pick another dest`);
      await fsp.rename(target, `${target}.old-${Date.now()}`);
    }
    await fsp.rename(extracted, target);
    return { target };
  } finally {
    await fsp.rm(work, { recursive: true, force: true });
  }
}

module.exports = {
  // scan (re-exported)
  NAME_RULES: scan.NAME_RULES, CONTENT_RULES: scan.CONTENT_RULES, scanName: scan.scanName, scanText: scan.scanText,
  haveCommand: scan.haveCommand, hashFile: async (f) => (await scan.hashFileStream(f)).sha256,
  // client
  readToken, ArchiveClient, ChunkUploader, streamTarZst,
  resolveRootFolder, estimateMaxBytes, manifestFromEntries, rewalkProblems, folderProblems, existingExcludedPaths,
  pushFolder, restoreArchive, downloadVerified, verifyRemoteArchive, verifyAgainstManifest, runTarListing, extractTarZst,
  resolveTar, haveTar, tarFlagArgs, bsdTarNameBatches, stripTarEof, OmitTarEof,
  checkManifestShape, requireTools, haveGnuTar,
};
