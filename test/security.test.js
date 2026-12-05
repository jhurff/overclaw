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
const { SecurityStore, discoverAssets, normalizeCatalog, loadCatalog, scoreAsset, DEFAULT_SCORING, isPublicHttpUrl, hasAccessText } = require('../lib/security');
const { evaluate, runProbes, enablementIntegrity } = require('../lib/securityProbe');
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
  const { brain, store } = fresh(opts);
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
  const rq = store.requestStateChange({ asset_id: 'node:a', to_state: 'monitored', reason: 'Watch SSH config' }, { requestedBy: 'builder', via: 'agent_key' });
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
    assert.match(csv.text.split('\r\n')[0], /^id,ts,ts_utc,event_type,actor_kind,actor_name,session_ref,asset_id,asset_type,from_state,to_state,action_id,approved_by,approved_at,approval_mode,approval_ref,result_status,request_id,requested_by,reason,detail,prev_hash,hash$/);
    assert.equal(csv.text.trim().split('\r\n').length, 4);
    const js = await s.call('GET', '/api/security/audit/export?format=json', { key: KEY });
    assert.equal(js.status, 200);
    assert.equal(js.json.count, 3);
    assert.equal(js.json.chain.ok, true);
    // Catalog audit schema: event types, actor kinds, approval block, hash chain.
    const recs = js.json.audit;
    assert.deepEqual(recs.map(r => r.event_type), ['asset.added', 'enablement.requested', 'enablement.approved']);
    assert.deepEqual(recs.map(r => r.actor.kind), ['agent', 'agent', 'human']);
    assert.equal(recs[2].approval.approved_by, 'owner');
    assert.equal(recs[2].approval.approval_ref, req.id);
    assert.match(recs[2].actor.session_ref, /^sess_[0-9a-f]{12}$/);
    assert.doesNotMatch(JSON.stringify(recs), new RegExp(s.cookies.owner.split('=')[1]));
    assert.match(recs[2].ts, /^2\d{3}-\d\d-\d\dT\d\d:\d\d:\d\d[-+]\d\d:\d\d$/);
    assert.equal(recs[0].prev_hash, null);
    assert.equal(recs[1].prev_hash, recs[0].hash);
    assert.equal(recs[2].prev_hash, recs[1].hash);
    assert.match(recs[2].ulid || recs[2].id, /^[0-9A-HJKMNP-TV-Z]{26}$/);
  } finally { await s.close(); }
});

test('csv export neutralizes spreadsheet formulas', () => {
  const out = auditCsv([{ id: 'a', ts: '2026-12-05T07:00:00-05:00', event_type: 'enablement.requested', reason: '=HYPERLINK("x")', actor: { kind: 'agent', name: 'a' }, result: { status: 'n/a' } }]);
  assert.match(out, /"'=HYPERLINK\(""x""\)"/);
});

// ── Result validation order ──

test('a fail with no evidence is a 400 even on a not-enabled asset', async () => {
  const s = await server();
  try {
    await s.call('POST', '/api/agent/security/assets', { key: KEY, agent: 'builder', body: { id: 'service:web', name: 'Web', type: 'service' } });
    let r = await s.call('POST', '/api/agent/security/results', { key: KEY, agent: 'builder', body: { asset_id: 'service:web', check_id: 'WEB-04', status: 'fail' } });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /evidence/);
    // With evidence it reaches the state check: 409 because the asset is not enabled.
    r = await s.call('POST', '/api/agent/security/results', { key: KEY, agent: 'builder', body: { asset_id: 'service:web', check_id: 'WEB-04', status: 'fail', evidence: 'no HSTS header' } });
    assert.equal(r.status, 409);
  } finally { await s.close(); }
});

test('a result with no asset_id is a 400, not a 404', async () => {
  const s = await server();
  try {
    let r = await s.call('POST', '/api/agent/security/results', { key: KEY, agent: 'builder', body: { check_id: 'WEB-04', status: 'pass' } });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /asset_id is required/);
    assert.doesNotMatch(r.json.error, /undefined/);
    r = await s.call('POST', '/api/agent/security/results', { key: KEY, agent: 'builder', body: {} });
    assert.equal(r.status, 400);
    r = await s.call('POST', '/api/agent/security/results', { key: KEY, agent: 'builder', body: { asset_id: 'service:nope', check_id: 'WEB-04', status: 'pass' } });
    assert.equal(r.status, 404);
  } finally { await s.close(); }
});

// ── Scoring (pure) ──

const MIN = 60 * 1000;
const NOW = Date.parse('2026-12-05T12:00:00Z');
function ck(id, weight, extra = {}) {
  return { id, name: id, category: 'T', weight, critical: false, frequency_seconds: 3600, soc2: [], nist_csf: [], nist_ai_rmf: [], applies_to: ['all'], ...extra };
}
function res(status, agoMin, extra = {}) {
  return { status, observed_at: NOW - agoMin * MIN, evidence: status === 'fail' ? 'seen' : null, source: 'agent', read_source: 'box', asset_id: 'a', ...extra };
}
function score(checks, results) {
  const recent = new Map(Object.entries(results));
  return scoreAsset({ checks, recent, now: NOW, scoring: DEFAULT_SCORING, enabled: true });
}

test('asset score: weighted credit over fresh checks (pass 1, warn 0.5, excepted 0.5, fail 0)', () => {
  const checks = [ck('A', 4), ck('B', 2), ck('C', 2), ck('D', 2)];
  const r = score(checks, { A: [res('pass', 1)], B: [res('warn', 1)], C: [res('excepted', 1, { exception_id: 'X1' })], D: [res('fail', 1)] });
  // (4*1 + 2*0.5 + 2*0.5 + 2*0) / 10 = 60
  assert.equal(r.summary.known, 60);
  assert.equal(r.summary.score, 60);
  assert.equal(r.summary.band, 'weak');
  assert.equal(r.summary.confidence, 1);
  assert.equal(r.summary.cap, null);
});

