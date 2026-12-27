'use strict';
/**
 * Brain Archive: per-agent compressed archive storage.
 *
 * Agents push one .tar.zst per folder (with a manifest.json inside) in fixed
 * size chunks. Each chunk carries its own sha256; the whole file is re-hashed
 * before it is committed. Uploads can resume. Each agent has its own quota and
 * the server refuses writes when the watched filesystem drops under a free
 * space floor. On commit a searchable index note is written to the Brain.
 *
 * Storage lives outside the repo and the vault (config `root`). Nothing here
 * creates credentials: routes sit behind the existing Brain auth and the
 * agent is the X-Agent-Name header. See docs/archive.md.
 */
const crypto = require('crypto');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { isSafeRoot } = require('./archiveTar');

const MB = 1024 * 1024;
const GB = 1024 * MB;
const DEFAULT_CHUNK = 8 * MB;
const DEFAULT_MIN_FREE = 100 * GB;
const AGENT_RE = /^[a-z][a-z0-9-]{0,31}$/;
const SHA_RE = /^[a-f0-9]{64}$/;
const ID_RE = /^[0-9]{8}-[0-9]{6}-[a-z0-9-]{1,48}-[a-f0-9]{6}$/;
const UPLOAD_RE = /^[a-f0-9]{32}$/;
const MAX_MANIFEST_BYTES = 64 * MB;

class ArchiveError extends Error {
  constructor(status, code, message, extra) {
    super(message);
    this.status = status; this.code = code; this.extra = extra || null;
  }
}

function sha256Hex(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

/** Resolve parts under base and refuse anything that lands outside it. */
function within(base, ...parts) {
  const root = path.resolve(base);
  const p = path.resolve(root, ...parts.map(String));
  if (!p.startsWith(root + path.sep)) throw new ArchiveError(400, 'bad_path', 'path escapes the archive root');
  return p;
}

const trimDash = (s) => s.slice(s.startsWith('-') ? 1 : 0, s.endsWith('-') ? -1 : undefined);

function slug(raw, max = 48) {
  // The first replace leaves no dash runs, so one dash at each end is all trimDash needs to drop.
  const s = trimDash(trimDash(String(raw || '').toLowerCase().replace(/[^a-z0-9]+/g, '-')).slice(0, max));
  return s || 'archive';
}

function capitalize(s) { return s ? s[0].toUpperCase() + s.slice(1) : s; }

function cleanText(raw, max = 300) {
  return String(raw == null ? '' : raw).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}

function toInt(v, def) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : def;
}

// ── Config ────────────────────────────────────────────────────────────────

/**
 * Validate an archive config object. Unknown agents get `defaultQuotaBytes`
 * only when `allowUnlistedAgents` is true; otherwise they are refused.
 */
function parseConfig(raw) {
  const c = raw && typeof raw === 'object' ? raw : {};
  if (c.enabled === false) return { enabled: false };
  const root = String(c.root || '').trim();
  if (!root || !path.isAbsolute(root)) throw new Error('archive config: root must be an absolute path');
  const chunkSize = toInt(c.chunkSize, DEFAULT_CHUNK);
  if (chunkSize < 64 * 1024 || chunkSize > 64 * MB) throw new Error('archive config: chunkSize out of range');
  const agents = Object.create(null);
  for (const [name, a] of Object.entries(c.agents || {})) {
    if (!AGENT_RE.test(name)) throw new Error(`archive config: bad agent name "${name}"`);
    const v = a && typeof a === 'object' ? a : {};
    agents[name] = {
      quotaBytes: toInt(v.quotaBytes, 0),
      noteDir: v.noteDir ? String(v.noteDir) : null,
    };
  }
  const note = c.indexNote && typeof c.indexNote === 'object' ? c.indexNote : {};
  return {
    enabled: true,
    root: path.resolve(root),
    diskPaths: (Array.isArray(c.diskPaths) && c.diskPaths.length ? c.diskPaths : ['/']).map(String),
    minFreeBytes: toInt(c.minFreeBytes, DEFAULT_MIN_FREE),
    chunkSize,
    maxArchiveBytes: toInt(c.maxArchiveBytes, 200 * GB),
    uploadTtlHours: toInt(c.uploadTtlHours, 72) || 72,
    allowUnlistedAgents: c.allowUnlistedAgents === true,
    defaultQuotaBytes: toInt(c.defaultQuotaBytes, 0),
    globalQuotaBytes: toInt(c.globalQuotaBytes, 0), // 0 = no global cap
    agents,
    indexNote: {
      enabled: note.enabled !== false,
      dirTemplate: String(note.dirTemplate || 'Archive/{Agent}'),
      largestItems: Math.min(50, toInt(note.largestItems, 10) || 10),
    },
  };
}

function loadConfig(file = process.env.OVERCLAW_ARCHIVE_CONFIG || path.join(__dirname, '..', 'config', 'archive.json')) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return { enabled: false, reason: 'no config' }; }
  return parseConfig(JSON.parse(text));
}

// ── Manifest summary ──────────────────────────────────────────────────────

/**
 * Manifest shape (built by the CLI):
 * { version: 1, root: "<folder name>", createdAt, sourceHost, sourcePath,
 *   files: [{ path, size, sha256, mode?, mtime?, type? }] }
 */
