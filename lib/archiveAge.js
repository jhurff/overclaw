'use strict';
/**
 * Minimal age v1 (https://age-encryption.org/v1) for the Brain Archive remote
 * transport: X25519 recipients only, streaming encrypt and decrypt, Node
 * built-ins only. Files written here decrypt with the `age` CLI and files
 * from `age -r age1...` decrypt here (see test/archive-age.test.js).
 *
 * Never logs key material. Identities are handled as Buffers or KeyObjects.
 */
const crypto = require('crypto');
const { Transform } = require('stream');

const INTRO = 'age-encryption.org/v1\n';
const CHUNK = 64 * 1024;
const TAG = 16;
const ENC_CHUNK = CHUNK + TAG;

// ── bech32 (BIP-173, no length limit, as age uses it) ────────────────────
const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
function polymod(values) {
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= GEN[i];
  }
  return chk >>> 0;
}
function hrpExpand(hrp) {
  const out = [];
  for (const c of hrp) out.push(c.charCodeAt(0) >> 5);
  out.push(0);
  for (const c of hrp) out.push(c.charCodeAt(0) & 31);
  return out;
}
function convertBits(data, from, to, pad) {
  let acc = 0; let bits = 0; const out = []; const maxv = (1 << to) - 1;
  for (const v of data) {
    if (v < 0 || v >> from) throw new Error('bech32: bad value');
    acc = (acc << from) | v; bits += from;
    while (bits >= to) { bits -= to; out.push((acc >> bits) & maxv); }
  }
  if (pad) { if (bits) out.push((acc << (to - bits)) & maxv); }
  else if (bits >= from || ((acc << (to - bits)) & maxv)) throw new Error('bech32: bad padding');
  return out;
}
function bech32Encode(hrp, bytes) {
  const h = hrp.toLowerCase();
  const data = convertBits([...bytes], 8, 5, true);
  const pm = polymod([...hrpExpand(h), ...data, 0, 0, 0, 0, 0, 0]) ^ 1;
  const chk = []; for (let i = 0; i < 6; i++) chk.push((pm >> (5 * (5 - i))) & 31);
  return h + '1' + [...data, ...chk].map(d => CHARSET[d]).join('');
}
function bech32Decode(str) {
  if (typeof str !== 'string') throw new Error('bech32: not a string');
  if (str !== str.toLowerCase() && str !== str.toUpperCase()) throw new Error('bech32: mixed case');
  const s = str.toLowerCase();
  const pos = s.lastIndexOf('1');
  if (pos < 1 || pos + 7 > s.length) throw new Error('bech32: bad separator');
  const hrp = s.slice(0, pos);
  const data = [];
  for (const c of s.slice(pos + 1)) { const d = CHARSET.indexOf(c); if (d < 0) throw new Error('bech32: bad character'); data.push(d); }
  if (polymod([...hrpExpand(hrp), ...data]) !== 1) throw new Error('bech32: bad checksum');
  return { hrp, bytes: Buffer.from(convertBits(data.slice(0, -6), 5, 8, false)) };
}

// ── X25519 keys ──────────────────────────────────────────────────────────
const PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');
const SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
const privFromRaw = (raw) => crypto.createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, raw]), format: 'der', type: 'pkcs8' });
const pubFromRaw = (raw) => crypto.createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
const rawPub = (keyObj) => keyObj.export({ format: 'der', type: 'spki' }).subarray(-32);
const rawPriv = (keyObj) => keyObj.export({ format: 'der', type: 'pkcs8' }).subarray(-32);

function parseRecipient(s) {
  const { hrp, bytes } = bech32Decode(String(s || '').trim());
  if (hrp !== 'age' || bytes.length !== 32) throw new Error('not an age X25519 recipient (age1...)');
  return bytes;
}
function formatRecipient(raw) { return bech32Encode('age', raw); }

/** Parse an identity file body: comments allowed, first AGE-SECRET-KEY-1 line wins. */
function parseIdentity(text) {
  const line = String(text || '').split(/\r?\n/).map(l => l.trim()).find(l => l.startsWith('AGE-SECRET-KEY-1'));
  if (!line) throw new Error('no AGE-SECRET-KEY-1 line in the identity');
  const { hrp, bytes } = bech32Decode(line);
  if (hrp !== 'age-secret-key-' || bytes.length !== 32) throw new Error('not an age X25519 identity');
  return bytes;
}

/** New key pair: { identity: 'AGE-SECRET-KEY-1...', recipient: 'age1...' }. */
function generateIdentity() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('x25519');
  return { identity: bech32Encode('AGE-SECRET-KEY-', rawPriv(privateKey)).toUpperCase(), recipient: formatRecipient(rawPub(publicKey)) };
}
function recipientOf(identityText) { return formatRecipient(rawPub(crypto.createPublicKey(privFromRaw(parseIdentity(identityText))))); }

