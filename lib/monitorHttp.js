'use strict';

/**
 * HTTP helpers for the swarm monitor JSON APIs:
 * ETag / If-None-Match, gzip or brotli, Server-Timing, and a small
 * in-process latency ring used by /api/swarm/flag-ledger and /swarm.
 *
 * Cache-Control:
 *   summary, cadence, taskboard: private, no-cache
 *     Signed-in JSON is not stored by shared caches. Browsers may keep a
 *     private copy and must revalidate with If-None-Match.
 *   flag-ledger (and routine-health): private, no-store
 *     Same as today. no-store tells the browser not to keep a copy, so it
 *     usually will not send If-None-Match. The server still emits ETag and
 *     will answer 304 if a client does revalidate. Privacy stays no-store.
 */

const crypto = require('crypto');
const zlib = require('zlib');

const BUDGET = { p50Ms: 300, p95Ms: 600 };
const RING = 40;
const CHECK_EVERY_MS = 30 * 1000;
const CHECKS_TO_ALERT = 3;
const MONITOR_ENDPOINTS = ['summary', 'cadence', 'taskboard', 'flag-ledger'];

const rings = Object.create(null);
for (const name of MONITOR_ENDPOINTS) rings[name] = [];

let lastCheckAt = 0;
let overBudgetStreak = 0;
let latencyAlert = false;

function percentile(values, p) {
  if (!values.length) return null;
  const a = values.slice().sort((x, y) => x - y);
  const i = Math.min(a.length - 1, Math.max(0, Math.ceil((p / 100) * a.length) - 1));
  return a[i];
}

function recordLatency(name, ms, bytes) {
  if (!rings[name]) rings[name] = [];
  rings[name].push({ ms: Math.max(0, Number(ms) || 0), bytes: bytes || 0, at: Date.now() });
  if (rings[name].length > RING) rings[name].shift();
  maybeCheck();
}

function endpointStats(name) {
  const rows = rings[name] || [];
  const times = rows.map((r) => r.ms);
  const last = rows.length ? rows[rows.length - 1] : null;
  return {
    samples: rows.length,
    p50Ms: percentile(times, 50),
    p95Ms: percentile(times, 95),
    lastMs: last ? last.ms : null,
    lastBytes: last ? last.bytes : null,
  };
}

function maybeCheck() {
  const now = Date.now();
  if (now - lastCheckAt < CHECK_EVERY_MS) return latencySnapshot();
  lastCheckAt = now;
  const endpoints = {};
  let over = false;
  let ready = false;
  for (const name of MONITOR_ENDPOINTS) {
    endpoints[name] = endpointStats(name);
    if (endpoints[name].samples >= 5) {
      ready = true;
      if (endpoints[name].p95Ms != null && endpoints[name].p95Ms > BUDGET.p95Ms) over = true;
    }
  }
  if (!ready) return latencySnapshot();
  if (over) overBudgetStreak += 1;
  else overBudgetStreak = 0;
  latencyAlert = overBudgetStreak >= CHECKS_TO_ALERT;
  return latencySnapshot();
}

function latencySnapshot() {
  const endpoints = {};
  for (const name of MONITOR_ENDPOINTS) endpoints[name] = endpointStats(name);
  return {
    budget: BUDGET,
    endpoints,
    overBudgetStreak,
    checksToAlert: CHECKS_TO_ALERT,
    alert: latencyAlert,
    note: 'Alert stays off unless p95 is over budget for 3 checks in a row.',
  };
}

function resetLatencyForTests() {
  for (const name of MONITOR_ENDPOINTS) rings[name] = [];
  lastCheckAt = 0;
  overBudgetStreak = 0;
  latencyAlert = false;
}

function forceLatencyCheckForTests(over) {
  lastCheckAt = 0;
  for (const name of MONITOR_ENDPOINTS) {
    rings[name] = Array.from({ length: 10 }, () => ({ ms: over ? 900 : 40, bytes: 100, at: Date.now() }));
  }
  maybeCheck();
  return latencySnapshot();
}