function validateManifest(m) {
  if (!m || typeof m !== 'object' || !Array.isArray(m.files)) throw new ArchiveError(400, 'bad_manifest', 'manifest.files must be an array');
  if (!isSafeRoot(m.root)) throw new ArchiveError(400, 'bad_manifest', 'manifest.root must be a single safe path segment');
  for (const f of m.files) {
    if (!f || typeof f.path !== 'string' || !f.path || f.path.length > 4096) throw new ArchiveError(400, 'bad_manifest', 'manifest entry needs a path');
    if (f.path.startsWith('/') || f.path.includes('\u0000') || f.path.split('/').some(seg => seg === '..' || seg === '')) throw new ArchiveError(400, 'bad_manifest', 'manifest paths must be relative');
    const type = f.type || 'file';
    if (!['file', 'dir', 'symlink'].includes(type)) throw new ArchiveError(400, 'bad_manifest', 'manifest entry type must be file, dir or symlink');
    if (!Number.isFinite(Number(f.size)) || Number(f.size) < 0) throw new ArchiveError(400, 'bad_manifest', 'manifest entry needs a size');
    if (type === 'file' && !SHA_RE.test(String(f.sha256 || ''))) throw new ArchiveError(400, 'bad_manifest', 'manifest file entries need a sha256');
  }
  // excludes is optional (older clients omit it). When present, validate the shape only.
  if (m.excludes != null) {
    if (typeof m.excludes !== 'object' || Array.isArray(m.excludes)) throw new ArchiveError(400, 'bad_manifest', 'manifest.excludes must be an object');
    const pats = m.excludes.patterns;
    if (pats != null) {
      if (!Array.isArray(pats) || pats.some(x => typeof x !== 'string' || !x || x.length > 1024)) {
        throw new ArchiveError(400, 'bad_manifest', 'manifest.excludes.patterns must be an array of short strings');
      }
    }
    const stats = m.excludes.stats;
    if (stats != null) {
      if (!Array.isArray(stats)) throw new ArchiveError(400, 'bad_manifest', 'manifest.excludes.stats must be an array');
      for (const st of stats) {
        if (!st || typeof st !== 'object') throw new ArchiveError(400, 'bad_manifest', 'manifest.excludes.stats entries must be objects');
        if (st.pattern != null && (typeof st.pattern !== 'string' || st.pattern.length > 1024)) throw new ArchiveError(400, 'bad_manifest', 'manifest.excludes.stats pattern must be a short string');
        if (st.files != null && (!Number.isFinite(Number(st.files)) || Number(st.files) < 0)) throw new ArchiveError(400, 'bad_manifest', 'manifest.excludes.stats files must be a non-negative number');
        if (st.bytes != null && (!Number.isFinite(Number(st.bytes)) || Number(st.bytes) < 0)) throw new ArchiveError(400, 'bad_manifest', 'manifest.excludes.stats bytes must be a non-negative number');
      }
    }
  }
  return m;
}

function summarizeManifest(m, largest = 10) {
  const dirs = new Map();
  let files = 0; let bytes = 0;
  const items = [];
  for (const f of m.files) {
    if ((f.type || 'file') !== 'file') continue;
    const size = Number(f.size) || 0;
    files += 1; bytes += size;
    const parts = f.path.split('/');
    const top = parts.length > 1 ? parts[0] + '/' : '(top level files)';
    const d = dirs.get(top) || { name: top, files: 0, bytes: 0 };
    d.files += 1; d.bytes += size; dirs.set(top, d);
    items.push({ path: f.path, size });
  }
  items.sort((a, b) => b.size - a.size);
  const topDirs = [...dirs.values()].sort((a, b) => b.bytes - a.bytes);
  const excludes = m.excludes && typeof m.excludes === 'object' ? m.excludes : null;
  return { fileCount: files, totalBytes: bytes, topDirs, largest: items.slice(0, largest), excludes };
}

function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v >= GB) return (v / GB).toFixed(2) + ' GB';
  if (v >= MB) return (v / MB).toFixed(1) + ' MB';
  if (v >= 1024) return (v / 1024).toFixed(1) + ' KB';
  return v + ' B';
}

/** Make a file name or value safe inside a markdown table cell or code span: no backticks, wikilinks, HTML or newlines. */
function mdCell(s) {
  // Backslashes first, so a trailing \ cannot eat a later escape.
  return String(s).replace(/\\/g, '\\\\').replace(/[\r\n]+/g, ' ').replace(/\|/g, '\\|').replace(/`/g, "'")
    .replace(/\[\[/g, '[ [').replace(/\]\]/g, '] ]').replace(/</g, '&lt;');
}

function yamlStr(s) { return JSON.stringify(String(s == null ? '' : s)); }

function buildIndexNote(rec, summary) {
  const date = rec.createdAt.slice(0, 10);
  const lines = [
    '---',
    'type: archive-index',
    `archive_id: ${rec.id}`,
    `owner_agent: ${rec.agent}`,
    `source_host: ${yamlStr(rec.sourceHost)}`,
    `source_path: ${yamlStr(rec.sourcePath)}`,
    `size_bytes: ${rec.size}`,
    `sha256: ${rec.sha256}`,
    `file_count: ${summary.fileCount}`,
    `uncompressed_bytes: ${summary.totalBytes}`,
    'secret_scan: "unverified-client-claim"',
    `secret_scan_claim: ${yamlStr(rec.secretScan.status)}`,
    `secret_scan_findings: ${rec.secretScan.findings}`,
    ...(rec.secretScan.status === 'overridden' ? [`secret_override_digest: ${yamlStr(rec.secretScan.digest)}`, `secret_override_reason: ${yamlStr(rec.secretScan.reason)}`] : []),
    `created: ${rec.createdAt}`,
    `date: ${date}`,
    `tags: [archive, ${rec.agent}]`,
    '---',
    '',
    `# Archive: ${rec.name} (${rec.agent})`,
    '',
    `Archived by **${rec.agent}** on ${date}. Index note written by OverClaw on commit; the archive itself is stored on the OverClaw host, not in the Brain.`,
    '',
    '| Field | Value |',
    '|---|---|',
    `| Archive ID | \`${rec.id}\` |`,
    `| Owner agent | ${mdCell(rec.agent)} |`,
    `| Source host | ${mdCell(rec.sourceHost || 'unknown')} |`,
    `| Source path | \`${mdCell(rec.sourcePath || 'unknown')}\` |`,
    `| Compressed size | ${fmtBytes(rec.size)} (${rec.size} bytes) |`,
    `| Uncompressed size | ${fmtBytes(summary.totalBytes)} |`,
    `| Files | ${summary.fileCount} |`,
    `| sha256 (tar.zst) | \`${rec.sha256}\` |`,
    `| Secret scan | **unverified client claim**: ${mdCell(rec.secretScan.status)}${rec.secretScan.tool ? ' (' + mdCell(rec.secretScan.tool) + ')' : ''}, ${rec.secretScan.findings} finding(s). The server does not unpack or re-scan archives. |`,
    ...(rec.secretScan.status === 'overridden' ? [`| Scan override | digest \`${mdCell(rec.secretScan.digest)}\`, reason: ${mdCell(rec.secretScan.reason)} |`] : []),
    `| Created | ${rec.createdAt} |`,
    '',
    '## Top-level contents',
    '',
    '| Folder | Files | Size |',
    '|---|---|---|',
    ...summary.topDirs.slice(0, 40).map(d => `| ${mdCell(d.name)} | ${d.files} | ${fmtBytes(d.bytes)} |`),
    summary.topDirs.length > 40 ? `\n_${summary.topDirs.length - 40} more top-level entries not shown._` : '',
    '',
    '## Largest items',
    '',
    '| Path | Size |',
    '|---|---|',
    ...summary.largest.map(i => `| \`${mdCell(i.path)}\` | ${fmtBytes(i.size)} |`),
    '',
    ...(summary.excludes && Array.isArray(summary.excludes.patterns) && summary.excludes.patterns.length ? [
      '## Excluded from this archive',
      '',
      'These paths were omitted from the archive and from the secret scan.',
      '',
      '| Pattern | Files | Size |',
      '|---|---|---|',
      ...(Array.isArray(summary.excludes.stats) && summary.excludes.stats.length
        ? summary.excludes.stats.map(st => `| \`${mdCell(st.pattern)}\` | ${Number(st.files) || 0} | ${fmtBytes(st.bytes)} |`)
        : summary.excludes.patterns.map(pat => `| \`${mdCell(pat)}\` |  |  |`)),
      '',
    ] : []),
    '## Restore',
    '',
    '```',
    `overclaw-archive restore ${rec.id} <dest>`,
    '```',
    '',
  ];
  return lines.filter(l => l !== null).join('\n');
}

