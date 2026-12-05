'use strict';

/**
 * Read-only checks OverClaw runs itself against enabled assets that have a
 * public https URL, mapped to catalog checks through each check's runner:
 *   tls_expiry          certificate trust and days left
 *   https_redirect      plain http answers with a redirect to https
 *   hsts                Strict-Transport-Security max-age
 *   security_headers    nosniff, framing, Referrer-Policy, CSP, Permissions-Policy
 *   version_disclosure  product versions in Server or X-Powered-By
 *   enablement_integrity  every enabled asset has a matching approval in the audit log
 *
 * Each probe makes one TLS handshake, one plain http GET (no redirects
 * followed) and at most four https GETs. It sends no credentials and no
 * cookies, reads status and headers only, and never writes to the target.
 * A failed read is unknown, never a fail.
 */

const tls = require('tls');
const https = require('https');
const http = require('http');

const TIMEOUT_MS = 8000;
const DAY = 24 * 3600e3;

// Certificate errors that mean "we reached the server and its certificate is
// not acceptable", as opposed to a network failure.
const CERT_ERRORS = new Set([
  'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'UNABLE_TO_GET_ISSUER_CERT',
  'CERT_UNTRUSTED', 'CERT_REVOKED', 'ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_SIGNATURE_FAILURE', 'INVALID_CA',
]);

/** Handshake with normal certificate validation. Never disables verification. */
function tlsInfo(hostname, port = 443, { timeoutMs = TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; try { sock.destroy(); } catch {} resolve(v); } };
    const sock = tls.connect({ host: hostname, port, servername: hostname, timeout: timeoutMs }, () => {
      const cert = sock.getPeerCertificate() || {};
      finish({
        ok: true,
        authorized: true,
        authError: null,
        validTo: cert.valid_to ? Date.parse(cert.valid_to) : null,
        issuer: cert.issuer ? (cert.issuer.O || cert.issuer.CN || null) : null,
      });
    });
    sock.on('timeout', () => finish({ ok: false, error: 'timeout' }));
    sock.on('error', (e) => {
      const code = e && e.code ? String(e.code) : 'error';
      if (CERT_ERRORS.has(code)) return finish({ ok: true, authorized: false, authError: code, validTo: null, expired: code === 'CERT_HAS_EXPIRED' });
      finish({ ok: false, error: code });
    });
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

/** Plain http GET of / without following redirects. */
function httpPlain(hostname, { timeoutMs = TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    const req = http.request({ host: hostname, port: 80, path: '/', method: 'GET', timeout: timeoutMs, headers: { Host: hostname, 'User-Agent': 'OverClaw-SecurityProbe/1 (read-only)' } }, (res) => {
      res.resume();
      resolve({ ok: true, status: res.statusCode, location: res.headers.location || null });
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'timeout' }); });
    req.on('error', (e) => resolve({ ok: false, error: e.code || 'error' }));
    req.end();
  });
}

/**
 * Turn raw observations into results keyed by runner. Pure, for tests.
 * Thresholds follow the catalog's pass, warn and fail text.
 */
