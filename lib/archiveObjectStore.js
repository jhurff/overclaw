'use strict';
/**
 * Object store abstraction for Brain Archive remote ingest.
 *
 * Every backend implements the same small interface, so an S3 / R2 backend
 * can be added later without touching the CLI or the host poller:
 *
 *   put(key, body, { ifGenerationMatch })   body: Buffer or { file, size }
 *       -> { key, generation, size }        ifGenerationMatch 0 = create only
 *   head(key)                              -> { key, generation, size, updated } | null
 *   getStream(key, { generation })         -> { stream (Readable), generation, size }
 *   getBuffer(key, { generation, maxBytes }) -> { body, generation, size }
 *   list(prefix)                           -> [{ key, generation, size, updated }]
 *   delete(key, { ifGenerationMatch })     -> void (missing is not an error)
 *
 * Errors carry `code`: 'not_found', 'precondition_failed', 'too_large',
 * 'forbidden', 'generation_mismatch', or 'storage_error'.
 *
 * Generations are opaque decimal strings (GCS object generations). Pinning a
 * generation on get makes the read refer to exactly one immutable version.
 *
 * Node built-ins only. Credentials are read from a file and kept off
 * enumerable fields; nothing here logs a token or a key.
 */
const crypto = require('crypto');
const fs = require('fs');
const { Readable } = require('stream');

class StoreError extends Error {
  constructor(code, message, status) { super(message); this.code = code; this.status = status; }
}

async function readCapped(stream, maxBytes = Infinity) {
  const parts = []; let n = 0;
  for await (const c of stream) {
    n += c.length;
    if (n > maxBytes) { if (stream.destroy) stream.destroy(); throw new StoreError('too_large', 'object is larger than the allowed size'); }
    parts.push(c);
  }
  return Buffer.concat(parts);
}

function assertKey(key) {
  if (typeof key !== 'string' || !key || key.length > 1024 || key.startsWith('/') || key.includes('//')
    || key.split('/').some(s => s === '..' || s === '.') || /[\u0000-\u001f\u007f\\]/.test(key)) {
    throw new StoreError('bad_key', 'unsafe object key');
  }
}

// ── In-memory backend (tests, and the shape any backend must match) ──────

class MemoryObjectStore {
  constructor() { this.objects = new Map(); this.gen = 1000; this.hooks = {}; }

  async put(key, body, { ifGenerationMatch } = {}) {
    assertKey(key);
    const buf = Buffer.isBuffer(body) ? Buffer.from(body) : await fs.promises.readFile(body.file);
    const cur = this.objects.get(key);
    if (ifGenerationMatch != null) {
      const want = String(ifGenerationMatch);
      if (want === '0' ? !!cur : (!cur || cur.generation !== want)) throw new StoreError('precondition_failed', 'generation precondition failed', 412);
    }
    const generation = String(++this.gen);
    this.objects.set(key, { body: buf, generation, updated: new Date().toISOString() });
    return { key, generation, size: buf.length };
  }

  async head(key) {
    assertKey(key);
    const o = this.objects.get(key);
    return o ? { key, generation: o.generation, size: o.body.length, updated: o.updated } : null;
  }

  async getStream(key, { generation } = {}) {
    assertKey(key);
    if (this.hooks.beforeGet) await this.hooks.beforeGet(key, this);
    const o = this.objects.get(key);
    if (!o) throw new StoreError('not_found', 'object not found', 404);
    if (generation != null && o.generation !== String(generation)) throw new StoreError('generation_mismatch', 'object generation changed', 404);
    return { stream: Readable.from([o.body]), generation: o.generation, size: o.body.length };
  }

  async getBuffer(key, { generation, maxBytes = Infinity } = {}) {
    const r = await this.getStream(key, { generation });
    if (r.size > maxBytes) throw new StoreError('too_large', 'object is larger than the allowed size');
    return { body: await readCapped(r.stream, maxBytes), generation: r.generation, size: r.size };
  }

  async list(prefix) {
    const out = [];
    for (const [key, o] of this.objects) if (key.startsWith(prefix)) out.push({ key, generation: o.generation, size: o.body.length, updated: o.updated });
    return out.sort((a, b) => a.key.localeCompare(b.key));
  }

  async delete(key, { ifGenerationMatch } = {}) {
    assertKey(key);
    const o = this.objects.get(key);
    if (!o) return;
    if (ifGenerationMatch != null && o.generation !== String(ifGenerationMatch)) throw new StoreError('precondition_failed', 'generation precondition failed', 412);
    this.objects.delete(key);
  }
}