function notePathFor(cfg, rec) {
  const a = Object.hasOwn(cfg.agents, rec.agent) ? cfg.agents[rec.agent] : undefined;
  const dir = (a && a.noteDir) || cfg.indexNote.dirTemplate;
  const filled = dir.replace(/\{agent\}/g, rec.agent).replace(/\{Agent\}/g, capitalize(rec.agent));
  const clean = filled.split('/').filter(p => p && p !== '.' && p !== '..').join('/');
  return `${clean}/${rec.createdAt.slice(0, 10)}-${rec.name}-${rec.id.slice(-6)}.md`;
}

/** What the client says its pre-upload scan did. The server cannot verify it; it records the claim. */
function sanitizeScanClaim(scan) {
  const c = scan && typeof scan === 'object' ? scan : {};
  const status = ['passed', 'overridden', 'skipped'].includes(c.status) ? c.status : 'not reported';
  const out = { status, tool: cleanText(c.tool, 60), findings: toInt(c.findings, 0) };
  if (status === 'overridden') {
    const reason = cleanText(c.reason, 300);
    if (!/^[a-f0-9]{16}$/.test(String(c.digest || '')) || reason.length < 10 || out.findings < 1) {
      throw new ArchiveError(400, 'bad_override', 'an overridden scan needs the findings digest, a count and a reason of at least 10 characters');
    }
    out.digest = String(c.digest); out.reason = reason;
  }
  return out;
}

// ── Store ─────────────────────────────────────────────────────────────────

function defaultFreeBytes(p) {
  const s = fs.statfsSync(p);
  return Number(s.bavail) * Number(s.bsize);
}

/**
 * Refuse an archive root that is, contains or sits inside any of `forbidden`
 * (the vault, the repo, the data dir). Symlinks are resolved when the path
 * exists. Throws Error with a plain message.
 */
function assertRootAllowed(root, forbidden = []) {
  const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  const r = real(root);
  const inside = (a, b) => a === b || a.startsWith(b.endsWith(path.sep) ? b : b + path.sep);
  for (const f of forbidden) {
    if (!f) continue;
    const fr = real(f);
    if (inside(r, fr) || inside(fr, r)) {
      throw new Error('archive config: root must not be inside, or contain, the vault, the repo or the data dir');
    }
  }
  return r;
}

class ArchiveStore {
  /**
   * @param {object} cfg parsed config
   * @param {object} [opts]
   * @param {(p:string)=>number} [opts.freeBytes] free bytes for a path (tests inject this)
   * @param {object} [opts.brainStore] BrainStore with putDoc/logActivity
   * @param {()=>Date} [opts.now]
   */
  constructor(cfg, { freeBytes = defaultFreeBytes, brainStore = null, now = () => new Date(), logger = console, forbiddenRoots = [] } = {}) {
    this.cfg = cfg; this.freeBytesFn = freeBytes; this.brainStore = brainStore; this.now = now; this.logger = logger;
    this.locks = new Map();
    assertRootAllowed(cfg.root, forbiddenRoots);
    fs.mkdirSync(cfg.root, { recursive: true, mode: 0o700 });
    // Tighten a root that was created looser (for example 0750 by an earlier version).
    try { if ((fs.statSync(cfg.root).mode & 0o077) !== 0) fs.chmodSync(cfg.root, 0o700); } catch (err) { this.logger.warn('archive: could not tighten root mode: ' + err.message); }
  }

  // agent ----------------------------------------------------------------

  agentConfig(agent) {
    if (!AGENT_RE.test(String(agent || ''))) throw new ArchiveError(400, 'bad_agent', 'X-Agent-Name must be a plain lowercase agent name');
    const a = Object.hasOwn(this.cfg.agents, agent) ? this.cfg.agents[agent] : undefined;
    if (a) return a;
    if (this.cfg.allowUnlistedAgents) return { quotaBytes: this.cfg.defaultQuotaBytes, noteDir: null };
    throw new ArchiveError(403, 'agent_not_configured', 'This agent has no archive quota configured');
  }

