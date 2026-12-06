'use strict';
/**
 * Tar helpers for the Brain Archive: a small streaming tar reader that hashes
 * every entry, and the checks that compare what is inside an archive with its
 * manifest. Used on the push side (verify the exact stream that was uploaded)
 * and the restore side (verify before extracting). Pure JS, no dependencies.
 */
const crypto = require('crypto');
const { Writable } = require('stream');

/** A folder name stored in manifest.root: one path segment, nothing that could escape. */
function isSafeRoot(r) {
  return typeof r === 'string' && r.length > 0 && Buffer.byteLength(r) <= 255 && r !== '.' && r !== '..'
    && !/[\/\\\u0000-\u001f\u007f]/.test(r);
}

/** A relative path inside the archive: no absolute paths, no "..", no NUL. */
function isSafeRelPath(p) {
  if (typeof p !== 'string' || !p || p.length > 4096) return false;
  if (p.startsWith('/') || p.includes('\u0000')) return false;
  return !p.split('/').some(seg => seg === '..' || seg === '');
}

function parseOctal(buf) {
  if (buf[0] & 0x80) { // base-256
    let n = BigInt(buf[0] & 0x7f);
    for (let i = 1; i < buf.length; i++) n = (n << 8n) | BigInt(buf[i]);
    return Number(n);
  }
  const s = buf.toString('latin1').replace(/\0.*$/s, '').trim();
  return s ? parseInt(s, 8) : 0;
}

function cstr(buf) {
  const z = buf.indexOf(0);
  return buf.subarray(0, z === -1 ? buf.length : z).toString('utf8');
}

function parsePax(data) {
  const out = {};
  let i = 0;
  while (i < data.length) {
    const sp = data.indexOf(0x20, i);
    if (sp === -1) break;
    const len = parseInt(data.subarray(i, sp).toString('latin1'), 10);
    if (!Number.isFinite(len) || len <= 0 || i + len > data.length) break;
    const rec = data.subarray(sp + 1, i + len - 1).toString('utf8');
    const eq = rec.indexOf('=');
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    i += len;
  }
  return out;
}

/**
 * Streaming tar reader. Write a tar stream into it; afterwards `entries` maps
 * each path to { type: 'file'|'dir'|'symlink'|'hardlink'|'other', size, sha256, linkname }
 * and `errors` lists structural problems (bad checksum, duplicate paths,
 * truncated archive, missing end marker). Supports ustar, pax (x/g) and GNU
 * long names (L/K).
 */
class TarReader extends Writable {
  constructor() {
    super();
    this.entries = new Map();
    this.errors = [];
    this.hdr = Buffer.alloc(512); this.hlen = 0;
    this.state = 'header'; this.zeros = 0;
    this.remaining = 0; this.pad = 0;
    this.meta = null; this.metaParts = []; this.metaLen = 0;
    this.next = {}; this.cur = null;
  }

  _err(msg) { if (this.errors.length < 50) this.errors.push(msg); }

  _write(chunk, enc, cb) {
    try {
      let off = 0;
      while (off < chunk.length) {
        if (this.state === 'end') return cb();
        if (this.state === 'header') {
          const take = Math.min(512 - this.hlen, chunk.length - off);
          chunk.copy(this.hdr, this.hlen, off, off + take);
          this.hlen += take; off += take;
          if (this.hlen === 512) { this.hlen = 0; this._header(); }
        } else if (this.state === 'body') {
          const take = Math.min(this.remaining, chunk.length - off);
          const piece = chunk.subarray(off, off + take);
          if (this.meta) {
            this.metaLen += take;
            if (this.metaLen > 4 * 1024 * 1024) throw new Error('tar metadata entry too large');
            this.metaParts.push(piece);
          } else if (this.cur) this.cur.hash.update(piece);
          off += take; this.remaining -= take;
          if (this.remaining === 0) this._endBody();
        } else if (this.state === 'pad') {
          const take = Math.min(this.pad, chunk.length - off);
          off += take; this.pad -= take;
          if (this.pad === 0) this.state = 'header';
        }
      }
      cb();
    } catch (err) { cb(err); }
  }