/**
 * Wrap a store with prefix-scoped permissions, mirroring the IAM conditions in
 * docs/archive-remote-ingest.md (Phase 1). Used in tests to prove the CLI works
 * with create-only and get-only grants and never needs list or delete.
 */
function scopedStore(inner, { create = [], get = [], list = false, del = false } = {}) {
  const ok = (key, prefixes) => prefixes.some(p => key.startsWith(p));
  const deny = (what, key) => { throw new StoreError('forbidden', `forbidden: ${what} ${key}`, 403); };
  return {
    async put(key, body, opts = {}) {
      if (!ok(key, create)) deny('create', key);
      if (String(opts.ifGenerationMatch) !== '0') deny('overwrite (needs delete)', key);
      return inner.put(key, body, opts);
    },
    async head(key) { if (!ok(key, get)) deny('get', key); return inner.head(key); },
    async getStream(key, opts) { if (!ok(key, get)) deny('get', key); return inner.getStream(key, opts); },
    async getBuffer(key, opts) { if (!ok(key, get)) deny('get', key); return inner.getBuffer(key, opts); },
    async list(prefix) { if (!list) deny('list', prefix); return inner.list(prefix); },
    async delete(key, opts) { if (!del) deny('delete', key); return inner.delete(key, opts); },
  };
}

// ── Google Cloud Storage (JSON API) ──────────────────────────────────────

const GCS_SCOPE = 'https://www.googleapis.com/auth/devstorage.read_write';
const b64url = (b) => Buffer.from(b).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');

class GcsObjectStore {
  /**
   * @param {object} o
   * @param {string} o.bucket
   * @param {string} [o.credentialFile] service account JSON key (mode 0600). Required unless `anonymous`.
   * @param {string} [o.endpoint] default https://storage.googleapis.com (set for fake-gcs-server)
   * @param {boolean} [o.anonymous] no auth header; only for a local emulator endpoint
   */
  constructor({ bucket, credentialFile, endpoint = 'https://storage.googleapis.com', anonymous = false, fetchImpl = globalThis.fetch, now = () => Date.now() }) {
    if (!bucket || !/^[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]$/.test(bucket)) throw new Error('gcs: bad bucket name');
    if (anonymous && /^https:\/\/storage\.googleapis\.com/.test(endpoint)) throw new Error('gcs: anonymous mode is only for a local emulator');
    this.bucket = bucket; this.endpoint = endpoint.replace(/\/+$/, ''); this.fetch = fetchImpl; this.now = now;
    this.anonymous = anonymous;
    Object.defineProperty(this, 'credentialFile', { value: credentialFile, enumerable: false });
    Object.defineProperty(this, 'tok', { value: { token: null, exp: 0 }, enumerable: false, writable: true });
    if (!anonymous && !credentialFile) throw new Error('gcs: credentialFile is required');
  }