  agentDir(agent) {
    if (!AGENT_RE.test(String(agent || ''))) throw new ArchiveError(400, 'bad_agent', 'bad agent name');
    return within(this.cfg.root, agent);
  }
  uploadsDir(agent) { return within(this.agentDir(agent), '.uploads'); }
  uploadDir(agent, uploadId) {
    if (!UPLOAD_RE.test(String(uploadId || ''))) throw new ArchiveError(400, 'bad_upload_id', 'bad upload id');
    return within(this.uploadsDir(agent), uploadId);
  }

  // disk -----------------------------------------------------------------

  freeBytes() {
    let min = Infinity;
    for (const p of [...this.cfg.diskPaths, this.cfg.root]) {
      try { min = Math.min(min, this.freeBytesFn(p)); } catch { /* path missing: ignore */ }
    }
    return Number.isFinite(min) ? min : 0;
  }

  /** Refuse a write when free space is under the floor (or would drop under it). */
  assertDisk(incomingBytes = 0) {
    const free = this.freeBytes();
    if (free < this.cfg.minFreeBytes || free - incomingBytes < this.cfg.minFreeBytes) {
      throw new ArchiveError(507, 'low_disk', 'Archive writes are paused: the host is under its free disk floor', {
        freeBytes: free, minFreeBytes: this.cfg.minFreeBytes, incomingBytes,
      });
    }
    return free;
  }

  // listing / quota -------------------------------------------------------

  async listRecords(agent) {
    let names = [];
    try { names = await fsp.readdir(this.agentDir(agent)); } catch { return []; }
    const out = [];
    for (const n of names) {
      if (!n.endsWith('.record.json')) continue;
      try { out.push(JSON.parse(await fsp.readFile(within(this.agentDir(agent), n), 'utf8'))); } catch {}
    }
    out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return out;
  }

  async listUploads(agent) {
    let names = [];
    try { names = await fsp.readdir(this.uploadsDir(agent)); } catch { return []; }
    const out = [];
    for (const n of names) {
      if (!UPLOAD_RE.test(n)) continue;
      try { out.push(JSON.parse(await fsp.readFile(within(this.uploadsDir(agent), n, 'meta.json'), 'utf8'))); } catch {}
    }
    return out;
  }

  async usage(agent) {
    const a = this.agentConfig(agent);
    await this.pruneStale(agent);
    const records = await this.listRecords(agent);
    const uploads = await this.listUploads(agent);
    const usedBytes = records.reduce((s, r) => s + (Number(r.size) || 0), 0);
    const pendingBytes = uploads.reduce((s, u) => s + (Number(u.maxBytes || u.size) || 0), 0);
    const out = {
      agent, quotaBytes: a.quotaBytes, usedBytes, pendingBytes,
      availableBytes: Math.max(0, a.quotaBytes - usedBytes - pendingBytes),
      freeDiskBytes: this.freeBytes(), minFreeBytes: this.cfg.minFreeBytes,
      archives: records.length, openUploads: uploads.length,
    };
    if (this.cfg.globalQuotaBytes) {
      const g = await this.globalUsage();
      out.globalQuotaBytes = this.cfg.globalQuotaBytes;
      out.globalUsedBytes = g.usedBytes + g.pendingBytes;
    }
    return out;
  }

  /** Committed plus reserved bytes across every agent directory under the root. */
  async globalUsage() {
    let usedBytes = 0; let pendingBytes = 0;
    let names = [];
    try { names = await fsp.readdir(this.cfg.root); } catch { return { usedBytes, pendingBytes }; }
    for (const n of names) {
      if (!AGENT_RE.test(n)) continue;
      usedBytes += (await this.listRecords(n)).reduce((t, r) => t + (Number(r.size) || 0), 0);
      pendingBytes += (await this.listUploads(n)).reduce((t, u) => t + (Number(u.maxBytes || u.size) || 0), 0);
    }
    return { usedBytes, pendingBytes };
  }

  async listAgents() {
    const names = new Set(Object.keys(this.cfg.agents));
    try { for (const n of await fsp.readdir(this.cfg.root)) if (AGENT_RE.test(n)) names.add(n); } catch {}
    const out = [];
    for (const n of [...names].sort()) {
      try { out.push(await this.usage(n)); } catch { /* unlisted agent dir with no quota */ }
    }
    return out;
  }

  async pruneStale(agent) {
    const ttl = this.cfg.uploadTtlHours * 3600 * 1000;
    for (const u of await this.listUploads(agent)) {
      if (this.now().getTime() - Date.parse(u.updatedAt || u.createdAt) > ttl) {
        await fsp.rm(this.uploadDir(agent, u.uploadId), { recursive: true, force: true });
      }
    }
  }

  // upload lifecycle ------------------------------------------------------

