'use strict';
/**
 * Client side of the Brain Archive (used by scripts/overclaw-archive).
 * Node built-ins only, so it runs on any agent host with Node 18+.
 * External tools: `tar` and `zstd` (required), `gitleaks` (optional).
 *
 * Never prints secrets: the token is read from a file or env and only ever
 * placed in the Authorization header; secret-scan findings report the file,
 * line and rule, never the matched text.
 */
const crypto = require('crypto');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const MB = 1024 * 1024;

// ── Secret scan ───────────────────────────────────────────────────────────

/** File names that usually hold credentials. Matched against the base name or the relative path. */
const NAME_RULES = [
  { id: 'dotenv', re: /(^|\/)\.env(\.[^/]*)?$/i, allow: /\.env\.(example|sample|template|dist)$/i },
  { id: 'private-key-file', re: /(^|\/)(id_rsa|id_dsa|id_ecdsa|id_ed25519)(\.[^/]*)?$/i, allow: /\.pub$/i },
  { id: 'key-material', re: /\.(pem|key|p12|pfx|jks|keystore|ppk|asc|gpg|kdbx|ovpn)$/i },
  { id: 'cloud-credentials', re: /(^|\/)(\.aws\/credentials|\.docker\/config\.json|\.kube\/config|gcloud\/(credentials\.db|access_tokens\.db|application_default_credentials\.json|legacy_credentials\/.*))$/i },
  { id: 'service-account-json', re: /(service[-_]?account|credentials?|client_secret)[^/]*\.json$/i },
  { id: 'netrc-npmrc-pgpass', re: /(^|\/)(\.netrc|_netrc|\.npmrc|\.pypirc|\.pgpass|\.git-credentials|\.htpasswd)$/i },
  { id: 'token-file', re: /[._-](token|tokens|secret|secrets)$/i },
  { id: 'ssh-dir', re: /(^|\/)\.ssh\/[^/]+$/i, allow: /(\.pub|known_hosts|config)$/i },
  { id: 'terraform-state', re: /\.tfstate(\.backup)?$/i },
];

