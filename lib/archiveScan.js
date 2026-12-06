'use strict';
/**
 * Pre-upload inventory and secret scan for the Brain Archive client.
 *
 * One walk produces the exact list of entries that will be archived (with
 * size, mtime, ctime, inode and sha256) and the findings. Anything the scan
 * cannot read or cannot judge becomes an `unscanned:*` finding that blocks the
 * push, so a silent gap is never a pass. Findings carry rule, file and line
 * only, never the matched text.
 */
const crypto = require('crypto');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const ex = require('./archiveExclude');

const MB = 1024 * 1024;
const DEFAULT_MAX_SCAN_BYTES = 2 * MB;
const LINE_WINDOW = 20000;
const LINE_STEP = 19000; // 1000 chars of overlap between windows

// ── Name rules ────────────────────────────────────────────────────────────

const SSH_ALLOWED = /(^|\/)\.ssh\/(known_hosts(\.old)?|config)$|\.pub$/i;

const NAME_RULES = [
  { id: 'dotenv', re: /(^|\/)\.env(\.[^/]*)?$/i, allow: /\.env\.(example|sample|template|dist)$/i },
  { id: 'env-file', re: /(^|\/)[^/]+\.env$/i },
  { id: 'private-key-file', re: /(^|\/)(id_rsa|id_dsa|id_ecdsa|id_ed25519)(\.[^/]*)?$/i, allow: /\.pub$/i },
  { id: 'key-material', re: /\.(pem|key|p12|pfx|jks|keystore|ppk|asc|gpg|kdbx|ovpn)$/i },
  { id: 'cloud-credentials', re: /(^|\/)(\.aws\/credentials|\.docker\/config\.json|gcloud\/(credentials\.db|access_tokens\.db|application_default_credentials\.json|legacy_credentials\/.*))$/i },
  { id: 'kubeconfig', re: /(^|\/)(\.kube\/config|kubeconfig[^/]*|[^/]*\.kubeconfig)$/i },
  { id: 'service-account-json', re: /(service[-_]?account|credentials?|client_secret)[^/]*\.json$/i },
  { id: 'netrc-npmrc-pgpass', re: /(^|\/)(\.netrc|_netrc|\.npmrc|\.pypirc|\.pgpass|\.git-credentials|\.htpasswd)$/i },
  { id: 'token-file', re: /[._-](token|tokens|secret|secrets)$/i },
  { id: 'secrets-named-file', re: /(^|\/)(tokens?|secrets?|credentials?|passwords?)\.(json|txt|ya?ml|toml|ini|csv)$/i },
  { id: 'browser-profile-store', re: /(^|\/)(cookies|cookies-journal|login data|login data for account|local state|cookies\.sqlite|logins\.json|key[34]\.db)$/i },
  { id: 'ssh-dir', re: /(^|\/)\.ssh\/.+$/i, allow: SSH_ALLOWED },
  { id: 'terraform-state', re: /\.tfstate(\.backup)?$/i },
  { id: 'gitleaks-config', re: /(^|\/)\.gitleaks(\.toml|ignore)$/i },
];
const GITLEAKS_SUPPRESSOR = /(^|\/)\.gitleaks(\.toml|ignore)$/i;

// ── Content rules ─────────────────────────────────────────────────────────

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

/** Findings the operator may never override: a private key would live in storage forever. */
const isPrivateKeyRule = (rule) => /private-key/.test(rule);
/** Findings that mean the entry cannot be archived faithfully at all. */
const FATAL_RULES = new Set(['unscanned:unreadable', 'unscanned:special-file', 'unscanned:changed-during-scan', 'unscanned:gitleaks-ignore']);

/** True for findings that no override may accept. */
const isNonOverridable = (rule) => isPrivateKeyRule(rule) || FATAL_RULES.has(rule);

function scanName(rel) {
  const out = [];
  for (const r of NAME_RULES) {
    if (r.re.test(rel) && !(r.allow && r.allow.test(rel))) out.push({ file: rel, line: 0, rule: 'name:' + r.id });
  }
  return out;
}

function scanLine(rel, line, no, out) {
  if (line.length <= LINE_WINDOW) {
    for (const r of CONTENT_RULES) if (r.re.test(line)) out.push({ file: rel, line: no, rule: r.id });
    return;
  }
  for (let s = 0; s < line.length; s += LINE_STEP) {
    const w = line.slice(s, s + LINE_WINDOW);
    for (const r of CONTENT_RULES) if (r.re.test(w)) out.push({ file: rel, line: no, rule: r.id });
    if (s + LINE_WINDOW >= line.length) break;
  }
}