// ── primitives ───────────────────────────────────────────────────────────
const hkdf = (ikm, salt, info, len = 32) => Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from(info), len));
const b64 = (buf) => buf.toString('base64').replace(/=+$/, '');
function unb64(s) {
  if (!/^[A-Za-z0-9+/]*$/.test(s)) throw new Error('age: bad base64');
  const buf = Buffer.from(s, 'base64');
  if (b64(buf) !== s) throw new Error('age: non-canonical base64');
  return buf;
}
function seal(key, nonce, plain) {
  const c = crypto.createCipheriv('chacha20-poly1305', key, nonce, { authTagLength: TAG });
  return Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
}
function open(key, nonce, sealed) {
  if (sealed.length < TAG) throw new Error('age: short ciphertext');
  const d = crypto.createDecipheriv('chacha20-poly1305', key, nonce, { authTagLength: TAG });
  d.setAuthTag(sealed.subarray(sealed.length - TAG));
  return Buffer.concat([d.update(sealed.subarray(0, sealed.length - TAG)), d.final()]);
}
function chunkNonce(counter, last) {
  const n = Buffer.alloc(12);
  n.writeBigUInt64BE(BigInt(counter), 3); // 11-byte big-endian counter, 3 high bytes stay zero
  n[11] = last ? 1 : 0;
  return n;
}
const LABEL = 'age-encryption.org/v1/X25519';

function wrapLines(s) {
  const out = [];
  for (let i = 0; i < s.length; i += 64) out.push(s.slice(i, i + 64));
  if (s.length % 64 === 0) out.push('');
  return out.join('\n');
}

function buildHeader(recipientRaws, fileKey) {
  let hdr = INTRO;
  for (const r of recipientRaws) {
    const eph = crypto.generateKeyPairSync('x25519');
    const share = rawPub(eph.publicKey);
    const shared = crypto.diffieHellman({ privateKey: eph.privateKey, publicKey: pubFromRaw(r) });
    if (shared.every(b => b === 0)) throw new Error('age: low-order recipient');
    const wrapKey = hkdf(shared, Buffer.concat([share, r]), LABEL);
    hdr += `-> X25519 ${b64(share)}\n${wrapLines(b64(seal(wrapKey, Buffer.alloc(12), fileKey)))}\n`;
  }
  hdr += '---';
  const mac = crypto.createHmac('sha256', hkdf(fileKey, Buffer.alloc(0), 'header')).update(hdr).digest();
  return Buffer.from(hdr + ' ' + b64(mac) + '\n');
}

/** Synchronous incremental encryptor: update(buf) and final() return ciphertext Buffers. */
class Encryptor {
  constructor(recipients) {
    const raws = (Array.isArray(recipients) ? recipients : [recipients]).map(parseRecipient);
    if (!raws.length) throw new Error('age: no recipients');
    const fileKey = crypto.randomBytes(16);
    const nonce = crypto.randomBytes(16);
    this.key = hkdf(fileKey, nonce, 'payload');
    this.head = Buffer.concat([buildHeader(raws, fileKey), nonce]);
    this.counter = 0; this.buf = Buffer.alloc(0); this.done = false;
  }
  _takeHead() { const h = this.head; this.head = null; return h ? [h] : []; }
  update(chunk) {
    if (this.done) throw new Error('age: encryptor already finished');
    const out = this._takeHead();
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : Buffer.from(chunk);
    // Keep at least one byte back so the final chunk is always known.
    let off = 0;
    while (this.buf.length - off > CHUNK) { out.push(seal(this.key, chunkNonce(this.counter++, false), this.buf.subarray(off, off + CHUNK))); off += CHUNK; }
    if (off) this.buf = Buffer.from(this.buf.subarray(off));
    return out.length === 1 ? out[0] : Buffer.concat(out);
  }
  final() {
    if (this.done) throw new Error('age: encryptor already finished');
    this.done = true;
    const out = this._takeHead();
    out.push(seal(this.key, chunkNonce(this.counter++, true), this.buf));
    this.buf = null;
    return Buffer.concat(out);
  }
}

/**
 * Synchronous incremental decryptor for an X25519 identity (32 raw bytes or
 * identity text). `maxOutputBytes` throws (code 'too_large') once plaintext
 * passes it, so a hostile file cannot expand past the caller's cap.
 */