test('caps: critical fail at 59, two heavy fails at 69, one heavy fail at 79; warn and excepted never cap', () => {
  const many = [ck('H', 8), ck('G', 9), ...Array.from({ length: 10 }, (_, i) => ck('P' + i, 10))];
  const passAll = Object.fromEntries(many.map(c => [c.id, [res('pass', 1)]]));
  let r = score(many, passAll);
  assert.equal(r.summary.score, 100);
  r = score(many, { ...passAll, H: [res('fail', 1)] });
  assert.equal(r.summary.cap.cap, 79);
  assert.equal(r.summary.score, 79);
  r = score(many, { ...passAll, H: [res('fail', 1)], G: [res('fail', 1)] });
  assert.equal(r.summary.cap.cap, 69);
  assert.equal(r.summary.score, 69);
  const crit = [ck('K', 2, { critical: true }), ...many];
  r = score(crit, { ...passAll, K: [res('fail', 1)] });
  assert.equal(r.summary.cap.cap, 59);
  assert.equal(r.summary.score, 59);
  // A runner-flagged critical_when fail caps too.
  const cw = [ck('W', 2, { critical_when: 'expired' }), ...many];
  r = score(cw, { ...passAll, W: [res('fail', 1, { critical: 1 })] });
  assert.equal(r.summary.score, 59);
  // Warn on a critical check and an excepted heavy check: no cap.
  r = score(crit, { ...passAll, K: [res('warn', 1)], H: [res('excepted', 1, { exception_id: 'X' })] });
  assert.equal(r.summary.cap, null);
  // The cap never raises a score that is already lower.
  const low = [ck('K', 10, { critical: true }), ck('Z', 10)];
  r = score(low, { K: [res('fail', 1)], Z: [res('fail', 1)] });
  assert.equal(r.summary.score, 0);
});

test('confidence under 0.6 scores the capped floor and marks it provisional', () => {
  const checks = [ck('A', 2), ck('B', 8)];
  const r = score(checks, { A: [res('pass', 1)] });
  assert.equal(r.summary.known, 100);
  assert.equal(r.summary.floor, 20);
  assert.equal(r.summary.confidence, 0.2);
  assert.equal(r.summary.provisional, true);
  assert.equal(r.summary.score, 20);
  const none = score(checks, {});
  assert.equal(none.summary.score, null, 'no evaluated checks is no score, not zero');
  assert.equal(none.summary.status, 'awaiting_checks');
});

test('staleness: a result older than 2x the check frequency is unknown, earns nothing and never alerts', () => {
  const checks = [ck('A', 8, { critical: true }), ck('B', 2)];
  const fresh = score(checks, { A: [res('fail', 30), res('fail', 60)], B: [res('pass', 1)] });
  assert.equal(fresh.summary.cap.cap, 59);
  assert.equal(fresh.findings[0].alertable, true);
  // 1h frequency: 121 minutes old is stale.
  const stale = score(checks, { A: [res('fail', 121), res('fail', 150)], B: [res('pass', 1)] });
  const row = stale.rows.find(x => x.check_id === 'A');
  assert.equal(row.status, 'unknown');
  assert.equal(row.fresh, false);
  assert.equal(stale.findings.length, 0);
  assert.equal(stale.summary.cap, null, 'a stale fail does not cap');
  assert.equal(stale.summary.counts.stale, 1);
  assert.equal(stale.summary.coverage.fresh, 1);
  // Exactly 2x is still fresh.
  const edge = score(checks, { A: [res('pass', 120)], B: [res('pass', 1)] });
  assert.equal(edge.rows.find(x => x.check_id === 'A').fresh, true);
});

test('second read: a fail alerts only when an earlier fail at least 5 minutes before confirms it', () => {
  const checks = [ck('A', 7), ck('L', 6), ck('C', 3, { critical: true })];
  // One read: a finding, awaiting confirmation, not alertable.
  let r = score(checks, { A: [res('fail', 1)] });
  let f = r.findings.find(x => x.check_id === 'A');
  assert.equal(f.alertable, false);
  assert.equal(f.awaiting_confirmation, true);
  // Second read only 3 minutes apart: still not confirmed.
  r = score(checks, { A: [res('fail', 1), res('fail', 4)] });
  assert.equal(r.findings[0].alertable, false);
  // 5 minutes apart: confirmed and alertable.
  r = score(checks, { A: [res('fail', 1), res('fail', 6)] });
  f = r.findings[0];
  assert.equal(f.confirmed, true);
  assert.equal(f.alertable, true);
  assert.match(f.alert_key, /^a\|A\|/);
  // A pass in between breaks the confirmation.
  r = score(checks, { A: [res('fail', 1), res('pass', 10)] });
  assert.equal(r.findings[0].alertable, false);
  // Confirmed but weight 6 and not critical: shown, never alerts.
  r = score(checks, { L: [res('fail', 1), res('fail', 10)] });
  assert.equal(r.findings[0].confirmed, true);
  assert.equal(r.findings[0].alertable, false);
  // Critical with low weight alerts once confirmed.
  r = score(checks, { C: [res('fail', 1), res('fail', 10)] });
  assert.equal(r.findings[0].alertable, true);
  // Warn and excepted never alert.
  r = score(checks, { A: [res('warn', 1), res('warn', 10)], C: [res('excepted', 1, { exception_id: 'X' }), res('excepted', 10, { exception_id: 'X' })] });
  assert.ok(r.findings.every(x => !x.alertable));
  // Independent confirmation is reported when the reads came from different places.
  r = score(checks, { A: [res('fail', 1, { read_source: 'mbp' }), res('fail', 10, { read_source: 'box' })] });
  assert.equal(r.rows.find(x => x.check_id === 'A').independent_confirm, true);
});

// ── Portfolio scoring and coverage (store) ──

function enable(store, id, to = 'monitored') {
  const rq = store.requestStateChange({ asset_id: id, to_state: to, reason: 'test enablement' }, { requestedBy: 'builder', via: 'agent_key' });
  store.approveRequest(rq.id, { decidedBy: 'owner', via: 'owner_session' });
}