function evaluate({ host, tlsRes, httpRes, plainRes, now = Date.now() }) {
  const out = {};
  const set = (runner, status, evidence, extra = {}) => { out[runner] = { status, evidence, ...extra }; };

  if (!tlsRes || !tlsRes.ok) {
    set('tls_expiry', 'unknown', `TLS handshake to ${host} did not complete (${(tlsRes && tlsRes.error) || 'no response'})`);
  } else if (tlsRes.expired) {
    set('tls_expiry', 'fail', `Certificate for ${host} has expired`, { critical: true });
  } else if (!tlsRes.authorized) {
    set('tls_expiry', 'fail', `Certificate for ${host} is not trusted: ${tlsRes.authError || 'unknown reason'}`);
  } else if (tlsRes.validTo) {
    const days = Math.floor((tlsRes.validTo - now) / DAY);
    const status = days > 30 ? 'pass' : days >= 15 ? 'warn' : 'fail';
    set('tls_expiry', status, `Certificate for ${host} expires ${new Date(tlsRes.validTo).toISOString().slice(0, 10)} (${days} days)`, days < 3 ? { critical: true } : {});
  } else {
    set('tls_expiry', 'unknown', 'Certificate expiry not readable');
  }

  if (!plainRes) {
    // not probed
  } else if (!plainRes.ok) {
    if (plainRes.error === 'ECONNREFUSED') set('https_redirect', 'pass', `Port 80 on ${host} refuses connections, so nothing is served over plain HTTP`);
    else set('https_redirect', 'unknown', `Plain HTTP GET to ${host} did not complete (${plainRes.error || 'no response'})`);
  } else {
    let loc = null;
    try { loc = plainRes.location ? new URL(plainRes.location, `http://${host}/`) : null; } catch { loc = null; }
    const toHttps = loc && loc.protocol === 'https:';
    const sameHost = loc && loc.hostname.replace(/^www\./, '') === String(host).replace(/:\d+$/, '').replace(/^www\./, '');
    const st = plainRes.status;
    if (toHttps && (st === 301 || st === 308)) set('https_redirect', sameHost ? 'pass' : 'warn', `http://${host}/ answers ${st} to ${loc.origin}`);
    else if (toHttps && (st === 302 || st === 307 || st === 303)) set('https_redirect', 'warn', `http://${host}/ answers ${st} (temporary) to ${loc.origin}`);
    else set('https_redirect', 'fail', `http://${host}/ answers ${st} with no redirect to https`);
  }

  if (!httpRes || !httpRes.ok) {
    for (const k of ['hsts', 'security_headers', 'version_disclosure']) set(k, 'unknown', `HTTPS GET did not complete (${(httpRes && httpRes.error) || 'no response'})`);
    return out;
  }
  const h = httpRes.headers || {};
  const where = `on ${httpRes.finalUrl} (HTTP ${httpRes.status})`;
  const hsts = String(h['strict-transport-security'] || '');
  const maxAge = Number((hsts.match(/max-age=(\d+)/i) || [])[1] || 0);
  set('hsts', !hsts ? 'fail' : maxAge >= 31536000 ? 'pass' : 'warn', hsts ? `Strict-Transport-Security max-age=${maxAge} ${where}` : `No Strict-Transport-Security header ${where}`);

  const csp = String(h['content-security-policy'] || '');
  const present = {
    'X-Content-Type-Options': /nosniff/i.test(String(h['x-content-type-options'] || '')),
    'frame protection': /frame-ancestors/i.test(csp) || /deny|sameorigin/i.test(String(h['x-frame-options'] || '')),
    'Referrer-Policy': !!h['referrer-policy'],
    'Content-Security-Policy': !!csp,
    'Permissions-Policy': !!h['permissions-policy'],
  };
  const have = Object.keys(present).filter(k => present[k]);
  const missing = Object.keys(present).filter(k => !present[k]);
  set('security_headers', have.length >= 4 ? 'pass' : have.length >= 2 ? 'warn' : 'fail',
    `${have.length} of 5 security headers ${where}${missing.length ? '; missing ' + missing.join(', ') : ''}`);

  const disclosed = ['server', 'x-powered-by'].map(k => [k, String(h[k] || '').trim()]).filter(([, v]) => v);
  const versioned = disclosed.filter(([, v]) => /\/\s*v?\d+(\.\d+)*/i.test(v) || /\b\d+\.\d+(\.\d+)?\b/.test(v));
  if (versioned.length) set('version_disclosure', 'fail', `Version disclosed ${where}: ${versioned.map(([k, v]) => `${k}: ${v.slice(0, 60)}`).join('; ')}`);
  else if (disclosed.length) set('version_disclosure', 'warn', `Product named without a version ${where}: ${disclosed.map(([k, v]) => `${k}: ${v.slice(0, 60)}`).join('; ')}`);
  else set('version_disclosure', 'pass', `No Server or X-Powered-By product ${where}`);
  return out;
}