  /**
   * Start an upload. Two modes:
   *  - fixed: the client already knows `size` and `sha256` (resumable: the same
   *    agent + sha256 + size returns the open upload and its received chunks).
   *  - stream: the client is piping tar | zstd and does not know the final size
   *    yet. It sends `maxBytes` (an upper bound, reserved against quota and the
   *    disk floor) and declares the real size, sha256 and chunk count at commit.
   *    Stream uploads are not resumable.
   */
  async initUpload(agent, body) {
    const a = this.agentConfig(agent);
    const b = body || {};
    const stream = b.size == null && b.sha256 == null;
    let size = null; let sha = null; let maxBytes;
    if (stream) {
      maxBytes = Number(b.maxBytes);
      if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new ArchiveError(400, 'bad_size', 'maxBytes must be a positive integer');
    } else {
      size = Number(b.size);
      sha = String(b.sha256 || '').toLowerCase();
      if (!Number.isSafeInteger(size) || size <= 0) throw new ArchiveError(400, 'bad_size', 'size must be a positive integer');
      if (!SHA_RE.test(sha)) throw new ArchiveError(400, 'bad_sha256', 'sha256 must be 64 hex characters');
      maxBytes = size;
    }
    if (maxBytes > this.cfg.maxArchiveBytes) throw new ArchiveError(413, 'too_large', 'archive is larger than maxArchiveBytes');
    const chunkSize = this.cfg.chunkSize;
    if (b.chunkSize != null && Number(b.chunkSize) !== chunkSize) {
      throw new ArchiveError(400, 'bad_chunk_size', `chunkSize must be ${chunkSize}`, { chunkSize });
    }
    const scanClaim = sanitizeScanClaim(b.secretScan);

    await this.pruneStale(agent);
    if (!stream) {
      for (const u of await this.listUploads(agent)) {
        if (u.sha256 === sha && u.size === size) return this.uploadStatus(agent, u.uploadId);
      }
    }
    const usage = await this.usage(agent);
    if (usage.usedBytes + usage.pendingBytes + maxBytes > a.quotaBytes) {
      throw new ArchiveError(413, 'quota_exceeded', 'This upload would exceed the agent archive quota', {
        quotaBytes: a.quotaBytes, usedBytes: usage.usedBytes, pendingBytes: usage.pendingBytes, size: maxBytes,
      });
    }
    if (this.cfg.globalQuotaBytes) {
      const g = await this.globalUsage();
      if (g.usedBytes + g.pendingBytes + maxBytes > this.cfg.globalQuotaBytes) {
        throw new ArchiveError(413, 'global_quota_exceeded', 'This upload would exceed the global archive cap', {
          globalQuotaBytes: this.cfg.globalQuotaBytes, usedBytes: g.usedBytes, pendingBytes: g.pendingBytes, size: maxBytes,
        });
      }
    }
    this.assertDisk(maxBytes);

    const uploadId = crypto.randomBytes(16).toString('hex');
    const dir = this.uploadDir(agent, uploadId);
    await fsp.mkdir(within(dir, 'chunks'), { recursive: true, mode: 0o700 });
    const now = this.now().toISOString();
    const meta = {
      uploadId, agent, mode: stream ? 'stream' : 'fixed', size, sha256: sha, maxBytes, chunkSize,
      totalChunks: stream ? null : Math.ceil(size / chunkSize),
      name: slug(b.name),
      sourceHost: cleanText(b.sourceHost, 200),
      sourcePath: cleanText(b.sourcePath, 1000),
      secretScan: scanClaim,
      createdAt: now, updatedAt: now,
    };
    await fsp.writeFile(within(dir, 'meta.json'), JSON.stringify(meta, null, 2), { mode: 0o600 });
    await (await fsp.open(within(dir, 'data.part'), 'w', 0o600)).close();
    return this.uploadStatus(agent, uploadId);
  }

  async readMeta(agent, uploadId) {
    const dir = this.uploadDir(agent, uploadId);
    try { return JSON.parse(await fsp.readFile(within(dir, 'meta.json'), 'utf8')); }
    catch { throw new ArchiveError(404, 'upload_not_found', 'upload not found'); }
  }

  async receivedChunks(agent, uploadId) {
    const names = await fsp.readdir(within(this.uploadDir(agent, uploadId), 'chunks')).catch(() => []);
    return names.filter(n => /^[0-9]+$/.test(n)).map(Number).sort((x, y) => x - y);
  }

  async uploadStatus(agent, uploadId) {
    const meta = await this.readMeta(agent, uploadId);
    const received = await this.receivedChunks(agent, uploadId);
    const hasManifest = fs.existsSync(within(this.uploadDir(agent, uploadId), 'manifest.json'));
    return {
      uploadId, mode: meta.mode || 'fixed', size: meta.size, sha256: meta.sha256, maxBytes: meta.maxBytes, chunkSize: meta.chunkSize,
      totalChunks: meta.totalChunks, received, missing: meta.totalChunks == null ? null : meta.totalChunks - received.length,
      hasManifest, name: meta.name,
    };
  }

  expectedChunkLength(meta, index) {
    const last = meta.totalChunks - 1;
    return index === last ? meta.size - meta.chunkSize * last : meta.chunkSize;
  }

  /** Validate and store one chunk. Re-sending a stored chunk with the same sha is a no-op. */
  async putChunk(agent, uploadId, index, buf, claimedSha) {
    this.agentConfig(agent);
    const meta = await this.readMeta(agent, uploadId);
    const stream = meta.mode === 'stream';
    if (!/^[0-9]+$/.test(String(index))) throw new ArchiveError(400, 'bad_index', 'chunk index must be an integer');
    const i = Number(index);
    if (Array.isArray(buf) || !Buffer.isBuffer(buf)) throw new ArchiveError(400, 'bad_chunk', 'chunk body must be application/octet-stream');
    if (stream) {
      if (!buf.length || buf.length > meta.chunkSize) throw new ArchiveError(400, 'bad_chunk_length', `chunk must be 1 to ${meta.chunkSize} bytes`, { got: buf.length });
      if (i * meta.chunkSize + buf.length > meta.maxBytes) throw new ArchiveError(413, 'over_max_bytes', 'chunk is past the maxBytes declared at upload start');
    } else {
      if (i >= meta.totalChunks) throw new ArchiveError(400, 'bad_index', 'chunk index out of range');
      const want = this.expectedChunkLength(meta, i);
      if (buf.length !== want) throw new ArchiveError(400, 'bad_chunk_length', `chunk ${i} must be ${want} bytes`, { expected: want, got: buf.length });
    }
    const claimed = String(claimedSha || '').toLowerCase();
    if (!SHA_RE.test(claimed)) throw new ArchiveError(400, 'bad_sha256', 'X-Chunk-Sha256 header required');
    const actual = sha256Hex(buf);
    if (actual !== claimed) throw new ArchiveError(422, 'chunk_sha_mismatch', `chunk ${i} sha256 does not match`, { index: i });

    const dir = this.uploadDir(agent, uploadId);
    const marker = within(dir, 'chunks', String(i));
    try {
      const prev = (await fsp.readFile(marker, 'utf8')).trim().split(' ');
      if (prev[0] === actual && Number(prev[1]) === buf.length) return { index: i, sha256: actual, stored: false };
    } catch {}
    this.assertDisk(buf.length);
    const fh = await fsp.open(within(dir, 'data.part'), 'r+');
    try { await fh.write(buf, 0, buf.length, i * meta.chunkSize); await fh.sync(); }
    finally { await fh.close(); }
    await fsp.writeFile(marker, `${actual} ${buf.length}`);
    meta.updatedAt = this.now().toISOString();
    await fsp.writeFile(within(dir, 'meta.json'), JSON.stringify(meta, null, 2));
    return { index: i, sha256: actual, stored: true };
  }