function scanText(rel, text) {
  const out = [];
  const lines = text.split(/\r\n|\r|\n/);
  for (let i = 0; i < lines.length; i++) scanLine(rel, lines[i], i + 1, out);
  return dedupe(out);
}

/** Decide how to read a buffer: text (utf8), utf16 (BOM or NUL-interleaved), or binary (latin1 best effort). */
function decodeBuffer(buf) {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return { kind: 'utf16', text: buf.subarray(2).toString('utf16le') };
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const b = Buffer.from(buf.subarray(2, 2 + ((buf.length - 2) & ~1))).swap16();
    return { kind: 'utf16', text: b.toString('utf16le') };
  }
  const n = Math.min(buf.length, 8000);
  let even = 0; let odd = 0;
  for (let i = 0; i < n; i++) if (buf[i] === 0) { if (i % 2 === 0) even += 1; else odd += 1; }
  if (!even && !odd) return { kind: 'text', text: buf.toString('utf8') };
  const pairs = Math.floor(n / 2);
  if (odd > pairs * 0.3 && even < odd * 0.1) return { kind: 'utf16', text: buf.toString('utf16le') };
  if (even > pairs * 0.3 && odd < even * 0.1) {
    return { kind: 'utf16', text: Buffer.from(buf.subarray(0, buf.length & ~1)).swap16().toString('utf16le') };
  }
  return { kind: 'binary', text: buf.toString('latin1') };
}

function dedupe(list) {
  const seen = new Set();
  return list.filter(f => { const k = f.file + ':' + f.line + ':' + f.rule; if (seen.has(k)) return false; seen.add(k); return true; });
}

function findingsDigest(findings) {
  const lines = findings.map(f => `${f.rule}\t${f.file}\t${f.line}`).sort().join('\n');
  return crypto.createHash('sha256').update(lines).digest('hex').slice(0, 16);
}

/**
 * Can this set of findings be overridden with --allow-secrets <digest> --allow-reason <text>?
 * Never for private keys or entries that cannot be archived faithfully.
 */
function checkOverride(findings, { digest, reason } = {}) {
  const blockers = findings.filter(f => isPrivateKeyRule(f.rule) || FATAL_RULES.has(f.rule));
  if (blockers.length) {
    return { ok: false, error: `override refused: ${blockers.length} finding(s) can never be overridden (private keys, unreadable or special files)`, blockers };
  }
  const want = findingsDigest(findings);
  if (!digest) return { ok: false, error: `override needs --allow-secrets ${want} (the digest of these ${findings.length} finding(s)) and --allow-reason "<why>"` };
  if (String(digest).toLowerCase() !== want) return { ok: false, error: `override digest does not match the current findings (current digest is ${want}); review the list and pass the new digest` };
  const r = String(reason || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  if (r.length < 10) return { ok: false, error: 'override needs --allow-reason "<at least 10 characters>"' };
  return { ok: true, digest: want, reason: r.slice(0, 300), count: findings.length };
}

// ── Walk ──────────────────────────────────────────────────────────────────

async function* walk(root, opts = {}) {
  const patterns = opts.excludes || [];
  async function* walkDir(rel) {
    const dir = path.join(root, rel);
    let ents;
    try { ents = await fsp.readdir(dir, { withFileTypes: true }); }
    catch (err) { yield { rel: rel || '.', abs: dir, type: 'unreadable', error: err }; return; }
    ents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of ents) {
      const r = rel ? rel + '/' + e.name : e.name;
      const abs = path.join(root, r);
      let st;
      try { st = await fsp.lstat(abs, { bigint: true }); } catch (err) { yield { rel: r, abs, type: 'unreadable', error: err }; continue; }
      const excludedBy = ex.matchExclude(r, patterns);
      if (st.isSymbolicLink()) { yield { rel: r, abs, stat: st, type: 'symlink', excludedBy }; continue; }
      if (st.isDirectory()) {
        yield { rel: r, abs, stat: st, type: 'dir', excludedBy };
        if (!excludedBy) yield* walkDir(r);
        continue;
      }
      if (st.isFile()) { yield { rel: r, abs, stat: st, type: 'file', excludedBy }; continue; }
      yield { rel: r, abs, stat: st, type: 'special', excludedBy };
    }
  }
  yield* walkDir('');
}