/** Content patterns. Only the rule id and line number are ever reported. */
const CONTENT_RULES = [
  { id: 'private-key-block', re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----/ },
  { id: 'aws-access-key-id', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { id: 'github-token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\b/ },
  { id: 'gitlab-token', re: /\bglpat-[A-Za-z0-9_-]{20,}\b/ },
  { id: 'slack-token', re: /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/ },
  { id: 'slack-webhook', re: /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/]{20,}/ },
  { id: 'google-api-key', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { id: 'google-oauth-secret', re: /\bGOCSPX-[A-Za-z0-9_-]{20,}\b/ },
  { id: 'gcp-service-account', re: /"type"\s*:\s*"service_account"/ },
  { id: 'stripe-secret-key', re: /\b(?:sk|rk)_live_[0-9A-Za-z]{20,}\b/ },
  { id: 'openai-key', re: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{32,}\b/ },
  { id: 'anthropic-key', re: /\bsk-ant-[A-Za-z0-9_-]{32,}\b/ },
  { id: 'xai-key', re: /\bxai-[A-Za-z0-9]{40,}\b/ },
  { id: 'twilio-key', re: /\bSK[0-9a-f]{32}\b/ },
  { id: 'sendgrid-key', re: /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}\b/ },
  { id: 'resend-key', re: /\bre_[A-Za-z0-9]{8}_[A-Za-z0-9]{20,}\b/ },
  { id: 'npm-token', re: /\bnpm_[A-Za-z0-9]{36}\b/ },
  { id: 'jwt', re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
  { id: 'url-with-password', re: /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s:/@]{1,64}:[^\s:/@]{3,}@[^\s/]+/i },
  { id: 'generic-secret-assignment', re: /(?:password|passwd|secret|api[_-]?key|access[_-]?key|auth[_-]?token|access[_-]?token|client[_-]?secret)[A-Za-z0-9_-]*["']?\s*[:=]\s*["'][^"'\s]{12,}["']/i },
];

const SCAN_MAX_FILE_BYTES = 2 * MB;

function looksBinary(buf) {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

function scanName(rel) {
  const out = [];
  for (const r of NAME_RULES) {
    if (r.re.test(rel) && !(r.allow && r.allow.test(rel))) out.push({ file: rel, line: 0, rule: 'name:' + r.id });
  }
  return out;
}

function scanText(rel, text) {
  const out = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.length > 20000) continue;
    for (const r of CONTENT_RULES) if (r.re.test(line)) out.push({ file: rel, line: i + 1, rule: r.id });
  }
  return out;
}

/** Walk a folder without following symlinks. Yields { rel, abs, stat, type }. */
async function* walk(root, rel = '') {
  const dir = path.join(root, rel);
  const entries = await fsp.readdir(dir, { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const e of entries) {
    const r = rel ? rel + '/' + e.name : e.name;
    const abs = path.join(root, r);
    const st = await fsp.lstat(abs);
    if (st.isSymbolicLink()) { yield { rel: r, abs, stat: st, type: 'symlink' }; continue; }
    if (st.isDirectory()) { yield { rel: r, abs, stat: st, type: 'dir' }; yield* walk(root, r); continue; }
    if (st.isFile()) yield { rel: r, abs, stat: st, type: 'file' };
  }
}

async function builtinScan(folder) {
  const findings = [];
  let files = 0;
  for await (const e of walk(folder)) {
    if (e.type === 'dir') continue;
    findings.push(...scanName(e.rel));
    if (e.type !== 'file') continue;
    files += 1;
    if (e.stat.size === 0 || e.stat.size > SCAN_MAX_FILE_BYTES) continue;
    let buf;
    try { buf = await fsp.readFile(e.abs); } catch { continue; }
    if (looksBinary(buf)) continue;
    findings.push(...scanText(e.rel, buf.toString('utf8')));
  }
  return { tool: 'builtin', files, findings };
}

function haveCommand(cmd, args = ['--version']) {
  try { return spawnSync(cmd, args, { stdio: 'ignore' }).status === 0; } catch { return false; }
}

/** gitleaks 8.x, redacted, no git history. Findings keep file/line/rule only. */
function gitleaksScan(folder) {
  const report = path.join(os.tmpdir(), `oc-archive-gitleaks-${process.pid}-${Date.now()}.json`);
  const common = ['--no-banner', '--redact', '--exit-code', '0', '--report-format', 'json', '--report-path', report];
  let r = spawnSync('gitleaks', ['dir', folder, ...common], { stdio: ['ignore', 'ignore', 'pipe'] });
  if (r.status !== 0) r = spawnSync('gitleaks', ['detect', '--no-git', '--source', folder, ...common], { stdio: ['ignore', 'ignore', 'pipe'] });
  if (r.status !== 0) { try { fs.unlinkSync(report); } catch {} return null; }
  let items = [];
  try { items = JSON.parse(fs.readFileSync(report, 'utf8')) || []; } catch { items = []; }
  try { fs.unlinkSync(report); } catch {}
  const findings = items.map(i => ({
    file: path.relative(folder, path.resolve(folder, String(i.File || i.file || ''))) || String(i.File || ''),
    line: Number(i.StartLine || 0), rule: 'gitleaks:' + String(i.RuleID || 'unknown'),
  }));
  return { tool: 'gitleaks', findings };
}

/**
 * Built-in name and content rules always run. When gitleaks is installed its
 * findings are added on top (union, not either/or), so a gap in one is
 * covered by the other. Returns { tool, files, findings[] }.
 */
async function secretScan(folder, { useGitleaks = true } = {}) {
  const builtin = await builtinScan(folder);
  if (useGitleaks && haveCommand('gitleaks', ['version'])) {
    const gl = gitleaksScan(folder);
    if (gl) return { tool: 'gitleaks+builtin', files: builtin.files, findings: dedupe([...builtin.findings, ...gl.findings]) };
    return { tool: 'builtin (gitleaks failed)', files: builtin.files, findings: dedupe(builtin.findings) };
  }
  return { tool: builtin.tool, files: builtin.files, findings: dedupe(builtin.findings) };
}

function dedupe(list) {
  const seen = new Set();
  return list.filter(f => { const k = f.file + ':' + f.line + ':' + f.rule; if (seen.has(k)) return false; seen.add(k); return true; });
}

// ── Manifest and tarball ──────────────────────────────────────────────────

async function hashFile(file) {
  const h = crypto.createHash('sha256');
  await new Promise((resolve, reject) => {
    fs.createReadStream(file, { highWaterMark: MB }).on('data', d => h.update(d)).on('error', reject).on('end', resolve);
  });
  return h.digest('hex');
}

async function buildManifest(folder, { sourceHost = os.hostname() } = {}) {
  const abs = path.resolve(folder);
  const files = [];
  for await (const e of walk(abs)) {
    if (e.type === 'dir') continue;
    if (e.type === 'symlink') {
      let target = '';
      try { target = await fsp.readlink(e.abs); } catch {}
      files.push({ path: e.rel, type: 'symlink', size: 0, target });
      continue;
    }
    files.push({ path: e.rel, type: 'file', size: e.stat.size, mode: (e.stat.mode & 0o7777).toString(8), mtime: e.stat.mtime.toISOString(), sha256: await hashFile(e.abs) });
  }
  return { version: 1, root: path.basename(abs), sourceHost, sourcePath: abs, createdAt: new Date().toISOString(), files };
}

/**
 * tar (manifest.json first, then the folder) | zstd -> outFile, hashing as it
 * writes. Returns { size, sha256 }.
 */
async function buildTarZst(folder, manifest, outFile, { level = 3 } = {}) {
  const abs = path.resolve(folder);
  const stage = await fsp.mkdtemp(path.join(os.tmpdir(), 'oc-archive-'));
  const mfile = path.join(stage, 'manifest.json');
  await fsp.writeFile(mfile, JSON.stringify(manifest, null, 2));
  try {
    return await new Promise((resolve, reject) => {
      const tar = spawn('tar', ['-cf', '-', '-C', stage, 'manifest.json', '-C', path.dirname(abs), path.basename(abs)], { stdio: ['ignore', 'pipe', 'pipe'] });
      const zstd = spawn('zstd', ['-q', '-T0', `-${level}`, '-c'], { stdio: ['pipe', 'pipe', 'pipe'] });
      const out = fs.createWriteStream(outFile, { mode: 0o600 });
      const h = crypto.createHash('sha256');
      let size = 0; let err = '';
      let codes = 0; let failed = false;
      const done = () => { if (++codes === 3 && !failed) resolve({ size, sha256: h.digest('hex') }); };
      const fail = (e) => { if (failed) return; failed = true; tar.kill(); zstd.kill(); reject(e); };
      tar.stderr.on('data', d => { err += d; });
      zstd.stderr.on('data', d => { err += d; });
      tar.stdout.pipe(zstd.stdin);
      zstd.stdout.on('data', d => { h.update(d); size += d.length; });
      zstd.stdout.pipe(out);
      tar.on('error', fail); zstd.on('error', fail); out.on('error', fail);
      tar.on('close', c => (c === 0 ? done() : fail(new Error('tar failed: ' + err.slice(0, 500)))));
      zstd.on('close', c => (c === 0 ? done() : fail(new Error('zstd failed: ' + err.slice(0, 500)))));
      out.on('close', done);
    });
  } finally {
    await fsp.rm(stage, { recursive: true, force: true });
  }
}

/** zstd -dc file | tar -xf - -C dest */
function extractTarZst(file, dest) {
  return new Promise((resolve, reject) => {
    const zstd = spawn('zstd', ['-q', '-dc', file], { stdio: ['ignore', 'pipe', 'pipe'] });
    const tar = spawn('tar', ['-xf', '-', '-C', dest], { stdio: ['pipe', 'ignore', 'pipe'] });
    let err = ''; let n = 0; let failed = false;
    const fail = (e) => { if (failed) return; failed = true; zstd.kill(); tar.kill(); reject(e); };
    zstd.stderr.on('data', d => { err += d; }); tar.stderr.on('data', d => { err += d; });
    zstd.stdout.pipe(tar.stdin);
    zstd.on('error', fail); tar.on('error', fail);
    const done = (what) => (c) => { if (c !== 0) return fail(new Error(what + ' failed: ' + err.slice(0, 500))); if (++n === 2) resolve(); };
    zstd.on('close', done('zstd')); tar.on('close', done('tar'));
  });
}

/** Re-hash every restored file against the manifest. Returns { checked, bad: [paths] }. */
async function verifyAgainstManifest(dir, manifest) {
  const bad = [];
  let checked = 0;
  for (const f of manifest.files) {
    if ((f.type || 'file') !== 'file') continue;
    checked += 1;
    try {
      const p = path.join(dir, f.path);
      const st = await fsp.stat(p);
      if (st.size !== Number(f.size) || (await hashFile(p)) !== f.sha256) bad.push(f.path);
    } catch { bad.push(f.path); }
  }
  return { checked, bad };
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
    // Kept off the instance's enumerable fields so it never lands in a log or dump.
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
  commit(uploadId) { return this.req('POST', `/api/brain/archive/uploads/${uploadId}/commit`); }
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

/** Upload every missing chunk (retrying each up to `retries` times). */
async function uploadChunks(client, file, st, { retries = 4, onProgress = () => {}, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  const have = new Set(st.received || []);
  const fh = await fsp.open(file, 'r');
  try {
    for (let i = 0; i < st.totalChunks; i++) {
      if (have.has(i)) continue;
      const len = i === st.totalChunks - 1 ? st.size - st.chunkSize * i : st.chunkSize;
      const buf = Buffer.alloc(len);
      const { bytesRead } = await fh.read(buf, 0, len, i * st.chunkSize);
      if (bytesRead !== len) throw new Error(`short read on chunk ${i}`);
      for (let attempt = 0; ; attempt++) {
        try { await client.putChunk(st.uploadId, i, buf); break; }
        catch (err) {
          const fatal = err.status && err.status < 500 && err.status !== 408 && err.status !== 429 && err.status !== 422;
          if (fatal || attempt >= retries) throw err;
          await sleep(Math.min(30000, 1000 * 2 ** attempt));
        }
      }
      onProgress(i + 1, st.totalChunks);
    }
  } finally { await fh.close(); }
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
  const { Readable } = require('stream');
  const { pipeline } = require('stream/promises');
  const { Transform } = require('stream');
  await pipeline(Readable.fromWeb(res.body), new Transform({
    transform(chunk, enc, cb) { h.update(chunk); size += chunk.length; cb(null, chunk); },
  }), out);
  const len = Number(res.headers.get('content-length') || 0);
  const sha = h.digest('hex');
  if (len && size !== len) throw new Error(`short download: ${size} of ${len} bytes`);
  if (sha !== want) throw new Error('downloaded archive failed its sha256 check');
  return { size, sha256: sha };
}

module.exports = {
  NAME_RULES, CONTENT_RULES, scanName, scanText, builtinScan, secretScan, walk,
  hashFile, buildManifest, buildTarZst, extractTarZst, verifyAgainstManifest,
  readToken, ArchiveClient, uploadChunks, downloadVerified, haveCommand,
};