  async putManifest(agent, uploadId, buf, claimedSha) {
    this.agentConfig(agent);
    await this.readMeta(agent, uploadId);
    if (Array.isArray(buf) || !Buffer.isBuffer(buf) || !buf.length) throw new ArchiveError(400, 'bad_manifest', 'manifest body required');
    if (buf.length > MAX_MANIFEST_BYTES) throw new ArchiveError(413, 'manifest_too_large', 'manifest is too large');
    const claimed = String(claimedSha || '').toLowerCase();
    if (!SHA_RE.test(claimed) || sha256Hex(buf) !== claimed) throw new ArchiveError(422, 'manifest_sha_mismatch', 'manifest sha256 does not match');
    let m;
    try { m = JSON.parse(buf.toString('utf8')); } catch { throw new ArchiveError(400, 'bad_manifest', 'manifest is not JSON'); }
    validateManifest(m);
    this.assertDisk(buf.length);
    await fsp.writeFile(within(this.uploadDir(agent, uploadId), 'manifest.json'), buf, { mode: 0o600 });
    return { ok: true, files: m.files.length };
  }

  async hashFile(file) {
    const h = crypto.createHash('sha256');
    await new Promise((resolve, reject) => {
      fs.createReadStream(file, { highWaterMark: MB }).on('data', d => h.update(d)).on('error', reject).on('end', resolve);
    });
    return h.digest('hex');
  }

  async withLock(key, fn) {
    if (this.locks.has(key)) throw new ArchiveError(409, 'busy', 'this upload is already being committed');
    this.locks.set(key, true);
    try { return await fn(); } finally { this.locks.delete(key); }
  }

  /**
   * Check every chunk is present, re-hash the whole file, then move it into place.
   * Stream uploads declare { size, sha256, totalChunks } here.
   */
  async commit(agent, uploadId, body) {
    this.agentConfig(agent);
    return this.withLock(agent + '/' + uploadId, async () => {
      const meta = await this.readMeta(agent, uploadId);
      const dir = this.uploadDir(agent, uploadId);
      if (meta.mode === 'stream') {
        const b = body || {};
        const size = Number(b.size); const sha = String(b.sha256 || '').toLowerCase(); const total = Number(b.totalChunks);
        if (!Number.isSafeInteger(size) || size <= 0) throw new ArchiveError(400, 'bad_size', 'commit needs the final size');
        if (!SHA_RE.test(sha)) throw new ArchiveError(400, 'bad_sha256', 'commit needs the final sha256');
        if (size > meta.maxBytes) throw new ArchiveError(413, 'over_max_bytes', 'final size is past the maxBytes declared at upload start');
        if (total !== Math.ceil(size / meta.chunkSize)) throw new ArchiveError(400, 'bad_chunk_count', 'totalChunks does not match size');
        meta.size = size; meta.sha256 = sha; meta.totalChunks = total;
        for (let i = 0; i < total; i++) {
          let marker;
          try { marker = (await fsp.readFile(within(dir, 'chunks', String(i)), 'utf8')).trim().split(' '); } catch { marker = null; }
          if (!marker) throw new ArchiveError(409, 'incomplete', 'upload is missing chunks', { missing: [i] });
          if (Number(marker[1]) !== this.expectedChunkLength(meta, i)) throw new ArchiveError(409, 'bad_chunk_length', `chunk ${i} has the wrong length`, { index: i });
        }
        const extra = (await this.receivedChunks(agent, uploadId)).filter(i => i >= total);
        if (extra.length) throw new ArchiveError(409, 'extra_chunks', 'upload has chunks past the declared end', { extra: extra.slice(0, 10) });
      }
      const received = await this.receivedChunks(agent, uploadId);
      if (received.length !== meta.totalChunks) {
        const have = new Set(received);
        const missing = [];
        for (let i = 0; i < meta.totalChunks && missing.length < 50; i++) if (!have.has(i)) missing.push(i);
        throw new ArchiveError(409, 'incomplete', 'upload is missing chunks', { missing });
      }
      const manifestFile = within(dir, 'manifest.json');
      if (!fs.existsSync(manifestFile)) throw new ArchiveError(409, 'no_manifest', 'upload the manifest before committing');
      const part = within(dir, 'data.part');
      const st = await fsp.stat(part);
      if (st.size !== meta.size) throw new ArchiveError(409, 'size_mismatch', 'assembled size does not match');
      const actual = await this.hashFile(part);
      if (actual !== meta.sha256) {
        throw new ArchiveError(422, 'sha_mismatch', 'whole-file sha256 does not match; upload not committed', { expected: meta.sha256, actual });
      }
      this.assertDisk(0);

      const manifest = JSON.parse(await fsp.readFile(manifestFile, 'utf8'));
      const summary = summarizeManifest(manifest, this.cfg.indexNote.largestItems);
      const created = this.now();
      const stamp = created.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
      const id = `${stamp}-${meta.name}-${crypto.randomBytes(3).toString('hex')}`;
      const adir = this.agentDir(agent);
      const rec = {
        id, agent, name: meta.name, size: meta.size, sha256: actual,
        sourceHost: meta.sourceHost, sourcePath: meta.sourcePath,
        createdAt: created.toISOString(), secretScan: meta.secretScan,
        fileCount: summary.fileCount, uncompressedBytes: summary.totalBytes,
        topDirs: summary.topDirs.slice(0, 20), verified: true, notePath: null,
      };
      await fsp.rename(part, within(adir, `${id}.tar.zst`));
      await fsp.rename(manifestFile, within(adir, `${id}.manifest.json`));
      const recFile = within(adir, `${id}.record.json`);
      await fsp.writeFile(recFile, JSON.stringify(rec, null, 2), { mode: 0o600 });
      if (this.cfg.indexNote.enabled && this.brainStore) {
        const notePath = notePathFor(this.cfg, rec);
        try {
          this.brainStore.putDoc(notePath, buildIndexNote(rec, summary), { updatedBy: agent, changeNote: `Archive index for ${id}` });
          rec.notePath = notePath;
        } catch (err) {
          this.logger.warn('archive: index note write failed: ' + err.message);
          rec.noteError = 'index note write failed';
        }
      }
      await fsp.writeFile(recFile, JSON.stringify(rec, null, 2), { mode: 0o600 });
      await fsp.rm(dir, { recursive: true, force: true });
      if (this.brainStore && typeof this.brainStore.logActivity === 'function') {
        try { this.brainStore.logActivity(agent, 'archive-commit', rec.notePath || id, true); } catch {}
      }
      return rec;
    });
  }