  _header() {
    const h = this.hdr;
    if (h.every(b => b === 0)) { this.zeros += 1; if (this.zeros >= 2) this.state = 'end'; return; }
    this.zeros = 0;
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += (i >= 148 && i < 156) ? 0x20 : h[i];
    if (sum !== parseOctal(h.subarray(148, 156))) throw new Error('tar header checksum mismatch');
    const type = String.fromCharCode(h[156] || 0x30);
    let size = parseOctal(h.subarray(124, 136));
    const isUstar = h.subarray(257, 263).toString('latin1') === 'ustar\0';
    const prefix = isUstar ? cstr(h.subarray(345, 500)) : '';
    let name = cstr(h.subarray(0, 100));
    if (prefix) name = prefix + '/' + name;
    if (type === 'x' || type === 'g' || type === 'L' || type === 'K') {
      this.meta = type; this.metaParts = []; this.metaLen = 0;
      this._startBody(size);
      return;
    }
    if (this.next.path != null) name = this.next.path;
    if (this.next.size != null) size = this.next.size;
    const linkname = this.next.linkpath != null ? this.next.linkpath : cstr(h.subarray(157, 257));
    this.next = {};
    name = name.replace(/\/+$/, '');
    const entry = { type: 'other', size, sha256: null, linkname: null };
    if (type === '0' || type === '\0' || type === '7') {
      entry.type = 'file';
      this.cur = { path: name, entry, hash: crypto.createHash('sha256') };
    } else if (type === '5') entry.type = 'dir';
    else if (type === '2') { entry.type = 'symlink'; entry.linkname = linkname; }
    else if (type === '1') { entry.type = 'hardlink'; entry.linkname = linkname; }
    if (this.entries.has(name)) this._err(`duplicate entry ${name}`);
    this.entries.set(name, entry);
    if (entry.type === 'file') this._startBody(size);
  }

  _startBody(size) {
    if (!Number.isFinite(size) || size < 0) throw new Error('bad tar entry size');
    this.remaining = size;
    this.pad = (512 - (size % 512)) % 512;
    if (size === 0) { this._endBody(); return; }
    this.state = 'body';
  }

  _endBody() {
    if (this.meta) {
      const data = Buffer.concat(this.metaParts);
      if (this.meta === 'x') {
        const p = parsePax(data);
        if (p.path != null) this.next.path = p.path;
        if (p.linkpath != null) this.next.linkpath = p.linkpath;
        if (p.size != null) this.next.size = Number(p.size);
      } else if (this.meta === 'L') this.next.path = cstr(data);
      else if (this.meta === 'K') this.next.linkpath = cstr(data);
      this.meta = null; this.metaParts = [];
    } else if (this.cur) {
      this.cur.entry.sha256 = this.cur.hash.digest('hex');
      this.cur = null;
    }
    this.state = this.pad > 0 ? 'pad' : 'header';
  }

  _final(cb) {
    if (this.state !== 'end') this._err('tar stream ended without an end marker (truncated?)');
    cb();
  }
}

const normalize = (p) => String(p).replace(/^(\.\/)+/, '').replace(/\/+$/, '');

/**
 * Compare tar entries (from TarReader) with a manifest. Returns { ok, problems[] }.
 * Every manifest entry must be present with the same type, size, sha256 or link
 * target; nothing else may be present except the root directory and
 * manifest.json; nothing may sit underneath a symlink; no duplicates.
 */
function compareToManifest(entries, manifest, { readerErrors = [] } = {}) {
  const problems = [...readerErrors];
  const root = manifest.root;
  if (!isSafeRoot(root)) return { ok: false, problems: ['manifest root is not a single safe path segment'] };
  const expected = new Map();
  expected.set('manifest.json', { type: 'file' });
  expected.set(root, { type: 'dir' });
  for (const f of manifest.files || []) {
    if (!isSafeRelPath(f.path)) { problems.push('manifest has an unsafe path'); continue; }
    expected.set(root + '/' + f.path, { type: f.type || 'file', size: Number(f.size), sha256: f.sha256, target: f.target });
  }
  const got = new Map();
  for (const [k, v] of entries) got.set(normalize(k), v);
  for (const [k] of got) {
    if (k !== 'manifest.json' && !isSafeRelPath(k)) problems.push(`unsafe path in archive: ${k.slice(0, 200)}`);
  }
  for (const [k, e] of expected) {
    const g = got.get(k);
    if (!g) { problems.push(`missing from archive: ${k}`); continue; }
    if (g.type !== e.type) { problems.push(`type mismatch for ${k}: ${g.type} (expected ${e.type})`); continue; }
    if (e.type === 'file' && k !== 'manifest.json' && (g.size !== e.size || g.sha256 !== e.sha256)) problems.push(`content mismatch for ${k}`);
    if (e.type === 'symlink' && g.linkname !== e.target) problems.push(`symlink target mismatch for ${k}`);
  }
  for (const [k] of got) if (!expected.has(k)) problems.push(`unexpected entry in archive: ${k.slice(0, 200)}`);
  const links = [...got].filter(([, v]) => v.type === 'symlink').map(([k]) => k + '/');
  for (const [k] of got) if (links.some(l => k.startsWith(l))) problems.push(`entry under a symlink: ${k.slice(0, 200)}`);
  return { ok: problems.length === 0, problems: problems.slice(0, 20), problemCount: problems.length };
}

module.exports = { TarReader, compareToManifest, isSafeRoot, isSafeRelPath, parsePax };