function etagFor(buf) {
  return '"' + crypto.createHash('sha1').update(buf).digest('base64') + '"';
}

function inmMatches(header, etag) {
  if (!header || !etag) return false;
  const want = String(etag).replace(/^W\//, '');
  return String(header).split(',').some((part) => {
    const p = part.trim();
    if (p === '*') return true;
    return p.replace(/^W\//, '') === want;
  });
}

function parseAcceptEncoding(header) {
  const raw = String(header || '').toLowerCase().trim();
  const q = { br: null, gzip: null, identity: 1, star: null };
  if (!raw) return q;
  for (const part of raw.split(',')) {
    const bits = part.trim().split(';').map((s) => s.trim()).filter(Boolean);
    if (!bits.length) continue;
    const name = bits[0];
    let weight = 1;
    for (const bit of bits.slice(1)) {
      const m = bit.match(/^q=([0-9.]+)$/);
      if (m) weight = Math.max(0, Math.min(1, Number(m[1])));
    }
    if (name === 'br' || name === 'gzip' || name === 'identity') q[name] = weight;
    else if (name === '*') q.star = weight;
  }
  return q;
}

function encodingWeight(parsed, name) {
  if (parsed[name] != null) return parsed[name];
  if (name !== 'identity' && parsed.star != null) return parsed.star;
  if (name === 'identity') return parsed.identity;
  return 0;
}

function pickEncoding(header) {
  const parsed = parseAcceptEncoding(header);
  const br = encodingWeight(parsed, 'br');
  const gzip = encodingWeight(parsed, 'gzip');
  if (br > 0 && br >= gzip) return 'br';
  if (gzip > 0) return 'gzip';
  return null;
}

function compress(buf, encoding) {
  if (encoding === 'br') return zlib.brotliCompressSync(buf);
  if (encoding === 'gzip') return zlib.gzipSync(buf);
  return buf;
}

/**
 * Send a JSON monitor payload with timing, validators and compression.
 * Must run only after the login gate has accepted the request.
 */
function sendMonitorJson(req, res, payload, opts = {}) {
  const started = opts.startedAt || Date.now();
  const name = opts.endpoint || 'summary';
  const cacheControl = opts.cacheControl || 'private, no-cache';
  const dur = Math.max(0, Date.now() - started);
  recordLatency(name, dur, 0);
  if (opts.attachLatency) payload.latency = latencySnapshot();
  const json = Buffer.from(JSON.stringify(payload), 'utf8');
  // Latency counters change every call. Keep the validator on the ledger body
  // so If-None-Match can still return 304 when the flags themselves are unchanged.
  const etagSrc = opts.attachLatency
    ? Buffer.from(JSON.stringify(Object.assign({}, payload, { latency: undefined })), 'utf8')
    : json;
  const etag = etagFor(etagSrc);
  if (rings[name] && rings[name].length) rings[name][rings[name].length - 1].bytes = json.length;

  res.set('Cache-Control', cacheControl);
  res.set('ETag', etag);
  res.set('Vary', 'Accept-Encoding');
  res.set('Server-Timing', 'app;dur=' + dur + ';desc="' + name + '"');

  if (inmMatches(req.headers['if-none-match'], etag)) {
    res.status(304);
    return res.end();
  }

  const encoding = json.length >= 512 ? pickEncoding(req.headers['accept-encoding']) : null;
  res.set('Content-Type', 'application/json; charset=utf-8');
  if (encoding) {
    const packed = compress(json, encoding);
    res.set('Content-Encoding', encoding);
    return res.send(packed);
  }
  return res.send(json);
}

module.exports = {
  BUDGET,
  MONITOR_ENDPOINTS,
  sendMonitorJson,
  latencySnapshot,
  recordLatency,
  resetLatencyForTests,
  forceLatencyCheckForTests,
  etagFor,
  inmMatches,
  pickEncoding,
};