/** Every enabled asset has a latest approval event that matches its state. */
function enablementIntegrity(store) {
  const bad = [];
  let enabled = 0;
  for (const a of store.listAssets()) {
    if (a.state !== 'monitored' && a.state !== 'active_defense') continue;
    enabled += 1;
    const ids = [a.id, ...JSON.parse(a.aliases || '[]')];
    const ev = store.db.prepare(`SELECT event, state_after FROM security_audit WHERE asset_id IN (${ids.map(() => '?').join(',')})
      AND event IN ('state_approved', 'state_revoked') ORDER BY seq DESC LIMIT 1`).get(...ids);
    if (!ev || ev.event !== 'state_approved' || ev.state_after !== a.state) bad.push(a.id);
  }
  return bad.length
    ? { status: 'fail', evidence: `${bad.length} enabled asset(s) without a matching approval event: ${bad.slice(0, 10).join(', ')}`, critical: true }
    : { status: 'pass', evidence: `${enabled} enabled asset(s), each with a matching approval event` };
}

async function probeAsset(asset, runners, deps = {}) {
  const getTls = deps.tlsInfo || tlsInfo;
  const getHead = deps.headOf || headOf;
  const getPlain = deps.httpPlain || httpPlain;
  let u;
  try { u = new URL(asset.url); } catch { return {}; }
  if (u.protocol !== 'https:') return {};
  const port = u.port ? Number(u.port) : 443;
  const wantPlain = runners.has('https_redirect') && port === 443;
  const [tlsRes, httpRes, plainRes] = await Promise.all([
    getTls(u.hostname, port), getHead(u.toString()), wantPlain ? getPlain(u.hostname) : Promise.resolve(null),
  ]);
  return evaluate({ host: u.host, tlsRes, httpRes, plainRes, now: deps.now ? deps.now() : Date.now() });
}

/**
 * Probe enabled assets with an https URL, for the catalog checks that apply
 * to each asset and have a runner OverClaw implements. Unknown results are
 * stored too, so the view shows the check ran; they never earn credit.
 * Returns the ids of assets with a fresh fail, so the caller can schedule
 * one confirming read.
 */
async function runProbes(store, deps = {}, { assetIds = null, maxFrequencySeconds = null } = {}) {
  const targets = store.listAssets().filter(a => (a.state === 'monitored' || a.state === 'active_defense') && (!assetIds || assetIds.includes(a.id)));
  let probed = 0; let stored = 0;
  const failing = new Set();
  for (const a of targets) {
    const checks = store.applicableChecks(a).filter(c => c.runner && (!maxFrequencySeconds || c.frequency_seconds <= maxFrequencySeconds));
    if (!checks.length) continue;
    const results = [];
    if (checks.some(c => c.runner === 'enablement_integrity')) {
      const r = enablementIntegrity(store);
      for (const c of checks.filter(x => x.runner === 'enablement_integrity')) results.push({ asset_id: a.id, check_id: c.id, read_source: 'overclaw', ...r });
    }
    const webRunners = new Set(checks.map(c => c.runner).filter(r => r !== 'enablement_integrity'));
    if (webRunners.size && a.url && a.url.startsWith('https://')) {
      probed += 1;
      const ev = await probeAsset(a, webRunners, deps);
      for (const c of checks) {
        const r = ev[c.runner];
        if (!r) continue;
        results.push({ asset_id: a.id, check_id: c.id, status: r.status, evidence: r.evidence, critical: !!r.critical, read_source: 'overclaw' });
      }
    }
    if (!results.length) continue;
    store.recordResults(results, { recordedBy: 'overclaw', source: 'overclaw_probe' });
    stored += results.length;
    if (results.some(r => r.status === 'fail')) failing.add(a.id);
  }
  return { probed, stored, failing: [...failing] };
}

module.exports = { evaluate, probeAsset, runProbes, enablementIntegrity, tlsInfo, headOf, httpPlain };