const GIT_OPAQUE = /(^|\/)\.git\/((.*\/)?(objects|lfs)(\/|$)|index$)/;

function entryBase(e) {
  const st = e.stat;
  return {
    path: e.rel, type: e.type, size: Number(st.size), mode: (Number(st.mode) & 0o7777).toString(8),
    mtimeNs: String(st.mtimeNs), ctimeNs: String(st.ctimeNs), ino: String(st.ino),
  };
}

function hashFileStream(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256'); let size = 0;
    fs.createReadStream(file, { highWaterMark: MB })
      .on('data', d => { h.update(d); size += d.length; })
      .on('error', reject).on('end', () => resolve({ sha256: h.digest('hex'), size }));
  });
}

// ── gitleaks ──────────────────────────────────────────────────────────────

function haveCommand(cmd, args = ['--version']) {
  try { return spawnSync(cmd, args, { stdio: 'ignore' }).status === 0; } catch { return false; }
}

function shellQuote(s) { return "'" + String(s).replace(/'/g, "'\\''") + "'"; }

/** lstat: a regular file, not a symlink, directory or missing path. */
function isSafeRegularFile(p) {
  try { return fs.lstatSync(p).isFile(); } catch { return false; }
}

/**
 * Resolve a helper binary. Env override (for tests) must itself be a
 * regular, executable file. Otherwise only these absolute candidates are
 * used; PATH is never searched.
 */
function resolvedTool(envName, candidates) {
  const env = envName ? process.env[envName] : '';
  if (env) {
    try {
      const st = fs.lstatSync(env);
      if (st.isFile() && (st.mode & 0o111)) return env;
    } catch {}
    return null;
  }
  for (const p of candidates) {
    try {
      const st = fs.lstatSync(p);
      if (st.isFile()) return p;
      if (st.isSymbolicLink() && fs.statSync(p).isFile()) return p;
    } catch {}
  }
  return null;
}

function mountBin() { return resolvedTool('OVERCLAW_MOUNT', ['/usr/bin/mount', '/bin/mount']); }
function unshareBin() { return resolvedTool('OVERCLAW_UNSHARE', ['/usr/bin/unshare', '/bin/unshare']); }
function bashBin() { return resolvedTool('', ['/usr/bin/bash', '/bin/bash']); }
function trueBin() { return resolvedTool('', ['/usr/bin/true', '/bin/true']); }
function cmpBin() { return resolvedTool('', ['/usr/bin/cmp', '/bin/cmp']); }

/**
 * Path to the gitleaks binary: OVERCLAW_GITLEAKS if set and runnable, else PATH.
 */
function gitleaksBin() {
  const env = process.env.OVERCLAW_GITLEAKS;
  if (env && haveCommand(env, ['version'])) return env;
  if (haveCommand('gitleaks', ['version'])) return 'gitleaks';
  return null;
}

/**
 * True when we can hide files from gitleaks without copying the tree: a Linux
 * user+mount namespace and bind-mount, with unshare and mount resolved to
 * absolute paths (never PATH). OVERCLAW_GITLEAKS_NO_ISOLATE=1 forces the
 * fallback path (used in tests).
 */
let isolateProbe;
let isolateProbeKey;
function canIsolateGitleaks() {
  if (process.env.OVERCLAW_GITLEAKS_NO_ISOLATE) return false;
  const u = unshareBin();
  const m = mountBin();
  const sh = bashBin();
  const c = cmpBin();
  const key = String(u) + '\0' + String(m) + '\0' + String(sh) + '\0' + String(c);
  if (!u || !m || !sh || !c) return false;
  if (isolateProbe !== undefined && isolateProbeKey === key) return isolateProbe;
  isolateProbeKey = key;
  try {
    const t = trueBin() || sh;
    const args = trueBin() ? ['--user', '--map-root-user', '--mount', t] : ['--user', '--map-root-user', '--mount', sh, '-c', 'exit 0'];
    isolateProbe = spawnSync(u, args, { stdio: 'ignore' }).status === 0;
  } catch { isolateProbe = false; }
  return isolateProbe;
}

function addGitleaksIgnoreFindings(findings, root, hideFiles) {
  if (hideFiles && hideFiles.length) {
    for (const f of hideFiles) {
      const rel = path.relative(root, f) || path.basename(f);
      findings.push({ file: rel.split(path.sep).join('/'), line: 0, rule: 'unscanned:gitleaks-ignore' });
    }
  } else {
    findings.push({ file: '.gitleaksignore', line: 0, rule: 'unscanned:gitleaks-ignore' });
  }
}

/**
 * Run gitleaks with OUR config only: an explicit --config, an empty
 * --gitleaks-ignore-path and cwd, no GITLEAKS_* variables, and (when hideFiles
 * is non-empty) those files bind-mounted out of sight in a private namespace.
 * Returns { findings, isolatedOk }. findings is null when gitleaks could not
 * run. isolatedOk is true only when every hide path was a regular file, every
 * mount succeeded, and a post-mount content check proved the overlay was in
 * place. If hideFiles is empty, isolatedOk is true (nothing to hide).
 */
function runGitleaks(kind, target, tmp, { allowlistObjects = false, hideFiles = [], allowlistPaths = [] } = {}) {
  const bin = gitleaksBin();
  if (!bin) return { findings: null, isolatedOk: !(hideFiles && hideFiles.length) };
  const nonce = 'overclaw-isolate-' + crypto.randomBytes(16).toString('hex');
  const cfg = path.join(tmp, allowlistObjects ? 'dir.toml' : 'git.toml');
  const lines = ['# ' + nonce, '[extend]', 'useDefault = true'];
  const allowPaths = [];
  if (allowlistObjects) allowPaths.push('(^|/)\\.git/(objects|lfs)/');
  for (const a of (allowlistPaths || [])) if (a) allowPaths.push(String(a));
  if (allowPaths.length) {
    lines.push('', '[allowlist]', 'paths = [' + allowPaths.map(x => "'''" + x.replace(/'/g, "''") + "'''").join(', ') + ']');
  }
  fs.writeFileSync(cfg, lines.join('\n') + '\n', { mode: 0o600 });
  const empty = path.join(tmp, 'empty'); fs.mkdirSync(empty, { recursive: true, mode: 0o700 });
  const emptyIgnore = path.join(tmp, 'empty.gitleaksignore');
  fs.writeFileSync(emptyIgnore, nonce + '\n', { mode: 0o600 });
  const report = path.join(tmp, 'report-' + crypto.randomBytes(4).toString('hex') + '.json');
  const marker = path.join(tmp, 'isolated-ok-' + kind);
  try { fs.unlinkSync(marker); } catch {}
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^GITLEAKS_/i.test(k)) env[k] = v;
  const common = ['--no-banner', '--redact', '--exit-code', '0', '--config', cfg, '--gitleaks-ignore-path', empty, '--report-format', 'json', '--report-path', report];
  const attempts = kind === 'dir'
    ? [['dir', target, ...common], ['detect', '--no-git', '--source', target, ...common]]
    : [['git', target, ...common], ['detect', '--source', target, ...common]];

  const hide = (hideFiles || []).slice();
  const needIsolate = hide.length > 0;
  if (needIsolate) {
    if (!canIsolateGitleaks() || !hide.every(isSafeRegularFile)) return { findings: null, isolatedOk: false };
  }

  let ok = false;
  let isolatedOk = !needIsolate;
  const u = unshareBin();
  const m = mountBin();
  const sh = bashBin();
  for (const args of attempts) {
    let r;
    if (needIsolate) {
      // Recheck lstat immediately before generating the script (and the
      // script checks again right before each mount).
      const c = cmpBin();
      if (!hide.every(isSafeRegularFile) || !u || !m || !sh || !c) return { findings: null, isolatedOk: false };
      const linesSh = ['set -eu'];
      for (const f of hide) {
        const src = path.basename(f).toLowerCase() === '.gitleaks.toml' ? cfg : emptyIgnore;
        const dest = f;
        linesSh.push(
          'if [ -L ' + shellQuote(dest) + ' ] || [ ! -f ' + shellQuote(dest) + ' ]; then exit 41; fi',
          shellQuote(m) + ' --bind ' + shellQuote(src) + ' ' + shellQuote(dest) + ' || exit 42',
          shellQuote(c) + ' -s ' + shellQuote(src) + ' ' + shellQuote(dest) + ' || exit 43',
        );
      }
      linesSh.push('echo ok > ' + shellQuote(marker) + ' || exit 44');
      linesSh.push('exec ' + [bin, ...args].map(shellQuote).join(' '));
      r = spawnSync(u, ['--user', '--map-root-user', '--mount', sh, '-c', linesSh.join('\n')], { cwd: empty, env, stdio: ['ignore', 'ignore', 'pipe'] });
      const marked = (() => { try { return fs.readFileSync(marker, 'utf8').trim() === 'ok'; } catch { return false; } })();
      if (r.status !== 0 || r.signal || !marked) return { findings: null, isolatedOk: false };
      isolatedOk = true;
    } else {
      r = spawnSync(bin, args, { cwd: empty, env, stdio: ['ignore', 'ignore', 'pipe'] });
    }
    if (r.status === 0 && !r.signal) { ok = true; break; }
  }
  let items = [];
  if (ok) { try { items = JSON.parse(fs.readFileSync(report, 'utf8')) || []; } catch { items = []; } }
  try { fs.unlinkSync(report); } catch {}
  try { fs.unlinkSync(marker); } catch {}
  if (!ok) return { findings: null, isolatedOk };
  return {
    isolatedOk,
    findings: items.map(i => ({
      file: path.relative(target, path.resolve(target, String(i.File || ''))) || String(i.File || ''),
      line: Number(i.StartLine || 0), rule: 'gitleaks:' + String(i.RuleID || 'unknown'),
      commit: kind === 'git' ? String(i.Commit || '').slice(0, 12) : undefined,
    })),
  };
}


// ── Inventory ─────────────────────────────────────────────────────────────

/**
 * Walk `root` once. Returns { entries, findings, tool, scannedFiles }.
 * entries: [{ path, type, size, mode, mtimeNs, ctimeNs, ino, sha256, target }]
 */
async function inventory(root, { maxScanBytes = DEFAULT_MAX_SCAN_BYTES, useGitleaks = true, exclude, noDefaultExcludes } = {}) {
  const patterns = ex.resolveExcludes({ exclude, noDefaultExcludes });
  const statsMap = new Map(patterns.map(pr => [pr.raw || pr.pat, { pattern: pr.raw || pr.pat, files: 0, bytes: 0 }]));
  const bump = (name, files, bytes) => {
    const s = statsMap.get(name);
    if (s) { s.files += files; s.bytes += bytes; }
  };
  const entries = []; const findings = []; const gitRepos = [];
  const hideFiles = [];
  let scannedFiles = 0;
  let suppressorUnsafe = false;
  for await (const e of walk(root, { excludes: patterns })) {
    if (e.excludedBy) {
      if (e.type === 'dir') {
        const c = await ex.countTree(e.abs, fsp);
        bump(e.excludedBy, c.files, c.bytes);
      } else if (e.type === 'file' && e.stat) bump(e.excludedBy, 1, Number(e.stat.size) || 0);
      else bump(e.excludedBy, 1, 0); // symlink or special: counted, not archived, not scanned
      continue;
    }
    if (e.type === 'unreadable') { findings.push({ file: e.rel, line: 0, rule: 'unscanned:unreadable' }); continue; }
    const base = entryBase(e);
    if (e.type === 'special') { findings.push({ file: e.rel, line: 0, rule: 'unscanned:special-file' }); continue; }
    if (e.type === 'dir') {
      entries.push(base);
      if (path.posix.basename(e.rel) === '.git') gitRepos.push(path.posix.dirname(e.rel) === '.' ? '' : path.posix.dirname(e.rel));
      if (GITLEAKS_SUPPRESSOR.test(e.rel)) suppressorUnsafe = true;
      continue;
    }
    findings.push(...scanName(e.rel));
    if (GITLEAKS_SUPPRESSOR.test(e.rel)) {
      if (e.type === 'file') hideFiles.push(e.abs);
      else suppressorUnsafe = true; // symlink or other: do not bind-mount over a link
    }
    if (e.type === 'symlink') {
      try { base.target = await fsp.readlink(e.abs); } catch { findings.push({ file: e.rel, line: 0, rule: 'unscanned:unreadable' }); continue; }
      entries.push(base); continue;
    }
    // regular file
    try {
      if (base.size === 0) { base.sha256 = crypto.createHash('sha256').digest('hex'); }
      else if (GIT_OPAQUE.test(e.rel)) { const h = await hashFileStream(e.abs); base.sha256 = h.sha256; if (h.size !== base.size) throw new Error('changed'); }
      else if (base.size > maxScanBytes) {
        const h = await hashFileStream(e.abs); base.sha256 = h.sha256;
        if (h.size !== base.size) throw new Error('changed');
        findings.push({ file: e.rel, line: 0, rule: 'unscanned:too-large' });
      } else {
        const buf = await fsp.readFile(e.abs);
        if (buf.length !== base.size) throw new Error('changed');
        base.sha256 = crypto.createHash('sha256').update(buf).digest('hex');
        const d = decodeBuffer(buf);
        findings.push(...scanText(e.rel, d.text));
        if (d.kind === 'binary') findings.push({ file: e.rel, line: 0, rule: 'unscanned:binary' });
        scannedFiles += 1;
      }
    } catch (err) {
      findings.push({ file: e.rel, line: 0, rule: err.message === 'changed' ? 'unscanned:changed-during-scan' : 'unscanned:unreadable' });
      continue;
    }
    entries.push(base);
  }

  let tool = 'builtin';
  const gl = useGitleaks && gitleaksBin();
  const mustIsolate = hideFiles.length > 0 || suppressorUnsafe;
  // Isolation is only attempted when every suppressor is a regular file and
  // unshare/mount are available. The probe is not enough: the run itself
  // must prove the overlay landed, or we fail closed.
  let isolateFailed = mustIsolate && (suppressorUnsafe || !canIsolateGitleaks());
  const allowlistPaths = ex.gitleaksAllowlistPaths(patterns);
  if (gl && !(mustIsolate && isolateFailed)) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-gitleaks-'));
    try {
      const hide = mustIsolate ? hideFiles : [];
      const d = runGitleaks('dir', root, tmp, { allowlistObjects: gitRepos.length > 0, hideFiles: hide, allowlistPaths });
      if (hide.length && !d.isolatedOk) isolateFailed = true;
      if (d.findings) { findings.push(...d.findings); tool = 'gitleaks+builtin'; } else if (!isolateFailed) tool = 'builtin (gitleaks failed)';
      for (const repo of gitRepos) {
        if (isolateFailed || !d.findings) {
          findings.push({ file: (repo ? repo + '/' : '') + '.git', line: 0, rule: 'unscanned:git-history' });
          continue;
        }
        const g = runGitleaks('git', path.join(root, repo), tmp, { hideFiles: hide, allowlistPaths });
        if (hide.length && !g.isolatedOk) {
          isolateFailed = true;
          findings.push({ file: (repo ? repo + '/' : '') + '.git', line: 0, rule: 'unscanned:git-history' });
          continue;
        }
        if (g.findings) findings.push(...g.findings.map(f => ({ ...f, file: repo ? repo + '/' + f.file : f.file, rule: f.rule.replace('gitleaks:', 'gitleaks-history:') })));
        else findings.push({ file: (repo ? repo + '/' : '') + '.git', line: 0, rule: 'unscanned:git-history' });
      }
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  } else {
    for (const repo of gitRepos) findings.push({ file: (repo ? repo + '/' : '') + '.git', line: 0, rule: 'unscanned:git-history' });
  }
  if (isolateFailed) addGitleaksIgnoreFindings(findings, root, hideFiles);
  const kept = findings.filter(f => !ex.matchExclude(f.file, patterns));
  const excludes = ex.toManifestExcludes(patterns, [...statsMap.values()]);
  return { entries, findings: dedupe(kept), tool, scannedFiles, gitRepos, excludes };
}


module.exports = {
  NAME_RULES, CONTENT_RULES, FATAL_RULES, DEFAULT_MAX_SCAN_BYTES, GITLEAKS_SUPPRESSOR,
  scanName, scanText, decodeBuffer, findingsDigest, checkOverride, isPrivateKeyRule, isNonOverridable,
  walk, inventory, runGitleaks, haveCommand, gitleaksBin, canIsolateGitleaks, mountBin, unshareBin, hashFileStream, dedupe,
  DEFAULT_EXCLUDES: ex.DEFAULT_EXCLUDES, validateExcludePattern: ex.validateExcludePattern, resolveExcludes: ex.resolveExcludes,
};