  async authHeader() {
    if (this.anonymous) return {};
    if (this.tok.token && this.now() < this.tok.exp - 60000) return { Authorization: 'Bearer ' + this.tok.token };
    const st = fs.statSync(this.credentialFile);
    if ((st.mode & 0o077) !== 0) throw new Error('gcs: credential file must not be readable by group or others (chmod 600)');
    const sa = JSON.parse(fs.readFileSync(this.credentialFile, 'utf8'));
    if (!sa.client_email || !sa.private_key) throw new Error('gcs: credential file is not a service account key');
    const tokenUri = sa.token_uri || 'https://oauth2.googleapis.com/token';
    const iat = Math.floor(this.now() / 1000);
    const unsigned = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' })) + '.' + b64url(JSON.stringify({ iss: sa.client_email, scope: GCS_SCOPE, aud: tokenUri, iat, exp: iat + 3600 }));
    const sig = crypto.sign('RSA-SHA256', Buffer.from(unsigned), sa.private_key);
    const res = await this.fetch(tokenUri, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: unsigned + '.' + b64url(sig) }).toString(),
    });
    if (!res.ok) throw new StoreError('storage_error', `gcs: token exchange failed (${res.status})`, res.status);
    const j = await res.json();
    this.tok = { token: j.access_token, exp: this.now() + (Number(j.expires_in) || 3600) * 1000 };
    return { Authorization: 'Bearer ' + this.tok.token };
  }

  objUrl(key, params = {}) {
    const q = new URLSearchParams(params).toString();
    return `${this.endpoint}/storage/v1/b/${encodeURIComponent(this.bucket)}/o/${encodeURIComponent(key)}${q ? '?' + q : ''}`;
  }

  async call(url, init = {}) {
    const res = await this.fetch(url, { ...init, headers: { ...(init.headers || {}), ...(await this.authHeader()) } });
    if (res.ok) return res;
    const code = res.status === 404 ? 'not_found' : res.status === 412 ? 'precondition_failed' : res.status === 403 || res.status === 401 ? 'forbidden' : 'storage_error';
    try { await res.arrayBuffer(); } catch {}
    throw new StoreError(code, `gcs: ${init.method || 'GET'} -> ${res.status}`, res.status);
  }

  async put(key, body, { ifGenerationMatch } = {}) {
    assertKey(key);
    const params = { uploadType: 'media', name: key };
    if (ifGenerationMatch != null) params.ifGenerationMatch = String(ifGenerationMatch);
    const url = `${this.endpoint}/upload/storage/v1/b/${encodeURIComponent(this.bucket)}/o?${new URLSearchParams(params)}`;
    let payload; let size;
    if (Buffer.isBuffer(body)) { payload = body; size = body.length; }
    else { size = body.size != null ? body.size : fs.statSync(body.file).size; payload = Readable.toWeb(fs.createReadStream(body.file)); }
    const res = await this.call(url, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(size) }, body: payload, duplex: 'half' });
    const j = await res.json();
    return { key, generation: String(j.generation), size: Number(j.size) };
  }

  async head(key) {
    assertKey(key);
    try {
      const j = await (await this.call(this.objUrl(key))).json();
      return { key, generation: String(j.generation), size: Number(j.size), updated: j.updated };
    } catch (e) { if (e.code === 'not_found') return null; throw e; }
  }

  async getStream(key, { generation } = {}) {
    assertKey(key);
    const params = { alt: 'media' };
    if (generation != null) params.generation = String(generation);
    let res;
    try { res = await this.call(this.objUrl(key, params)); }
    catch (e) { if (e.code === 'not_found' && generation != null) throw new StoreError('generation_mismatch', 'object generation changed', 404); throw e; }
    const g = res.headers.get('x-goog-generation');
    if (generation != null && g && g !== String(generation)) { try { await res.body.cancel(); } catch {} throw new StoreError('generation_mismatch', 'object generation changed'); }
    const size = Number(res.headers.get('content-length') || NaN);
    return { stream: Readable.fromWeb(res.body), generation: g || (generation != null ? String(generation) : null), size };
  }

  async getBuffer(key, { generation, maxBytes = Infinity } = {}) {
    const r = await this.getStream(key, { generation });
    if (Number.isFinite(r.size) && r.size > maxBytes) { r.stream.destroy(); throw new StoreError('too_large', 'object is larger than the allowed size'); }
    return { body: await readCapped(r.stream, maxBytes), generation: r.generation, size: r.size };
  }

  async list(prefix) {
    const out = []; let pageToken;
    do {
      const params = { prefix, maxResults: '1000' };
      if (pageToken) params.pageToken = pageToken;
      const url = `${this.endpoint}/storage/v1/b/${encodeURIComponent(this.bucket)}/o?${new URLSearchParams(params)}`;
      const j = await (await this.call(url)).json();
      for (const it of j.items || []) out.push({ key: it.name, generation: String(it.generation), size: Number(it.size), updated: it.updated });
      pageToken = j.nextPageToken;
    } while (pageToken);
    return out;
  }

  async delete(key, { ifGenerationMatch } = {}) {
    assertKey(key);
    const params = {};
    if (ifGenerationMatch != null) params.ifGenerationMatch = String(ifGenerationMatch);
    try { await this.call(this.objUrl(key, params), { method: 'DELETE' }); }
    catch (e) { if (e.code !== 'not_found') throw e; }
  }
}

/** Build a backend from a `remote` config block. Only 'gcs' ships in Phase 1. */
function createObjectStore(c) {
  const provider = String(c.provider || 'gcs');
  if (provider === 'gcs') return new GcsObjectStore({ bucket: c.bucket, credentialFile: c.credentialFile, endpoint: c.endpoint || undefined, anonymous: c.emulatorNoAuth === true });
  throw new Error(`archive remote: provider "${provider}" is not supported yet (Phase 1 is gcs only)`);
}

module.exports = { StoreError, MemoryObjectStore, GcsObjectStore, scopedStore, createObjectStore, readCapped, assertKey };
