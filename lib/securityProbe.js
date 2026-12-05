'use strict';

/**
 * Read-only checks OverClaw runs itself against enabled assets that have a
 * public https URL: TLS trust and expiry, and HTTP security headers.
 *
 * Each probe makes one TLS handshake and at most four GET requests (following
 * redirects on the same scheme). It sends no credentials and no cookies, reads
 * response headers only, and never writes anything to the target.
 */

const tls = require('tls');
const https = require('https');

const TIMEOUT_MS = 8000;
const DAY = 24 * 3600e3;

function tlsInfo(hostname, port = 443, { timeoutMs = TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; try { sock.destroy(); } catch {} resolve(v); } };
    const sock = tls.connect({ host: hostname, port, servername: hostname, rejectUnauthorized: false, timeout: timeoutMs }, () => {
      const cert = sock.getPeerCertificate() || {};
      finish({
        ok: true,
        authorized: sock.authorized === true,
        authError: sock.authorizationError ? String(sock.authorizationError) : null,
        validTo: cert.valid_to ? Date.parse(cert.valid_to) : null,
        issuer: cert.issuer ? (cert.issuer.O || cert.issuer.CN || null) : null,
      });
    });
    sock.on('timeout', () => finish({ ok: false, error: 'timeout' }));
    sock.on('error', (e) => finish({ ok: false, error: e.code || 'error' }));
  });
}

function headOf(url, { timeoutMs = TIMEOUT_MS, hops = 3 } = {}) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(url); } catch { return resolve({ ok: false, error: 'bad url' }); }
    if (u.protocol !== 'https:') return resolve({ ok: false, error: 'not https' });
    const req = https.request(u, { method: 'GET', timeout: timeoutMs, headers: { 'User-Agent': 'OverClaw-SecurityProbe/1 (read-only)', Accept: 'text/html,*/*' } }, (res) => {
      res.resume();
      const loc = res.headers.location;
      if (res.statusCode >= 300 && res.statusCode < 400 && loc && hops > 0) {
        let next;
        try { next = new URL(loc, u).toString(); } catch { return resolve({ ok: true, status: res.statusCode, headers: res.headers, finalUrl: u.toString() }); }
        return headOf(next, { timeoutMs, hops: hops - 1 }).then(resolve);
      }
      resolve({ ok: true, status: res.statusCode, headers: res.headers, finalUrl: u.toString() });
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'timeout' }); });
    req.on('error', (e) => resolve({ ok: false, error: e.code || 'error' }));
    req.end();
  });
}

/** Turn raw TLS and header observations into catalog results. Pure, for tests. */
function evaluate({ host, tlsRes, httpRes, now = Date.now() }) {
  const out = [];
  const add = (check_id, status, evidence) => out.push({ check_id, status, evidence });
  if (!tlsRes || !tlsRes.ok) {
    // Could not connect: unknown, not fail. A network blip is not a finding.
    add('tls_valid', 'unknown', `TLS handshake to ${host} did not complete (${(tlsRes && tlsRes.error) || 'no response'})`);
    add('tls_expiry', 'unknown', `TLS handshake to ${host} did not complete`);
  } else {
    add('tls_valid', tlsRes.authorized ? 'pass' : 'fail', tlsRes.authorized ? `Trusted certificate for ${host}${tlsRes.issuer ? ' from ' + tlsRes.issuer : ''}` : `Certificate for ${host} not trusted: ${tlsRes.authError || 'unknown reason'}`);
    if (tlsRes.validTo) {
      const days = Math.floor((tlsRes.validTo - now) / DAY);
      const status = days < 14 ? 'fail' : days < 30 ? 'warn' : 'pass';
      add('tls_expiry', status, `Certificate expires ${new Date(tlsRes.validTo).toISOString().slice(0, 10)} (${days} days)`);
    } else {
      add('tls_expiry', 'unknown', 'Certificate expiry not readable');
    }
  }
  if (!httpRes || !httpRes.ok) {
    for (const id of ['hdr_hsts', 'hdr_nosniff', 'hdr_frame', 'hdr_csp', 'hdr_referrer']) add(id, 'unknown', `GET did not complete (${(httpRes && httpRes.error) || 'no response'})`);
    return out;
  }
  const h = httpRes.headers || {};
  const where = `on ${httpRes.finalUrl} (HTTP ${httpRes.status})`;
  const hsts = String(h['strict-transport-security'] || '');
  const maxAge = Number((hsts.match(/max-age=(\d+)/i) || [])[1] || 0);
  add('hdr_hsts', !hsts ? 'fail' : maxAge >= 15552000 ? 'pass' : 'warn', hsts ? `Strict-Transport-Security max-age=${maxAge} ${where}` : `No Strict-Transport-Security header ${where}`);
  add('hdr_nosniff', /nosniff/i.test(String(h['x-content-type-options'] || '')) ? 'pass' : 'fail', h['x-content-type-options'] ? `X-Content-Type-Options present ${where}` : `No X-Content-Type-Options header ${where}`);
  const csp = String(h['content-security-policy'] || '');
  const xfo = String(h['x-frame-options'] || '');
  const framed = /frame-ancestors/i.test(csp) || /deny|sameorigin/i.test(xfo);
  add('hdr_frame', framed ? 'pass' : 'fail', framed ? `Framing restricted ${where}` : `No X-Frame-Options or CSP frame-ancestors ${where}`);
  const cspRO = h['content-security-policy-report-only'];
  add('hdr_csp', csp ? 'pass' : cspRO ? 'warn' : 'fail', csp ? `Content-Security-Policy present ${where}` : cspRO ? `CSP is report-only ${where}` : `No Content-Security-Policy header ${where}`);
  add('hdr_referrer', h['referrer-policy'] ? 'pass' : 'warn', h['referrer-policy'] ? `Referrer-Policy present ${where}` : `No Referrer-Policy header ${where}`);
  return out;
}

async function probeAsset(asset, deps = {}) {
  const getTls = deps.tlsInfo || tlsInfo;
  const getHead = deps.headOf || headOf;
  let u;
  try { u = new URL(asset.url); } catch { return []; }
  if (u.protocol !== 'https:') return [];
  const port = u.port ? Number(u.port) : 443;
  const [tlsRes, httpRes] = await Promise.all([getTls(u.hostname, port), getHead(u.toString())]);
  return evaluate({ host: u.host, tlsRes, httpRes, now: deps.now ? deps.now() : Date.now() })
    .map(r => ({ ...r, asset_id: asset.id }));
}

/**
 * Probe every enabled asset with an https URL and store the results that
 * apply to its type. Unknown results are stored too, so the view shows the
 * check ran, but they never count toward the score.
 */
async function runProbes(store, deps = {}) {
  const applies = new Map(store.catalog.checks.filter(c => c.source === 'overclaw_probe').map(c => [c.id, c.applies_to]));
  const targets = store.listAssets().filter(a => (a.state === 'monitored' || a.state === 'active_defense') && a.url && a.url.startsWith('https://'));
  let stored = 0;
  for (const a of targets) {
    const results = (await probeAsset(a, deps)).filter(r => applies.has(r.check_id) && applies.get(r.check_id).includes(a.type));
    if (results.length) { store.recordResults(results, { recordedBy: 'overclaw', source: 'overclaw_probe' }); stored += results.length; }
  }
  return { probed: targets.length, stored };
}

module.exports = { evaluate, probeAsset, runProbes, tlsInfo, headOf };