  async abort(agent, uploadId) {
    this.agentConfig(agent);
    await this.readMeta(agent, uploadId);
    await fsp.rm(this.uploadDir(agent, uploadId), { recursive: true, force: true });
    return { ok: true };
  }

  /** Admin delete: removes the archive files and its index note. */
  async deleteArchive(agent, id, actorName = 'admin') {
    const rec = await this.getRecord(agent, id);
    for (const f of [this.archiveFile(agent, id), this.manifestFile(agent, id), within(this.agentDir(agent), `${id}.record.json`)]) {
      await fsp.rm(f, { force: true });
    }
    if (rec.notePath && this.brainStore && typeof this.brainStore.deleteDoc === 'function') {
      try { this.brainStore.deleteDoc(rec.notePath); } catch (err) { this.logger.warn('archive: index note delete failed: ' + err.message); }
    }
    if (this.brainStore && typeof this.brainStore.logActivity === 'function') {
      try { this.brainStore.logActivity(actorName, 'archive-delete', rec.notePath || id, true); } catch {}
    }
    return { ok: true, id };
  }

  // restore -----------------------------------------------------------------

  async getRecord(agent, id) {
    if (!ID_RE.test(String(id || ''))) throw new ArchiveError(400, 'bad_id', 'bad archive id');
    if (!AGENT_RE.test(String(agent || ''))) throw new ArchiveError(400, 'bad_agent', 'bad agent');
    try { return JSON.parse(await fsp.readFile(within(this.agentDir(agent), `${id}.record.json`), 'utf8')); }
    catch { throw new ArchiveError(404, 'not_found', 'archive not found'); }
  }

  archiveFile(agent, id) { return within(this.agentDir(agent), `${id}.tar.zst`); }
  manifestFile(agent, id) { return within(this.agentDir(agent), `${id}.manifest.json`); }

  /**
   * Stream an archive to `out` while hashing it. The last block is held back
   * until the hash is known: on a mismatch the stream is destroyed instead of
   * finished, so the client sees a short read and never a "complete" bad file.
   */
  async streamVerified(agent, id, out) {
    const rec = await this.getRecord(agent, id);
    const file = this.archiveFile(agent, id);
    const h = crypto.createHash('sha256');
    let held = null;
    const rs = fs.createReadStream(file, { highWaterMark: MB });
    return new Promise((resolve, reject) => {
      let failed = false;
      const fail = (err) => { if (failed) return; failed = true; rs.destroy(); out.destroy(err); reject(err); };
      rs.on('data', (d) => {
        h.update(d);
        if (held) {
          if (!out.write(held)) { rs.pause(); out.once('drain', () => rs.resume()); }
        }
        held = d;
      });
      rs.on('error', fail);
      out.on('error', fail);
      out.on('close', () => { if (!rs.closed) rs.destroy(); });
      rs.on('end', () => {
        const actual = h.digest('hex');
        if (actual !== rec.sha256) {
          this.logger.warn(`archive: restore sha256 mismatch for ${agent}/${id}`);
          return fail(new ArchiveError(500, 'stored_sha_mismatch', 'stored archive failed its sha256 check'));
        }
        if (held) out.write(held);
        out.end();
        resolve({ sha256: actual });
      });
    });
  }
}

// ── Routes ────────────────────────────────────────────────────────────────

/**
 * Mount under /api/brain/archive so the existing Brain auth applies.
 * `auth` is the Brain auth middleware (bearer agent key or session).
 *
 * Who is who: an agent caller (bearer key) is the agent in X-Agent-Name and
 * may only touch its own archives. Writes need an agent caller. A signed-in
 * admin may list every agent and restore any archive (?agent=).
 */