test('portfolio: tier-weighted average over in-scope enabled assets, capped at 69 by a tier 1 asset at 59 or below', () => {
  let t = NOW;
  const { store } = fresh({ now: () => t });
  store.upsertAsset({ id: 'service:t1', name: 'T1', type: 'service', tier: 1 }, { recordedBy: 'b' });
  store.upsertAsset({ id: 'service:t3', name: 'T3', type: 'service', tier: 3 }, { recordedBy: 'b' });
  store.upsertAsset({ id: 'service:off', name: 'Off', type: 'service', tier: 1 }, { recordedBy: 'b' });
  store.upsertAsset({ id: 'service:oos', name: 'Out', type: 'service', tier: 1, in_scope: false }, { recordedBy: 'b' });
  let p = store.portfolio();
  assert.equal(p.score, null);
  assert.equal(p.totals.in_scope, 3);
  assert.equal(p.coverage_detail.asset_pct, 0);
  enable(store, 'service:t1'); enable(store, 'service:t3');
  const web = ['WEB-01', 'WEB-03', 'WEB-04', 'WEB-05', 'WEB-06'];
  const all = (id, st) => web.map(c => ({ asset_id: id, check_id: c, status: st, evidence: 'observed' }));
  // Only the 5 web checks report; SEC-01, BAK-01, DEP-01 and OC-01 stay unknown.
  store.recordResults(all('service:t1', 'pass'), { recordedBy: 'x', source: 'agent' });
  store.recordResults(all('service:t3', 'warn'), { recordedBy: 'x', source: 'agent' });
  p = store.portfolio();
  const t1 = p.assets.find(a => a.id === 'service:t1');
  const t3 = p.assets.find(a => a.id === 'service:t3');
  assert.equal(t1.known, 100);
  assert.equal(t3.known, 50);
  // Applicable weight 25 web + SEC-01 10 + BAK-01 8 + DEP-01 7 + OC-01 8 = 58;
  // evaluated 25 -> confidence 0.431, so the score is the provisional floor.
  assert.equal(t1.confidence, 0.431);
  assert.equal(t1.provisional, true);
  assert.equal(t1.score, 43.1);
  assert.equal(t3.score, 21.6);
  // (3*43.1 + 1*21.6) / 4 = 37.725
  assert.equal(p.score, 37.7);
  assert.equal(p.cap.applied, false, 'already under 69');
  // Coverage: 2 of 3 in-scope assets; tier weighted (3+1)/(3+1+3).
  assert.equal(p.coverage_detail.asset_pct, 66.7);
  assert.equal(p.coverage_detail.asset_pct_tier_weighted, 57.1);
  // Fresh results / applicable checks on enabled assets: 10 of 18 (9 each).
  assert.equal(p.coverage_detail.checks_applicable, 18);
  assert.equal(p.coverage_detail.checks_fresh, 10);
  assert.equal(p.coverage_detail.check_pct, 55.6);
  assert.equal(p.assets.find(a => a.id === 'service:off').score, null);

  // Fill the rest so both are confident, then fail a critical check on tier 1.
  const rest = (id, st) => ['SEC-01', 'BAK-01', 'DEP-01', 'OC-01'].map(c => ({ asset_id: id, check_id: c, status: st, evidence: 'observed' }));
  t += MIN;
  store.recordResults(rest('service:t1', 'pass'), { recordedBy: 'x', source: 'agent' });
  store.recordResults([...all('service:t3', 'pass'), ...rest('service:t3', 'pass')], { recordedBy: 'x', source: 'agent' });
  t += MIN;
  p = store.portfolio();
  assert.equal(p.score, 100);
  store.recordResults([{ asset_id: 'service:t1', check_id: 'SEC-01', status: 'fail', evidence: 'token in a log line (redacted)' }], { recordedBy: 'x', source: 'agent' });
  p = store.portfolio();
  const capped = p.assets.find(a => a.id === 'service:t1');
  assert.equal(capped.score, 59);
  // Raw (3*59 + 1*100) / 4 = 69.25 -> capped to 69.
  assert.equal(p.score, 69);
  assert.equal(p.cap.applied, true);
  assert.equal(p.assets[0].tier, 1, 'sorted by tier first');
});

test('excepted results need a catalog exception that covers the check', () => {
  const cat = normalizeCatalog({ ...JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'security-checks.json'), 'utf8')),
    exceptions: [{ id: 'X-ONE', text: 'accepted', checks_touched: ['WEB-04'] }] }, 'test');
  const { store } = fresh({ catalog: cat });
  store.upsertAsset({ id: 'service:a', name: 'A', type: 'service' }, { recordedBy: 'b' });
  enable(store, 'service:a');
  assert.throws(() => store.recordResults([{ asset_id: 'service:a', check_id: 'WEB-04', status: 'excepted' }], { recordedBy: 'x', source: 'agent' }), /exception_id/);
  assert.throws(() => store.recordResults([{ asset_id: 'service:a', check_id: 'WEB-04', status: 'excepted', exception_id: 'NOPE' }], { recordedBy: 'x', source: 'agent' }), /unknown exception/);
  assert.throws(() => store.recordResults([{ asset_id: 'service:a', check_id: 'WEB-05', status: 'excepted', exception_id: 'X-ONE' }], { recordedBy: 'x', source: 'agent' }), /does not cover/);
  store.recordResults([{ asset_id: 'service:a', check_id: 'WEB-04', status: 'excepted', exception_id: 'X-ONE' }], { recordedBy: 'x', source: 'agent' });
  assert.throws(() => store.recordResults([{ asset_id: 'service:a', check_id: 'HOST-02', status: 'pass' }], { recordedBy: 'x', source: 'agent' }), /does not apply/);
});

test('not enabled assets are unmonitored with no score and no results', () => {
  const { store } = fresh();
  store.upsertAsset({ id: 'service:a', name: 'A', type: 'service', url: 'https://a.example/' }, { recordedBy: 'builder' });
  const p = store.portfolio();
  assert.ok(p.assets.every(a => a.status === 'unmonitored' && a.score === null));
  assert.throws(() => store.recordResults([{ asset_id: 'service:a', check_id: 'WEB-04', status: 'pass' }], { recordedBy: 'x', source: 'agent' }), /not enabled/);
});

test('secrets are redacted from evidence and descriptions', () => {
  const { store } = fresh();
  store.upsertAsset({ id: 'app:x', name: 'X', type: 'app', description: 'api_key=abcd1234efgh5678 deployed' }, { recordedBy: 'b' });
  assert.doesNotMatch(store.getAsset('app:x').description, /abcd1234/);
  enable(store, 'app:x');
  store.recordResults([{ asset_id: 'app:x', check_id: 'SEC-01', status: 'fail', evidence: 'Found token ghp_' + 'a'.repeat(36) + ' in logs' }], { recordedBy: 'b', source: 'agent' });
  const ev = store.portfolio().findings[0].evidence;
  assert.doesNotMatch(ev, /ghp_a/);
  assert.match(ev, /redacted/);
});