class Decryptor {
  constructor(identity, { maxOutputBytes = Infinity } = {}) {
    const priv = Buffer.isBuffer(identity) ? identity : parseIdentity(identity);
    this.privKey = privFromRaw(priv);
    this.ourPub = rawPub(crypto.createPublicKey(this.privKey));
    this.max = maxOutputBytes; this.out = 0;
    this.state = 'header'; this.buf = Buffer.alloc(0); this.key = null; this.fk = null; this.counter = 0; this.done = false;
  }
  _parseHeader(t) {
    const MAX_HEADER = 64 * 1024;
    const end = t.indexOf('\n---');
    const nl = end < 0 ? -1 : t.indexOf('\n', end + 4);
    if (nl < 0) { if (t.length > MAX_HEADER) throw new Error('age: header too large'); return null; }
    const text = t.toString('latin1', 0, nl + 1);
    if (!text.startsWith(INTRO)) throw new Error('age: not an age v1 file');
    const lines = text.slice(INTRO.length, text.length - 1).split('\n');
    const macLine = lines.pop();
    if (!macLine.startsWith('--- ')) throw new Error('age: bad header');
    const stanzas = []; let cur = null;
    for (const l of lines) {
      if (l.startsWith('-> ')) { cur = { args: l.slice(3).split(' '), body: [] }; stanzas.push(cur); continue; }
      if (!cur) throw new Error('age: bad header');
      cur.body.push(l);
    }
    let fileKey = null;
    for (const s of stanzas) {
      const last = s.body[s.body.length - 1];
      if (last == null || last.length >= 64 || s.body.slice(0, -1).some(l => l.length !== 64)) throw new Error('age: bad stanza body');
      if (s.args[0] !== 'X25519' || fileKey) continue;
      if (s.args.length !== 2) throw new Error('age: bad X25519 stanza');
      const share = unb64(s.args[1]); const body = unb64(s.body.join(''));
      if (share.length !== 32 || body.length !== 32) throw new Error('age: bad X25519 stanza');
      const shared = crypto.diffieHellman({ privateKey: this.privKey, publicKey: pubFromRaw(share) });
      if (shared.every(b => b === 0)) throw new Error('age: low-order share');
      try { fileKey = open(hkdf(shared, Buffer.concat([share, this.ourPub]), LABEL), Buffer.alloc(12), body); } catch { /* not for us */ }
    }
    if (!fileKey) throw new Error('age: no identity matched any recipient');
    const macInput = text.slice(0, text.length - 1 - (macLine.length - 3));
    const want = crypto.createHmac('sha256', hkdf(fileKey, Buffer.alloc(0), 'header')).update(macInput).digest();
    const got = unb64(macLine.slice(4));
    if (got.length !== 32 || !crypto.timingSafeEqual(got, want)) throw new Error('age: header MAC mismatch');
    return { fileKey, consumed: nl + 1 };
  }
  _emit(out, plain) {
    this.out += plain.length;
    if (this.out > this.max) { const e = new Error('age: decrypted output is over the cap'); e.code = 'too_large'; throw e; }
    out.push(plain);
  }
  update(chunk) {
    if (this.done) throw new Error('age: trailing data after the final chunk');
    const out = [];
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : Buffer.from(chunk);
    if (this.state === 'header') {
      const h = this._parseHeader(this.buf);
      if (!h) return Buffer.alloc(0);
      this.buf = this.buf.subarray(h.consumed); this.fk = h.fileKey; this.state = 'nonce';
    }
    if (this.state === 'nonce') {
      if (this.buf.length < 16) return Buffer.alloc(0);
      this.key = hkdf(this.fk, this.buf.subarray(0, 16), 'payload'); this.fk = null;
      this.buf = this.buf.subarray(16); this.state = 'payload';
    }
    let off = 0;
    while (this.buf.length - off > ENC_CHUNK) { this._emit(out, open(this.key, chunkNonce(this.counter++, false), this.buf.subarray(off, off + ENC_CHUNK))); off += ENC_CHUNK; }
    if (off) this.buf = Buffer.from(this.buf.subarray(off));
    return out.length === 1 ? out[0] : Buffer.concat(out);
  }
  final() {
    if (this.done) throw new Error('age: decryptor already finished');
    this.done = true;
    if (this.state !== 'payload' || this.buf.length < TAG) throw new Error('age: truncated file');
    const plain = open(this.key, chunkNonce(this.counter, true), this.buf);
    if (!plain.length && this.counter > 0) throw new Error('age: empty final chunk');
    const out = []; this._emit(out, plain);
    return out[0];
  }
}

function wrapTransform(engine) {
  return new Transform({
    transform(chunk, enc, cb) { try { const b = engine.update(chunk); if (b.length) this.push(b); cb(); } catch (e) { cb(e); } },
    flush(cb) { try { const b = engine.final(); if (b.length) this.push(b); cb(); } catch (e) { cb(e); } },
  });
}
const createEncryptStream = (recipients) => wrapTransform(new Encryptor(recipients));
const createDecryptStream = (identity, opts) => wrapTransform(new Decryptor(identity, opts));

async function collect(stream, input) {
  const parts = [];
  stream.on('data', d => parts.push(d));
  const done = new Promise((res, rej) => { stream.on('end', res); stream.on('error', rej); });
  stream.end(input);
  await done;
  return Buffer.concat(parts);
}
const encryptBuffer = (buf, recipients) => collect(createEncryptStream(recipients), buf);
const decryptBuffer = (buf, identity, opts) => collect(createDecryptStream(identity, opts), buf);

module.exports = {
  Encryptor, Decryptor, createEncryptStream, createDecryptStream, encryptBuffer, decryptBuffer,
  generateIdentity, recipientOf, parseRecipient, parseIdentity, formatRecipient, bech32Encode, bech32Decode,
};