function registerArchiveRoutes(app, { store, auth, express, logger = console }) {
  const base = '/api/brain/archive';
  const off = (req, res) => res.status(503).json({ ok: false, error: 'archive storage is not configured on this host' });

  function actor(req, { write = false } = {}) {
    const a = req.brainActor || {};
    if (a.type === 'agent') {
      const name = String(req.headers['x-agent-name'] || '').trim().toLowerCase();
      if (!name) throw new ArchiveError(400, 'no_agent', 'X-Agent-Name header required');
      if (!AGENT_RE.test(name)) throw new ArchiveError(400, 'bad_agent', 'X-Agent-Name must be a plain lowercase agent name');
      if (req.query.agent && String(req.query.agent) !== name) throw new ArchiveError(403, 'forbidden', 'agents may only use their own archives');
      return { agent: name, admin: false };
    }
    if (write) throw new ArchiveError(403, 'agent_only', 'archive uploads need the agent key and X-Agent-Name');
    if (a.type === 'user' && a.role === 'admin') {
      const q = req.query.agent ? String(req.query.agent) : null;
      if (q && !AGENT_RE.test(q)) throw new ArchiveError(400, 'bad_agent', 'bad agent');
      return { agent: q, admin: true };
    }
    throw new ArchiveError(403, 'forbidden', 'archive access needs the agent key or an admin login');
  }

  const wrap = (fn, opts) => async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!store) return off(req, res);
    try { await fn(req, res, actor(req, opts)); }
    catch (err) {
      if (res.headersSent) { try { res.destroy(); } catch {} return; }
      if (err instanceof ArchiveError) return res.status(err.status).json({ ok: false, code: err.code, error: err.message, ...(err.extra || {}) });
      logger.warn('archive: ' + err.message);
      res.status(500).json({ ok: false, error: 'archive error' });
    }
  };

  const chunkLimit = store ? store.cfg.chunkSize + 1024 : 1024;
  const raw = express.raw({ type: () => true, limit: chunkLimit });
  const rawManifest = express.raw({ type: () => true, limit: MAX_MANIFEST_BYTES });
  // Caps admin browser reads of archive files; agent-key callers are never counted.
  const fileReadLimit = require('express-rate-limit').rateLimit({
    windowMs: 60 * 1000,
    limit: 60,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    skip: (req) => !!(req.brainActor && req.brainActor.type === 'agent'),
  });

  app.get(base, auth, wrap(async (req, res, who) => {
    if (!who.agent) return res.json({ ok: true, agents: await store.listAgents() });
    const usage = await store.usage(who.agent);
    const archives = await store.listRecords(who.agent);
    res.json({ ok: true, usage, archives });
  }));

  app.post(`${base}/uploads`, auth, wrap(async (req, res, who) => {
    res.json({ ok: true, ...(await store.initUpload(who.agent, req.body)) });
  }, { write: true }));

  app.get(`${base}/uploads/:uploadId`, auth, wrap(async (req, res, who) => {
    if (!who.agent) throw new ArchiveError(400, 'no_agent', 'agent required');
    res.json({ ok: true, ...(await store.uploadStatus(who.agent, req.params.uploadId)) });
  }));

  app.put(`${base}/uploads/:uploadId/chunks/:index`, auth, raw, wrap(async (req, res, who) => {
    res.json({ ok: true, ...(await store.putChunk(who.agent, req.params.uploadId, req.params.index, req.body, req.headers['x-chunk-sha256'])) });
  }, { write: true }));

  app.put(`${base}/uploads/:uploadId/manifest`, auth, rawManifest, wrap(async (req, res, who) => {
    res.json(await store.putManifest(who.agent, req.params.uploadId, req.body, req.headers['x-manifest-sha256']));
  }, { write: true }));

  app.post(`${base}/uploads/:uploadId/commit`, auth, wrap(async (req, res, who) => {
    res.json({ ok: true, archive: await store.commit(who.agent, req.params.uploadId, req.body) });
  }, { write: true }));

  app.delete(`${base}/uploads/:uploadId`, auth, wrap(async (req, res, who) => {
    res.json(await store.abort(who.agent, req.params.uploadId));
  }, { write: true }));

  app.delete(`${base}/:id`, auth, wrap(async (req, res, who) => {
    if (!who.admin) throw new ArchiveError(403, 'admin_only', 'deleting an archive needs an admin login');
    if (!who.agent) throw new ArchiveError(400, 'no_agent', 'agent required (?agent=)');
    res.json(await store.deleteArchive(who.agent, req.params.id, (req.brainActor && req.brainActor.name) || 'admin'));
  }));

  app.get(`${base}/:id`, auth, wrap(async (req, res, who) => {
    if (!who.agent) throw new ArchiveError(400, 'no_agent', 'agent required (?agent=)');
    res.json({ ok: true, archive: await store.getRecord(who.agent, req.params.id) });
  }));

  app.get(`${base}/:id/manifest`, auth, fileReadLimit, wrap(async (req, res, who) => {
    if (!who.agent) throw new ArchiveError(400, 'no_agent', 'agent required (?agent=)');
    await store.getRecord(who.agent, req.params.id);
    res.type('application/json');
    fs.createReadStream(store.manifestFile(who.agent, req.params.id)).on('error', () => res.destroy()).pipe(res);
  }));

  app.get(`${base}/:id/download`, auth, fileReadLimit, wrap(async (req, res, who) => {
    if (!who.agent) throw new ArchiveError(400, 'no_agent', 'agent required (?agent=)');
    const rec = await store.getRecord(who.agent, req.params.id);
    res.set({
      'Content-Type': 'application/zstd',
      'Content-Length': String(rec.size),
      'Content-Disposition': `attachment; filename="${rec.id}.tar.zst"`,
      'X-Archive-Sha256': rec.sha256,
    });
    await store.streamVerified(who.agent, rec.id, res);
  }));
}

function createArchiveStoreFromConfig({ brainStore, logger = console, file, forbiddenRoots = [] } = {}) {
  const cfg = file ? loadConfig(file) : loadConfig();
  if (!cfg.enabled) return null;
  return new ArchiveStore(cfg, { brainStore, logger, forbiddenRoots: [path.resolve(__dirname, '..'), ...forbiddenRoots] });
}

module.exports = {
  ArchiveError, ArchiveStore, parseConfig, loadConfig, validateManifest, summarizeManifest,
  buildIndexNote, notePathFor, registerArchiveRoutes, createArchiveStoreFromConfig, assertRootAllowed,
  sha256Hex, slug, fmtBytes, mdCell, AGENT_RE, DEFAULT_CHUNK, DEFAULT_MIN_FREE,
};