test('Active Defense needs Monitored first; hardening writes need Active Defense', async () => {
  const s = await server();
  try {
    await s.call('POST', '/api/agent/security/assets', { key: KEY, agent: 'builder', body: { id: 'service:web', name: 'Web', type: 'service' } });
    let r = await s.call('POST', '/api/agent/security/requests', { key: KEY, agent: 'builder', body: { asset_id: 'service:web', to_state: 'active_defense', reason: 'Skip ahead' } });
    assert.equal(r.status, 409);
    assert.match(r.json.error, /Monitored first/);
    r = await s.call('POST', '/api/agent/security/assets/service:web/enable-request', { key: KEY, agent: 'builder', body: { reason: 'Start read-only checks' } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.request.to_state, 'monitored');
    const body = { asset_id: 'service:web', change: 'Disable password SSH', before: 'PasswordAuthentication yes', after: 'PasswordAuthentication no', rollback: 'Set it back to yes and reload sshd' };
    r = await s.call('POST', '/api/agent/security/hardening', { key: KEY, agent: 'builder', body });
    assert.equal(r.status, 403);
    const pending = s.store.listRequests({ status: 'pending' })[0];
    // The catalog-style approvals route: agents refused, owner session accepted.
    r = await s.call('POST', `/api/agent/security/approvals/${pending.id}`, { key: KEY, agent: 'builder', body: { decision: 'approve' } });
    assert.equal(r.status, 403);
    r = await s.call('POST', `/api/security/approvals/${pending.id}`, { key: KEY, agent: 'builder', body: { decision: 'approve' } });
    assert.equal(r.status, 403);
    r = await s.call('POST', `/api/security/approvals/${pending.id}`, { cookie: s.cookies.editor, body: { decision: 'approve' } });
    assert.equal(r.status, 403);
    // Auth is checked before the decision body, so a bad decision is still 403 for anyone but the owner.
    r = await s.call('POST', `/api/security/approvals/${pending.id}`, { cookie: s.cookies.viewer, body: { decision: 'maybe' } });
    assert.equal(r.status, 403);
    r = await s.call('POST', `/api/security/approvals/${pending.id}`, { cookie: s.cookies.editor, body: { decision: 'maybe' } });
    assert.equal(r.status, 403);
    r = await s.call('POST', `/api/security/approvals/${pending.id}`, { key: KEY, agent: 'builder', body: { decision: 'maybe' } });
    assert.equal(r.status, 403);
    r = await s.call('POST', `/api/security/approvals/${pending.id}`, { cookie: s.cookies.owner, body: { decision: 'maybe' } });
    assert.equal(r.status, 400);
    r = await s.call('POST', `/api/security/approvals/${pending.id}`, { cookie: s.cookies.owner, body: { decision: 'approve' } });
    assert.equal(r.status, 200);
    r = await s.call('POST', '/api/security/requests', { cookie: s.cookies.owner, body: { asset_id: 'service:web', to_state: 'active_defense', reason: 'Allow hardening' } });
    assert.equal(r.status, 200);
    await s.call('POST', `/api/security/requests/${r.json.request.id}/approve`, { cookie: s.cookies.owner, body: {} });
    r = await s.call('POST', '/api/agent/security/hardening', { key: KEY, agent: 'builder', body: { ...body, rollback: '' } });
    assert.equal(r.status, 400);
    r = await s.call('POST', '/api/agent/security/hardening', { key: KEY, agent: 'builder', body });
    assert.equal(r.status, 200);
    assert.equal(r.json.hardening.agent, 'builder');
    assert.ok(s.store.listAudit().some(a => a.event_type === 'action.executed'));
    // Revoking back to not_enabled is recorded as enablement.revoked.
    r = await s.call('POST', '/api/security/requests', { cookie: s.cookies.owner, body: { asset_id: 'service:web', to_state: 'not_enabled', reason: 'Turn it off' } });
    await s.call('POST', `/api/security/requests/${r.json.request.id}/approve`, { cookie: s.cookies.owner, body: {} });
    assert.equal(s.store.listAudit()[0].event_type, 'enablement.revoked');
    assert.equal(s.store.verifyAudit().ok, true);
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

test('daily snapshots keep one row per day with coverage', () => {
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
  assert.equal(tr[0].check_coverage, null);
});

// ── Catalog, import and merge ──

const CATALOG_FIXTURE = {
  schema: 'overclaw.security.catalog/1', catalog_version: '9.9.9', status: 'spec only',
  asset_types: [{ id: 'linux-host', label: 'Linux host' }, { id: 'website', label: 'Website' }],
  checks: [
    { id: 'WEB-01', name: 'TLS', applies_to: ['website'], weight: 9, critical: false, frequency: '6h', frequency_seconds: 21600, soc2: ['CC6.7'], nist_csf: ['PR.DS-02'], nist_ai_rmf: [], source: 'direct', critical_when: 'expired' },
    { id: 'WEB-09', name: 'Cookies', applies_to: ['website'], weight: 3, frequency: '24h', frequency_seconds: 86400, soc2: ['CC6.1'], nist_csf: [], applies_when: 'has_login=true' },
    { id: 'HOST-02', name: 'SSH', applies_to: ['linux-host'], weight: 9, critical: true, frequency: '24h', frequency_seconds: 86400, soc2: ['CC6.1'], nist_csf: ['PR.AA-03'] },
    { id: 'SEC-04', name: 'Store', applies_to: ['all'], weight: 5, frequency: '1d', applies_when: 'store_kind in (alpha, beta)' },
  ],
  assets: [
    { id: 'host-Box1', name: 'Box 1', type: 'linux-host', owner_company: 'Acme', reachable_at: 'ssh box1', tier: 1, in_scope: true, recommended_wave: 1, metadata: { os: 'Ubuntu' } },
    { id: 'web-site-com', name: 'site.com', type: 'website', tier: 2, in_scope: true, recommended_wave: 2, reachable_at: 'https://site.com/', metadata: { host: 'site.com', has_login: true } },
    { id: 'web-old-com', name: 'old.com', type: 'website', tier: 3, in_scope: false, recommended_wave: 0, metadata: { host: 'old.com', has_login: false, store_kind: 'beta' } },
  ],
  exceptions: [{ id: 'E1', text: 'x', checks_touched: ['HOST-02'] }],
  active_defense_actions: [{ id: 'AD-01', title: 'Disable password SSH', applies_to_assets: ['host-Box1'], fixes_checks: ['HOST-02'], status: 'proposed_not_built' }],
};

test('catalog v1 loads checks with SOC 2 and NIST mapping, predicates and frequencies', () => {
  const cat = normalizeCatalog(CATALOG_FIXTURE, 'test');
  assert.equal(cat.schema, 'overclaw.security.catalog/1');
  assert.equal(cat.provisional, true);
  assert.equal(cat.checks.length, 4);
  const web = cat.checks.find(c => c.id === 'WEB-01');
  assert.deepEqual(web.soc2, ['CC6.7']);
  assert.deepEqual(web.nist_csf, ['PR.DS-02']);
  assert.equal(web.runner, 'tls_expiry');
  assert.equal(cat.checks.find(c => c.id === 'SEC-04').frequency_seconds, 86400);
  assert.equal(cat.assets.length, 3);
  assert.equal(cat.assets[1].url, 'https://site.com/');
  const repo = loadCatalog({ hostPath: null });
  assert.equal(repo.source, 'repo');
  assert.ok(repo.checks.length >= 10);
  assert.ok(repo.checks.every(c => c.soc2.length && c.nist_csf.length), 'every shipped check maps to SOC 2 and NIST CSF');
  assert.equal(repo.assets.length, 0, 'the shipped catalog names no real assets');
});

test('catalog import adds assets as not enabled, keeps state, and merges duplicates without moving pending requests', () => {
  const cat = normalizeCatalog(CATALOG_FIXTURE, 'test'); cat.hash = 'h1';
  const { store } = fresh({ catalog: cat });
  // Pre-existing inventory: a discovered node, a seeded site with a pending request.
  store.discoverAsset({ id: 'node:box1', name: 'Box1', type: 'node', last_seen_at: NOW }, { source: 'instance_nodes' });
  store.upsertAsset({ id: 'app:site', name: 'Site', type: 'app', url: 'https://site.com/' }, { recordedBy: 'b', source: 'synthetics' });
  const pending = store.requestStateChange({ asset_id: 'app:site', to_state: 'monitored', reason: 'please watch it' }, { requestedBy: 'tester', via: 'agent_key' });
  let imp = store.importCatalogAssets();
  assert.equal(imp.created, 3);
  assert.equal(store.importCatalogAssets().created, 0, 'idempotent');
  assert.equal(store.listAssets().length, 5);
  // Merge the discovered node into the catalog host: catalog id kept, discovery source kept.
  const m = store.mergeAsset('node:box1', 'host-Box1', { actor: 'builder' });
  assert.equal(m.id, 'host-Box1');
  assert.equal(m.discovery_source, 'instance_nodes');
  assert.equal(m.tier, 1);
  assert.deepEqual(JSON.parse(m.aliases), ['node:box1']);
  // Rediscovery lands on the merged asset instead of making a duplicate.
  assert.equal(store.discoverAsset({ id: 'node:box1', name: 'Box1', type: 'node' }, { source: 'instance_nodes' }).created, false);
  // The pending request's asset cannot be folded away, so merge the other way.
  assert.throws(() => store.mergeAsset('app:site', 'web-site-com', { actor: 'builder' }), /pending/);
  const kept = store.mergeAsset('web-site-com', 'app:site', { actor: 'builder' });
  assert.equal(kept.id, 'app:site');
  assert.equal(store.getRequest(pending.id).asset_id, 'app:site');
  assert.equal(store.getRequest(pending.id).status, 'pending');
  // Re-import refreshes catalog fields onto the kept id through its alias.
  imp = store.importCatalogAssets();
  assert.equal(imp.created, 0);
  const site = store.getAsset('app:site');
  assert.equal(site.type, 'website');
  assert.equal(site.tier, 2);
  assert.equal(site.wave, 2);
  assert.equal(site.discovery_source, 'synthetics');
  assert.equal(store.listAssets().length, 3);
  assert.ok(store.listAssets().every(a => a.state === 'not_enabled'), 'nothing changed state');
  assert.equal(store.resolveAsset('web-site-com').id, 'app:site');
  // Predicates: WEB-09 applies only with has_login; SEC-04 only for the listed store kinds.
  assert.deepEqual(store.applicableChecks(site).map(c => c.id).sort(), ['WEB-01', 'WEB-09']);
  assert.deepEqual(store.applicableChecks(store.getAsset('web-old-com')).map(c => c.id).sort(), ['SEC-04', 'WEB-01']);
  // Detail carries the mapping and the catalog actions for the asset.
  const d = store.assetMetrics(store.getAsset('host-Box1'), { detail: true });
  assert.deepEqual(d.checks.map(c => [c.check_id, c.soc2[0], c.nist_csf[0]]), [['HOST-02', 'CC6.1', 'PR.AA-03']]);
  assert.equal(d.actions[0].id, 'AD-01');
  // Out-of-scope assets are left out of coverage.
  assert.equal(store.portfolio().totals.in_scope, 2);
  const events = store.listAudit().map(a => a.event_type);
  assert.equal(events.filter(e => e === 'asset.merged').length, 2);
  assert.equal(events.filter(e => e === 'catalog.loaded').length, 1);
  assert.equal(store.verifyAudit().ok, true);
});

test('audit chain covers rows written before the chain existed and detects tampering', () => {
  const { brain, store } = fresh();
  // A row in the old format (no hash), as written by the first release.
  brain.db.prepare(`INSERT INTO security_audit (id, ts, event, asset_id, actor, actor_via, state_after) VALUES ('aud-old-1', ?, 'asset_added', 'node:a', 'seed', 'agent_key', 'not_enabled')`).run(NOW);
  store.upsertAsset({ id: 'node:a', name: 'A', type: 'node' }, { recordedBy: 'b' });
  let v = store.verifyAudit();
  assert.equal(v.ok, true);
  assert.equal(v.legacy_rows, 1);
  const recs = store.exportAudit();
  assert.equal(recs[0].event_type, 'asset.added');
  assert.equal(recs[1].prev_hash, recs[0].hash);
  // Tamper below the trigger (drop it, edit, restore) and the chain breaks.
  brain.db.exec('DROP TRIGGER security_audit_no_update');
  brain.db.prepare("UPDATE security_audit SET actor = 'mallory' WHERE id = 'aud-old-1'").run();
  v = store.verifyAudit();
  assert.equal(v.ok, false);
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

test('probe evaluation follows the catalog thresholds; unreachable is unknown, never fail', () => {
  const now = Date.parse('2026-12-05T00:00:00Z');
  const ok = evaluate({ host: 'a.example', now,
    tlsRes: { ok: true, authorized: true, validTo: now + 20 * 864e5, issuer: 'CA' },
    plainRes: { ok: true, status: 301, location: 'https://a.example/' },
    httpRes: { ok: true, status: 200, finalUrl: 'https://a.example/', headers: { 'strict-transport-security': 'max-age=15552000', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', server: 'nginx/1.18.0' } } });
  const by = Object.fromEntries(Object.entries(ok).map(([k, v]) => [k, v.status]));
  assert.deepEqual(by, { tls_expiry: 'warn', https_redirect: 'pass', hsts: 'warn', security_headers: 'warn', version_disclosure: 'fail' });
  const down = evaluate({ host: 'a.example', now, tlsRes: { ok: false, error: 'ETIMEDOUT' }, httpRes: { ok: false, error: 'timeout' }, plainRes: { ok: false, error: 'timeout' } });
  assert.ok(Object.values(down).every(r => r.status === 'unknown'));
  const expired = evaluate({ host: 'a.example', now, tlsRes: { ok: true, authorized: false, authError: 'CERT_HAS_EXPIRED', expired: true }, httpRes: { ok: false, error: 'CERT_HAS_EXPIRED' } });
  assert.equal(expired.tls_expiry.status, 'fail');
  assert.equal(expired.tls_expiry.critical, true);
  const plain = evaluate({ host: 'a.example', now, tlsRes: null, httpRes: null, plainRes: { ok: true, status: 200 } });
  assert.equal(plain.https_redirect.status, 'fail');
  const closed = evaluate({ host: 'a.example', now, tlsRes: null, httpRes: null, plainRes: { ok: false, error: 'ECONNREFUSED' } });
  assert.equal(closed.https_redirect.status, 'pass');
});

test('probes only touch enabled assets and store catalog check ids', async () => {
  const { store } = fresh();
  store.upsertAsset({ id: 'service:on', name: 'On', type: 'service', url: 'https://on.example/' }, { recordedBy: 'b' });
  store.upsertAsset({ id: 'service:off', name: 'Off', type: 'service', url: 'https://off.example/' }, { recordedBy: 'b' });
  enable(store, 'service:on');
  const touched = [];
  const deps = {
    tlsInfo: async (h) => { touched.push(h); return { ok: true, authorized: true, validTo: Date.now() + 90 * 864e5 }; },
    headOf: async (u) => ({ ok: true, status: 200, finalUrl: u, headers: { 'strict-transport-security': 'max-age=31536000' } }),
    httpPlain: async () => ({ ok: true, status: 301, location: 'https://on.example/' }),
  };
  const r = await runProbes(store, deps);
  assert.deepEqual(touched, ['on.example']);
  assert.equal(r.probed, 1);
  // 5 web runners plus the enablement integrity check on a service.
  assert.equal(r.stored, 6);
  assert.deepEqual(r.failing, ['service:on'], 'security_headers 1 of 5 is a fail and gets a confirming read');
  const d = store.assetMetrics(store.getAsset('service:on'), { detail: true });
  assert.equal(d.checks.find(c => c.check_id === 'OC-01').status, 'pass');
  assert.equal(d.checks.find(c => c.check_id === 'WEB-01').status, 'pass');
  const f = store.portfolio().findings.find(x => x.check_id === 'WEB-05');
  assert.equal(f.alertable, false, 'one read is not enough to alert');
  // A short-frequency run touches only frequent checks.
  const r2 = await runProbes(store, deps, { maxFrequencySeconds: 3600 });
  assert.equal(r2.stored, 1);
});

test('enablement integrity fails when an enabled asset has no matching approval', () => {
  const { brain, store } = fresh();
  store.upsertAsset({ id: 'node:a', name: 'A', type: 'node' }, { recordedBy: 'b' });
  enable(store, 'node:a');
  assert.equal(enablementIntegrity(store).status, 'pass');
  brain.db.prepare("UPDATE security_assets SET state = 'active_defense' WHERE id = 'node:a'").run();
  const r = enablementIntegrity(store);
  assert.equal(r.status, 'fail');
  assert.match(r.evidence, /node:a/);
});

test('the security view does not read the stale swarm posture flags', () => {
  for (const f of ['lib/security.js', 'lib/securityProbe.js', 'lib/securityRoutes.js', 'views/security-portfolio.ejs']) {
    const text = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    for (const flag of ['billGuard', 'lexGuard', 'accessPolicyExists', 'heartbeatActive', 'swarm-posture']) assert.ok(!text.includes(flag), `${f} mentions ${flag}`);
  }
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
    r = await s.call('GET', '/api/security/score', { cookie: s.cookies.viewer });
    assert.equal(r.status, 200);
    assert.ok('coverage_detail' in r.json);
    r = await s.call('GET', '/api/security/assets/service:web', { cookie: s.cookies.viewer });
    assert.equal(r.status, 200);
    assert.ok(r.json.asset.checks.every(c => Array.isArray(c.soc2) && Array.isArray(c.nist_csf)));
    r = await s.call('GET', '/api/security/audit/verify', { cookie: s.cookies.viewer });
    assert.equal(r.json.chain.ok, true);
  } finally { await s.close(); }
});

test('a bad decision on approvals is 403 for non-owners and 400 only after the owner is recognized', async () => {
  const s = await server();
  try {
    const req = await seedAndRequest(s);
    for (const who of [
      { cookie: s.cookies.viewer },
      { cookie: s.cookies.editor },
      { key: KEY, agent: 'builder' },
    ]) {
      const r = await s.call('POST', `/api/security/approvals/${req.id}`, { ...who, body: { decision: 'nope' } });
      assert.equal(r.status, 403, JSON.stringify(r.json));
    }
    const r = await s.call('POST', `/api/security/approvals/${req.id}`, { cookie: s.cookies.owner, body: { decision: 'nope' } });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /approve or deny/);
    assert.equal(s.store.getRequest(req.id).status, 'pending');
  } finally { await s.close(); }
});

test('host notes, exception text, action details and hardening payloads are only visible to the owner session', async () => {
  const cat = normalizeCatalog({
    ...CATALOG_FIXTURE,
    exceptions: [{ id: 'E1', text: 'accepted risk until rebuild', effect: 'Half credit, no alert.', checks_touched: ['HOST-02'] }],
    checks: CATALOG_FIXTURE.checks.map((c) => c.id === 'HOST-02' ? { ...c, notes: 'Inspect sshd -T as root', pass: 'PasswordAuthentication no', reads: { all: 'sshd -T | grep PasswordAuthentication' } } : c),
  }, 'test');
  const s = await server({ catalog: cat });
  try {
    s.store.importCatalogAssets();
    // Catalog notes land on description; set a hardening note the viewer must not see.
    s.store.db.prepare("UPDATE security_assets SET description = ?, verification = ?, metadata = ? WHERE id = ?")
      .run('56 packages upgradable, reboot required, no LUKS, sshd PasswordAuthentication unset', 'verified live', JSON.stringify({ os: 'Ubuntu', sshd: 'unset' }), 'host-Box1');
    const rq = s.store.requestStateChange({ asset_id: 'host-Box1', to_state: 'monitored', reason: 'watch the host' }, { requestedBy: 'builder', via: 'agent_key' });
    s.store.approveRequest(rq.id, { decidedBy: 'owner', via: 'owner_session' });
    const rq2 = s.store.requestStateChange({ asset_id: 'host-Box1', to_state: 'active_defense', reason: 'allow a recorded write' }, { requestedBy: 'builder', via: 'agent_key' });
    s.store.approveRequest(rq2.id, { decidedBy: 'owner', via: 'owner_session' });
    const hw = await s.call('POST', '/api/agent/security/hardening', { key: KEY, agent: 'builder', body: {
      asset_id: 'host-Box1', action_id: 'AD-01', change: 'Disable password SSH', before: 'PasswordAuthentication yes', after: 'PasswordAuthentication no', rollback: 'Set it back to yes and reload sshd',
    } });
    assert.equal(hw.status, 200, JSON.stringify(hw.json));

    const secrets = [/56 packages/, /no LUKS/, /PasswordAuthentication/, /accepted risk until rebuild/, /Half credit/, /Inspect sshd/, /sshd -T/, /Disable password SSH/];
    function leaks(obj) { const t = JSON.stringify(obj); return secrets.filter((re) => re.test(t)).map((re) => re.toString()); }

    for (const who of [{ cookie: s.cookies.viewer, label: 'viewer' }, { key: KEY, label: 'agent' }]) {
      const catR = await s.call('GET', '/api/security/catalog', who);
      assert.equal(catR.status, 200);
      assert.equal(catR.json.catalog.notes_visible, false);
      assert.equal(catR.json.catalog.counts.exceptions, 1);
      assert.equal(catR.json.catalog.counts.actions, 1);
      assert.equal(catR.json.catalog.exceptions[0].id, 'E1');
      assert.equal(catR.json.catalog.exceptions[0].text, undefined);
      assert.equal(catR.json.catalog.exceptions[0].effect, undefined);
      assert.equal(catR.json.catalog.actions[0].id, 'AD-01');
      assert.equal(catR.json.catalog.actions[0].title, undefined);
      assert.equal(catR.json.catalog.actions[0].exact_change, undefined);
      assert.equal(catR.json.catalog.actions[0].rollback, undefined);
      assert.equal(catR.json.catalog.actions[0].preconditions, undefined);
      assert.equal(catR.json.catalog.actions[0].blast_radius, undefined);
      const host02 = catR.json.catalog.checks.find((c) => c.id === 'HOST-02');
      assert.equal(host02.notes, undefined);
      assert.equal(host02.reads, undefined);
      assert.equal(host02.criteria, undefined);
      assert.equal(host02.weight, 9);
      assert.deepEqual(host02.soc2, ['CC6.1']);

      const det = await s.call('GET', '/api/security/assets/host-Box1', who);
      assert.equal(det.status, 200);
      assert.equal(det.json.notes_visible, false);
      assert.equal(det.json.asset.name, 'Box 1');
      assert.equal(det.json.asset.tier, 1);
      assert.equal(det.json.asset.state, 'active_defense');
      assert.equal(det.json.asset.description, undefined);
      assert.equal(det.json.asset.verification, undefined);
      assert.equal(det.json.asset.metadata, undefined);
      assert.equal(det.json.asset.host, undefined);
      assert.equal(det.json.asset.actions[0].title, undefined);
      assert.equal(det.json.asset.actions[0].exact_change, undefined);
      assert.ok(!det.json.hardening[0].change && !det.json.hardening[0].before && !det.json.hardening[0].after && !det.json.hardening[0].rollback);
      assert.equal(det.json.hardening[0].asset_id, 'host-Box1');
      assert.deepEqual(leaks(det.json), [], who.label + ' asset detail leaked ' + leaks(det.json));
      assert.deepEqual(leaks(catR.json), [], who.label + ' catalog leaked ' + leaks(catR.json));

      const hard = await s.call('GET', '/api/security/hardening', who);
      assert.equal(hard.json.notes_visible, false);
      assert.equal(hard.json.hardening[0].before, undefined);
      assert.deepEqual(leaks(hard.json), [], who.label + ' hardening leaked');

      const pf = await s.call('GET', '/api/security/portfolio', who);
      assert.equal(pf.json.viewer.notesVisible, false);
      assert.equal(pf.json.viewer.canApprove, false);
      const row = pf.json.assets.find((a) => a.id === 'host-Box1');
      assert.equal(row.name, 'Box 1');
      assert.equal(row.tier, 1);
      assert.equal(row.description, undefined);
      assert.deepEqual(leaks(pf.json), [], who.label + ' portfolio leaked');

      const exp = await s.call('GET', '/api/security/audit/export?format=json', who);
      assert.equal(exp.json.notes_visible, false);
      assert.ok(exp.json.audit.every((e) => !e.change || (e.change.before === undefined && e.change.after === undefined && e.change.rollback === undefined)));
      assert.deepEqual(leaks(exp.json), [], who.label + ' audit export leaked');
    }

    // Owner session still sees the notes and payloads.
    const catO = await s.call('GET', '/api/security/catalog', { cookie: s.cookies.owner });
    assert.equal(catO.json.catalog.notes_visible, true);
    assert.match(catO.json.catalog.exceptions[0].text, /accepted risk/);
    assert.match(catO.json.catalog.actions[0].title, /SSH/);
    assert.ok(catO.json.catalog.checks.find((c) => c.id === 'HOST-02').notes);
    const detO = await s.call('GET', '/api/security/assets/host-Box1', { cookie: s.cookies.owner });
    assert.equal(detO.json.notes_visible, true);
    assert.match(detO.json.asset.description, /56 packages/);
    assert.ok(detO.json.asset.host);
    assert.match(detO.json.hardening[0].before, /PasswordAuthentication yes/);
    const hardO = await s.call('GET', '/api/security/hardening', { cookie: s.cookies.owner });
    assert.equal(hardO.json.notes_visible, true);
    assert.match(hardO.json.hardening[0].rollback, /reload sshd/);

    // Agents can still post results on an enabled asset.
    const rec = await s.call('POST', '/api/agent/security/results', { key: KEY, agent: 'builder', body: { asset_id: 'host-Box1', check_id: 'HOST-02', status: 'fail', evidence: 'PasswordAuthentication yes' } });
    assert.equal(rec.status, 200, JSON.stringify(rec.json));

    // An admin cookie plus an agent key is treated as an agent: notes stay hidden.
    const mixed = await s.call('GET', '/api/security/catalog', { cookie: s.cookies.owner, key: KEY });
    assert.equal(mixed.json.catalog.notes_visible, false);
  } finally { await s.close(); }
});

test('public http URLs are kept; private, loopback and tailnet URLs are not', () => {
  assert.equal(isPublicHttpUrl('https://boatjobboard.com/'), true);
  assert.equal(isPublicHttpUrl('https://app.here2fish.com/login'), true);
  assert.equal(isPublicHttpUrl('http://example.com'), true);
  assert.equal(isPublicHttpUrl('https://h2fclanker2.tail8689ae.ts.net:8443/'), false);
  assert.equal(isPublicHttpUrl('http://192.168.68.42:8355/'), false);
  assert.equal(isPublicHttpUrl('http://100.69.254.0:8355/'), false);
  assert.equal(isPublicHttpUrl('http://10.0.0.5/'), false);
  assert.equal(isPublicHttpUrl('http://127.0.0.1:8188/'), false);
  assert.equal(isPublicHttpUrl('http://172.16.1.2/'), false);
  assert.equal(isPublicHttpUrl('https://box.local/'), false);
  assert.equal(isPublicHttpUrl('http://localhost:3000/'), false);
  assert.equal(isPublicHttpUrl('https://user:pass@example.com/'), false);
  assert.equal(isPublicHttpUrl('not a url'), false);
  assert.equal(hasAccessText('LAN 192.168.68.42; ssh host as user from the MBP (key auth)'), true);
  assert.equal(hasAccessText('https://h2fclanker2.tail8689ae.ts.net:8443'), true);
  assert.equal(hasAccessText('Start read-only checks'), false);
  assert.equal(hasAccessText('Here2Fish'), false);
});

test('viewers and agent keys do not receive host, private URLs or SSH text; the owner still does', async () => {
  const s = await server();
  try {
    await s.call('POST', '/api/agent/security/assets', { key: KEY, agent: 'builder', body: { assets: [
      { id: 'node:lab', name: 'Lab box', type: 'node', host: 'LAN 192.168.68.42; tailnet 100.69.254.0 (lab.tail8689ae.ts.net); ssh lab as jhurff from the MBP (key auth)', owner: 'ops', provider: 'lab' },
      { id: 'service:edge', name: 'Edge', type: 'service', url: 'https://edge.tail8689ae.ts.net:8443/' },
      { id: 'service:web', name: 'Public site', type: 'service', url: 'https://public.example.com/' },
    ] } });
    for (const who of [{ cookie: s.cookies.viewer }, { key: KEY }]) {
      const list = await s.call('GET', '/api/security/assets', who);
      assert.equal(list.status, 200);
      const by = Object.fromEntries(list.json.assets.map((a) => [a.id, a]));
      assert.equal(by['node:lab'].name, 'Lab box');
      assert.equal(by['node:lab'].type, 'node');
      assert.equal(by['node:lab'].host, undefined);
      assert.equal(by['node:lab'].owner, undefined);
      assert.equal(by['node:lab'].provider, undefined);
      assert.equal(by['service:edge'].url, undefined);
      assert.equal(by['service:web'].url, 'https://public.example.com/');
      const det = await s.call('GET', '/api/security/assets/node:lab', who);
      assert.equal(det.json.asset.host, undefined);
      assert.equal(det.json.asset.url, null);
      const body = JSON.stringify(det.json);
      assert.doesNotMatch(body, /192\.168\./);
      assert.doesNotMatch(body, /100\.69\./);
      assert.doesNotMatch(body, /lab\.tail8689ae\.ts\.net/);
      assert.doesNotMatch(body, /ssh lab/i);
      const pf = await s.call('GET', '/api/security/portfolio', who);
      const row = pf.json.assets.find((a) => a.id === 'node:lab');
      assert.equal(row.host, undefined);
      assert.equal(row.owner, undefined);
      assert.doesNotMatch(JSON.stringify(pf.json.assets), /192\.168\.|100\.69\.|ssh lab/i);
    }
    const filed = await s.call('POST', '/api/agent/security/requests', { key: KEY, agent: 'builder', body: { asset_id: 'node:lab', to_state: 'monitored', reason: 'need ssh to 192.168.68.42' } });
    assert.equal(filed.status, 200, JSON.stringify(filed.json));
    for (const who of [{ cookie: s.cookies.viewer }, { key: KEY }]) {
      const reqs = await s.call('GET', '/api/security/requests', who);
      assert.equal(reqs.status, 200);
      assert.equal(reqs.json.notes_visible, false);
      const pending = (reqs.json.requests || []).find((r) => r.asset_id === 'node:lab' && r.status === 'pending');
      assert.ok(pending, 'pending request missing');
      assert.equal(pending.reason, undefined);
      assert.doesNotMatch(JSON.stringify(reqs.json.requests), /192\.168\.|ssh to/i);
    }
    const reqOwn = await s.call('GET', '/api/security/requests', { cookie: s.cookies.owner });
    assert.match((reqOwn.json.requests || []).find((r) => r.asset_id === 'node:lab' && r.status === 'pending').reason, /ssh to 192\.168/);
    const own = await s.call('GET', '/api/security/assets/node:lab', { cookie: s.cookies.owner });
    assert.equal(own.json.notes_visible, true);
    assert.match(own.json.asset.host, /192\.168\.68\.42/);
    assert.match(own.json.asset.host, /ssh lab/);
    assert.equal(own.json.asset.owner, 'ops');
    const edge = await s.call('GET', '/api/security/assets/service:edge', { cookie: s.cookies.owner });
    assert.equal(edge.json.asset.url, 'https://edge.tail8689ae.ts.net:8443/');
  } finally { await s.close(); }
});
