'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const bcrypt = require('bcrypt');
const BrainStore = require('../lib/BrainStore');
const { createAuth } = require('../lib/auth');
const { SecurityStore, discoverAssets, normalizeCatalog, loadCatalog } = require('../lib/security');
const { evaluate, runProbes } = require('../lib/securityProbe');
const registerSecurityRoutes = require('../lib/securityRoutes');
const { auditCsv } = require('../lib/securityRoutes');

const KEY = 'test-agent-key-' + crypto.randomBytes(8).toString('hex');
const CATALOG = loadCatalog({ hostPath: null });

function fresh(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-security-'));
  const brain = new BrainStore(path.join(dir, 'brain.db'));
  const store = new SecurityStore(brain.db, { catalog: CATALOG, ...opts });
  return { brain, store };
}

function session(brain, username, role) {
  const id = 'u-' + username;
  brain.createUser({ id, username, passwordHash: bcrypt.hashSync('x', 4), role });
  const token = crypto.randomBytes(32).toString('hex');
  brain.createSession({ token, userId: id });
  return 'brain_session=' + token;
}

async function server(opts = {}) {
  const { brain, store } = fresh();
  const app = express();
  app.use(express.json());
  const auth = createAuth({ brainStore: brain, mcpApiKey: KEY, bcrypt, logger: { log() {}, warn() {} } });
  app.use(auth.gate);
  const agentAuth = (req, res, next) => (auth.bearerOk(req) ? next() : res.status(401).json({ ok: false, error: 'Unauthorized' }));
  app.set('views', path.join(__dirname, '..', 'views'));
  registerSecurityRoutes(app, { store, agentAuth, getApprovers: () => opts.approvers || [], logger: { log() {}, warn() {} } });
  const cookies = {
    owner: session(brain, 'owner', 'admin'),
    second: session(brain, 'second-admin', 'admin'),
    editor: session(brain, 'helper', 'editor'),
    viewer: session(brain, 'viewer', 'viewer'),
  };
  const srv = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = 'http://127.0.0.1:' + srv.address().port;
  async function call(method, url, { body, cookie, agent, key, headers = {} } = {}) {
    const h = { Accept: 'application/json', ...headers };
    if (body !== undefined) h['Content-Type'] = 'application/json';
    if (cookie) h.Cookie = cookie;
    if (agent) h['X-Agent-Name'] = agent;
    if (key) h.Authorization = 'Bearer ' + key;
    const r = await fetch(base + url, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    return { status: r.status, json, text, headers: r.headers };
  }
  return { brain, store, call, cookies, close: () => new Promise((r) => srv.close(r)) };
}

async function seedAndRequest(s, to = 'monitored') {
  const up = await s.call('POST', '/api/agent/security/assets', { key: KEY, agent: 'builder', body: { id: 'service:web', name: 'Web app', type: 'service', url: 'https://web.example.com/' } });
  assert.equal(up.status, 200, JSON.stringify(up.json));
  const rq = await s.call('POST', '/api/agent/security/requests', { key: KEY, agent: 'builder', body: { asset_id: 'service:web', to_state: to, reason: 'Start read-only checks' } });
  assert.equal(rq.status, 200, JSON.stringify(rq.json));
  return rq.json.request;
}

// ── Approval enforcement (server side) ──

test('agent key can request but never approve; only the owner session can', async () => {
  const s = await server();
  try {
    const req = await seedAndRequest(s);
    assert.equal(req.status, 'pending');
    assert.equal(s.store.getAsset('service:web').state, 'not_enabled');

    // 1. Agent key on the agent namespace: explicit refusal.
    let r = await s.call('POST', `/api/agent/security/requests/${req.id}/approve`, { key: KEY, agent: 'builder', body: {} });
    assert.equal(r.status, 403);
    // 2. Agent key on the dashboard route (the gate lets bearer keys through): refused.
    r = await s.call('POST', `/api/security/requests/${req.id}/approve`, { key: KEY, agent: 'builder', body: {} });
    assert.equal(r.status, 403);
    assert.match(r.json.error, /agent keys cannot approve/);
    // 3. Owner session cookie plus an agent key on the same request: refused.
    r = await s.call('POST', `/api/security/requests/${req.id}/approve`, { cookie: s.cookies.owner, key: KEY, body: {} });
    assert.equal(r.status, 403);
    // 4. No auth at all: the gate refuses.
    r = await s.call('POST', `/api/security/requests/${req.id}/approve`, { body: {} });
    assert.equal(r.status, 401);
    // 5. Viewer session: read-only login is refused by the gate.
    r = await s.call('POST', `/api/security/requests/${req.id}/approve`, { cookie: s.cookies.viewer, body: {} });
    assert.equal(r.status, 403);
    // 6. Editor session: can request, cannot approve.
    r = await s.call('POST', `/api/security/requests/${req.id}/approve`, { cookie: s.cookies.editor, body: {} });
    assert.equal(r.status, 403);
    assert.match(r.json.error, /owner account/);
    // 7. Cross-site browser request with the owner cookie: refused.
    r = await s.call('POST', `/api/security/requests/${req.id}/approve`, { cookie: s.cookies.owner, body: {}, headers: { 'Sec-Fetch-Site': 'cross-site' } });
    assert.equal(r.status, 403);
    // 8. Agent key cannot reject either.
    r = await s.call('POST', `/api/security/requests/${req.id}/reject`, { key: KEY, body: {} });
    assert.equal(r.status, 403);
    assert.equal(s.store.getAsset('service:web').state, 'not_enabled', 'nothing above changed state');
    assert.equal(s.store.getRequest(req.id).status, 'pending');

    // Owner session from the UI: approved, state changes.
    r = await s.call('POST', `/api/security/requests/${req.id}/approve`, { cookie: s.cookies.owner, body: { note: 'ok' }, headers: { 'Sec-Fetch-Site': 'same-origin' } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.asset.state, 'monitored');
    assert.equal(r.json.request.decided_by, 'owner');
    assert.equal(r.json.request.decided_via, 'owner_session');

    // A decided request cannot be approved again.
    r = await s.call('POST', `/api/security/requests/${req.id}/approve`, { cookie: s.cookies.owner, body: {} });
    assert.equal(r.status, 409);
  } finally { await s.close(); }
});

test('store refuses approval from any channel but the owner session', () => {
  const { store } = fresh();
  store.upsertAsset({ id: 'node:a', name: 'A', type: 'node' }, { recordedBy: 'builder' });
  const rq = store.requestStateChange({ asset_id: 'node:a', to_state: 'active_defense', reason: 'Harden SSH config' }, { requestedBy: 'builder', via: 'agent_key' });
  for (const via of ['agent_key', 'session', 'bearer', undefined]) {
    assert.throws(() => store.approveRequest(rq.id, { decidedBy: 'builder', via }), /only the owner/);
  }
  assert.equal(store.getAsset('node:a').state, 'not_enabled');
});

test('approver allow-list narrows which admin sessions can approve', async () => {
  const s = await server({ approvers: ['owner'] });
  try {
    const req = await seedAndRequest(s);
    let r = await s.call('POST', `/api/security/requests/${req.id}/approve`, { cookie: s.cookies.second, body: {} });
    assert.equal(r.status, 403);
    r = await s.call('POST', `/api/security/requests/${req.id}/approve`, { cookie: s.cookies.owner, body: {} });
    assert.equal(r.status, 200);
  } finally { await s.close(); }
});

test('assets cannot change state through upsert, and agent writes need the key and X-Agent-Name', async () => {
  const s = await server();
  try {
    let r = await s.call('POST', '/api/agent/security/assets', { agent: 'builder', body: { name: 'X', type: 'node' } });
    assert.equal(r.status, 401);
    r = await s.call('POST', '/api/agent/security/assets', { key: KEY, body: { name: 'X', type: 'node' } });
    assert.equal(r.status, 400);
    r = await s.call('POST', '/api/agent/security/assets', { key: KEY, agent: 'Builder · Engineer', body: { name: 'Box One', type: 'node', state: 'monitored' } });
    assert.equal(r.status, 403);
    r = await s.call('POST', '/api/agent/security/assets', { key: KEY, agent: 'Builder · Engineer', body: { assets: [{ name: 'Box One', type: 'node', owner: 'ops' }, { id: 'app:site', name: 'Site', type: 'app', url: 'https://site.example/' }] } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.assets[0].id, 'node:box-one');
    assert.equal(r.json.assets[0].recorded_by, 'builder');
    assert.equal(r.json.assets[0].state, 'not_enabled');
    r = await s.call('POST', '/api/agent/security/assets', { key: KEY, agent: 'builder', body: { name: 'Bad', type: 'app', url: 'https://user:pw@site.example/' } });
    assert.equal(r.status, 400);
    r = await s.call('POST', '/api/agent/security/assets', { key: KEY, agent: 'builder', body: { name: 'Bad', type: 'app', discovery_source: 'registry' } });
    assert.equal(r.status, 400);
  } finally { await s.close(); }
});

// ── Audit log ──

test('audit log is append-only at the database and has no edit route', async () => {
  const s = await server();
  try {
    const req = await seedAndRequest(s);
    await s.call('POST', `/api/security/requests/${req.id}/approve`, { cookie: s.cookies.owner, body: {} });
    const rows = s.store.listAudit();
    const events = rows.map(r => r.event).reverse();
    assert.deepEqual(events, ['asset_added', 'state_requested', 'state_approved']);
    const approved = rows[0];
    assert.equal(approved.requested_by, 'builder');
    assert.equal(approved.approver, 'owner');
    assert.equal(approved.state_before, 'not_enabled');
    assert.equal(approved.state_after, 'monitored');
    assert.equal(approved.reason, 'Start read-only checks');
    assert.ok(approved.ts > 0);
    assert.throws(() => s.brain.db.prepare('UPDATE security_audit SET approver = ?').run('someone'), /append-only/);
    assert.throws(() => s.brain.db.prepare('DELETE FROM security_audit').run(), /append-only/);
    for (const [m, u] of [['DELETE', '/api/security/audit'], ['PUT', '/api/security/audit'], ['PATCH', '/api/security/audit'], ['DELETE', `/api/security/audit/${approved.id}`], ['POST', '/api/agent/security/audit']]) {
      const r = await s.call(m, u, { cookie: s.cookies.owner, key: m === 'POST' ? KEY : undefined, body: {} });
      assert.equal(r.status, 404, `${m} ${u} should not exist`);
    }
    assert.equal(s.store.listAudit().length, 3);

    const csv = await s.call('GET', '/api/security/audit/export?format=csv', { cookie: s.cookies.viewer });
    assert.equal(csv.status, 200);
    assert.match(csv.headers.get('content-type'), /text\/csv/);
    assert.match(csv.headers.get('content-disposition'), /attachment/);
    assert.match(csv.text.split('\r\n')[0], /^seq,id,ts_iso,event,asset_id,request_id,actor,actor_via,requested_by,approver,reason,state_before,state_after,detail$/);
    assert.equal(csv.text.trim().split('\r\n').length, 4);
    const js = await s.call('GET', '/api/security/audit/export?format=json', { key: KEY });
    assert.equal(js.status, 200);
    assert.equal(js.json.count, 3);
  } finally { await s.close(); }
});

test('csv export neutralizes spreadsheet formulas', () => {
  const out = auditCsv([{ seq: 1, id: 'a', ts: 0, event: 'state_requested', reason: '=HYPERLINK("x")', actor: 'a', actor_via: 'agent_key' }]);
  assert.match(out, /"'=HYPERLINK\(""x""\)"/);
});

// ── Scoring ──

test('not enabled assets are unmonitored with no score; enabled assets score only from current results', () => {
  let t = Date.parse('2026-12-05T12:00:00Z');
  const { store } = fresh({ now: () => t });
  store.upsertAsset({ id: 'service:a', name: 'A', type: 'service', url: 'https://a.example/' }, { recordedBy: 'builder' });
  store.upsertAsset({ id: 'node:b', name: 'B', type: 'node' }, { recordedBy: 'builder' });
  let p = store.portfolio();
  assert.equal(p.score, null);
  assert.equal(p.coverage, 0);
  assert.equal(p.totals.enabled, 0);
  assert.ok(p.assets.every(a => a.status === 'unmonitored' && a.score === null));

  assert.throws(() => store.recordResults([{ asset_id: 'service:a', check_id: 'hdr_hsts', status: 'pass' }], { recordedBy: 'x', source: 'agent' }), /not enabled/);

  const rq = store.requestStateChange({ asset_id: 'service:a', to_state: 'monitored', reason: 'Turn on checks' }, { requestedBy: 'builder', via: 'agent_key' });
  store.approveRequest(rq.id, { decidedBy: 'owner', via: 'owner_session' });
  p = store.portfolio();
  assert.equal(p.coverage, 50);
  assert.equal(p.score, null, 'enabled but no results yet is not a score');
  assert.equal(p.assets.find(a => a.id === 'service:a').status, 'awaiting_checks');

  assert.throws(() => store.recordResults([{ asset_id: 'service:a', check_id: 'tls_valid', status: 'fail' }], { recordedBy: 'x', source: 'agent' }), /evidence/);
  store.recordResults([
    { asset_id: 'service:a', check_id: 'tls_valid', status: 'pass', evidence: 'trusted' },      // w3
    { asset_id: 'service:a', check_id: 'hdr_hsts', status: 'fail', evidence: 'no HSTS header' }, // w2
    { asset_id: 'service:a', check_id: 'hdr_referrer', status: 'warn', evidence: 'no Referrer-Policy' }, // w0.5
  ], { recordedBy: 'x', source: 'agent' });
  p = store.portfolio();
  // (3*1 + 2*0 + 0.5*0.5) / 5.5 = 0.5909
  assert.equal(p.score, 59);
  const findings = p.findings;
  assert.equal(findings.length, 2);
  assert.equal(findings.find(f => f.check_id === 'hdr_hsts').alertable, true);
  assert.equal(findings.find(f => f.check_id === 'hdr_referrer').alertable, false);
  assert.equal(p.assets.find(a => a.id === 'node:b').score, null);

  // 49 hours later the 48h checks are stale: no score, no findings, no alerts.
  t += 49 * 3600e3;
  p = store.portfolio();
  assert.equal(p.score, null);
  assert.equal(p.findings.length, 0);
});

test('secrets are redacted from evidence and descriptions', () => {
  const { store } = fresh();
  store.upsertAsset({ id: 'app:x', name: 'X', type: 'app', description: 'api_key=abcd1234efgh5678 deployed' }, { recordedBy: 'b' });
  assert.doesNotMatch(store.getAsset('app:x').description, /abcd1234/);
  const rq = store.requestStateChange({ asset_id: 'app:x', to_state: 'monitored', reason: 'enable it please' }, { requestedBy: 'b', via: 'agent_key' });
  store.approveRequest(rq.id, { decidedBy: 'owner', via: 'owner_session' });
  store.recordResults([{ asset_id: 'app:x', check_id: 'secrets_exposure', status: 'fail', evidence: 'Found token ghp_' + 'a'.repeat(36) + ' in logs' }], { recordedBy: 'b', source: 'agent' });
  const ev = store.portfolio().findings[0].evidence;
  assert.doesNotMatch(ev, /ghp_a/);
  assert.match(ev, /redacted/);
});

test('hardening writes are blocked unless the asset is approved for Active Defense', async () => {
  const s = await server();
  try {
    await seedAndRequest(s, 'monitored');
    const body = { asset_id: 'service:web', change: 'Disable password SSH', before: 'PasswordAuthentication yes', after: 'PasswordAuthentication no', rollback: 'Set it back to yes and reload sshd' };
    let r = await s.call('POST', '/api/agent/security/hardening', { key: KEY, agent: 'builder', body });
    assert.equal(r.status, 403);
    const pending = s.store.listRequests({ status: 'pending' })[0];
    await s.call('POST', `/api/security/requests/${pending.id}/approve`, { cookie: s.cookies.owner, body: {} });
    r = await s.call('POST', '/api/security/requests', { cookie: s.cookies.owner, body: { asset_id: 'service:web', to_state: 'active_defense', reason: 'Allow hardening' } });
    assert.equal(r.status, 200);
    await s.call('POST', `/api/security/requests/${r.json.request.id}/approve`, { cookie: s.cookies.owner, body: {} });
    r = await s.call('POST', '/api/agent/security/hardening', { key: KEY, agent: 'builder', body: { ...body, rollback: '' } });
    assert.equal(r.status, 400);
    r = await s.call('POST', '/api/agent/security/hardening', { key: KEY, agent: 'builder', body });
    assert.equal(r.status, 200);
    assert.equal(r.json.hardening.agent, 'builder');
    assert.ok(s.store.listAudit().some(a => a.event === 'hardening_write'));
  } finally { await s.close(); }
});

test('requests: one pending per asset, requester can cancel, others cannot', () => {
  const { store } = fresh();
  store.upsertAsset({ id: 'node:a', name: 'A', type: 'node' }, { recordedBy: 'b' });
  const rq = store.requestStateChange({ asset_id: 'node:a', to_state: 'monitored', reason: 'enable it please' }, { requestedBy: 'builder', via: 'agent_key' });
  assert.throws(() => store.requestStateChange({ asset_id: 'node:a', to_state: 'active_defense', reason: 'and more' }, { requestedBy: 'other', via: 'agent_key' }), /already pending/);
  assert.throws(() => store.requestStateChange({ asset_id: 'node:a', to_state: 'not_enabled', reason: 'noop please' }, { requestedBy: 'x', via: 'agent_key' }), /already pending|already not_enabled/);
  assert.throws(() => store.cancelRequest(rq.id, { by: 'other', via: 'agent_key' }), /only the requester/);
  assert.equal(store.cancelRequest(rq.id, { by: 'builder', via: 'agent_key' }).status, 'cancelled');
  assert.equal(store.getAsset('node:a').state, 'not_enabled');
  assert.throws(() => store.requestStateChange({ asset_id: 'node:a', to_state: 'monitored', reason: 'x' }, { requestedBy: 'x', via: 'agent_key' }), /reason/);
});

test('daily snapshots keep one row per day', () => {
  let t = Date.parse('2026-12-05T15:00:00Z');
  const { store } = fresh({ now: () => t });
  store.upsertAsset({ id: 'node:a', name: 'A', type: 'node' }, { recordedBy: 'b' });
  store.snapshot();
  t += 3600e3; store.snapshot();
  t += 24 * 3600e3; store.snapshot();
  const tr = store.trend({ days: 30 });
  assert.equal(tr.length, 2);
  assert.equal(tr[0].day, '2026-12-05');
  assert.equal(tr[0].score, null);
  assert.equal(tr[0].coverage, 0);
});

// ── Discovery and probes ──

test('discovery builds nodes and platforms from instance nodes, registry and heartbeats', () => {
  const rows = discoverAssets({
    instanceNodes: [{ name: 'Server-1', os: 'Linux', hbKey: 'Runner' }],
    registry: [
      { nickname: 'a', platform: 'Hosted Bot', status: 'Active' },
      { nickname: 'b', platform: 'Desktop Tool (Laptop-1)', status: 'Active' },
      { nickname: 'c', platform: 'Old Tool (Server-9)', status: 'Retired 2026-12-01' },
    ],
    heartbeats: [{ machine: 'Runner', date: '2026-12-05T10:00' }, { machine: 'Laptop-1', date: '2026-12-04' }],
    operator: 'Operator',
  });
  const ids = rows.map(r => r.id).sort();
  assert.deepEqual(ids, ['node:laptop-1', 'node:server-1', 'platform:desktop-tool', 'platform:hosted-bot']);
  assert.ok(rows.find(r => r.id === 'node:server-1').last_seen_at > 0);
  const { store } = fresh();
  for (const { source, ...b } of rows) store.discoverAsset(b, { source });
  for (const { source, ...b } of rows) assert.equal(store.discoverAsset(b, { source }).created, false);
  assert.equal(store.listAssets().length, 4);
  assert.ok(store.listAssets().every(a => a.state === 'not_enabled'));
});

test('probe evaluation: unreachable is unknown, never fail', () => {
  const now = Date.parse('2026-12-05T00:00:00Z');
  const ok = evaluate({ host: 'a.example', now,
    tlsRes: { ok: true, authorized: true, validTo: now + 20 * 864e5, issuer: 'CA' },
    httpRes: { ok: true, status: 200, finalUrl: 'https://a.example/', headers: { 'strict-transport-security': 'max-age=31536000', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY' } } });
  const by = Object.fromEntries(ok.map(r => [r.check_id, r.status]));
  assert.deepEqual(by, { tls_valid: 'pass', tls_expiry: 'warn', hdr_hsts: 'pass', hdr_nosniff: 'pass', hdr_frame: 'pass', hdr_csp: 'fail', hdr_referrer: 'warn' });
  const down = evaluate({ host: 'a.example', now, tlsRes: { ok: false, error: 'ETIMEDOUT' }, httpRes: { ok: false, error: 'timeout' } });
  assert.ok(down.every(r => r.status === 'unknown'));
  const expired = evaluate({ host: 'a.example', now, tlsRes: { ok: true, authorized: false, authError: 'CERT_HAS_EXPIRED', expired: true }, httpRes: { ok: false, error: 'CERT_HAS_EXPIRED' } });
  assert.equal(expired.find(r => r.check_id === 'tls_valid').status, 'fail');
  assert.equal(expired.find(r => r.check_id === 'tls_expiry').status, 'fail');
});

test('probes only touch enabled https assets', async () => {
  const { store } = fresh();
  store.upsertAsset({ id: 'service:on', name: 'On', type: 'service', url: 'https://on.example/' }, { recordedBy: 'b' });
  store.upsertAsset({ id: 'service:off', name: 'Off', type: 'service', url: 'https://off.example/' }, { recordedBy: 'b' });
  const rq = store.requestStateChange({ asset_id: 'service:on', to_state: 'monitored', reason: 'enable it please' }, { requestedBy: 'b', via: 'agent_key' });
  store.approveRequest(rq.id, { decidedBy: 'owner', via: 'owner_session' });
  const touched = [];
  const deps = {
    tlsInfo: async (h) => { touched.push(h); return { ok: true, authorized: true, validTo: Date.now() + 90 * 864e5 }; },
    headOf: async (u) => ({ ok: true, status: 200, finalUrl: u, headers: { 'strict-transport-security': 'max-age=31536000' } }),
  };
  const r = await runProbes(store, deps);
  assert.deepEqual(touched, ['on.example']);
  assert.equal(r.probed, 1);
  assert.equal(r.stored, 7);
  assert.ok(store.portfolio().score > 0);
});

test('catalog is data-driven and marked provisional', () => {
  assert.equal(CATALOG.provisional, true);
  const cats = new Set(CATALOG.checks.map(c => c.category));
  for (const c of ['patches', 'network', 'tls', 'auth', 'secrets', 'backups', 'dependencies', 'logging', 'http_headers']) assert.ok(cats.has(c), c);
  const n = normalizeCatalog({ checks: [{ id: 'x', weight: -1 }, { id: 'x' }, { id: 'Bad Id' }] }, 'test');
  assert.equal(n.checks.length, 1);
  assert.equal(n.checks[0].weight, 1);
});

test('portfolio read works for a viewer and reports who can approve', async () => {
  const s = await server();
  try {
    await seedAndRequest(s);
    let r = await s.call('GET', '/api/security/portfolio', { cookie: s.cookies.viewer });
    assert.equal(r.status, 200);
    assert.equal(r.json.viewer.canApprove, false);
    assert.equal(r.json.pending_requests, 1);
    r = await s.call('GET', '/api/security/portfolio', { cookie: s.cookies.owner });
    assert.equal(r.json.viewer.canApprove, true);
    r = await s.call('GET', '/api/security/portfolio', { key: KEY });
    assert.equal(r.json.viewer.canApprove, false);
    r = await s.call('GET', '/api/security/portfolio', {});
    assert.equal(r.status, 401);
  } finally { await s.close(); }
});
