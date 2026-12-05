'use strict';

/**
 * HTTP routes for portfolio security.
 *
 * Agent writes:  /api/agent/security/*  (agent bearer key required, X-Agent-Name required)
 * Reads:         /api/security/*        (dashboard login or the agent bearer key)
 * Owner actions: /api/security/requests/:id/approve|reject and
 *                /api/security/approvals/:id (owner session only)
 * Pages:         /security (portfolio), /security/vault (vault secret scan)
 *
 * Approval rule: a security state change takes effect only when the owner,
 * signed in to the OverClaw UI with an admin session, approves it. Agent keys
 * can file and cancel requests and can never approve or reject one. There is
 * no route that edits or deletes the audit log.
 */

const crypto = require('crypto');
const { rateLimit } = require('express-rate-limit');
const { canonicalAgent } = require('./agents');
const {
  SecurityError, discoverAssets, catalogSummary, redactAsset, redactHardening, redactAuditEntries, redactAuditRecords, redactFindings, redactRequest,
  AGENT_DISCOVERY_SOURCES, ROLES, STATES, RESULT_STATUSES, REQUEST_STATUSES, OWNER_CHANNEL, EVENT_TYPES,
} = require('./security');
const { runProbes } = require('./securityProbe');

const decideLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 60,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { ok: false, error: 'Too many approval attempts' },
});

const writeLimit = rateLimit({
  windowMs: 60 * 1000,
  limit: 120,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { ok: false, error: 'Too many security writes; slow down' },
});

// Flattened catalog audit schema, oldest first.
// Audit export and chain verification hash every entry; keep them cheap to abuse.
const heavyReadLimit = rateLimit({
  windowMs: 60 * 1000,
  limit: 30,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { ok: false, error: 'Too many audit exports; slow down' },
});

const AUDIT_COLUMNS = ['id', 'ts', 'ts_utc', 'event_type', 'actor_kind', 'actor_name', 'session_ref', 'asset_id', 'asset_type', 'from_state', 'to_state',
  'action_id', 'approved_by', 'approved_at', 'approval_mode', 'approval_ref', 'result_status', 'request_id', 'requested_by', 'reason', 'detail', 'prev_hash', 'hash'];

function flatAudit(rec) {
  const a = rec.approval || {}; const actor = rec.actor || {}; const result = rec.result || {};
  return {
    id: rec.id, ts: rec.ts, ts_utc: rec.ts_utc, event_type: rec.event_type, actor_kind: actor.kind, actor_name: actor.name, session_ref: actor.session_ref,
    asset_id: rec.asset_id, asset_type: rec.asset_type, from_state: rec.from_state, to_state: rec.to_state, action_id: rec.action_id,
    approved_by: a.approved_by, approved_at: a.approved_at, approval_mode: a.mode, approval_ref: a.approval_ref, result_status: result.status,
    request_id: rec.request_id, requested_by: rec.requested_by, reason: rec.reason, detail: rec.detail, prev_hash: rec.prev_hash, hash: rec.hash,
  };
}

function csvCell(v) {
  let s = v === null || v === undefined ? '' : (typeof v === 'object' ? JSON.stringify(v) : String(v));
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // keep spreadsheet formulas from running
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

/** CSV of audit records (catalog schema objects). */
function auditCsv(records) {
  const lines = [AUDIT_COLUMNS.join(',')];
  for (const rec of records) { const f = flatAudit(rec); lines.push(AUDIT_COLUMNS.map(c => csvCell(f[c])).join(',')); }
  return lines.join('\r\n') + '\r\n';
}

/** A short, non-reversible reference to the login session; never the token. */
function sessionRef(req) {
  const m = String(req.headers.cookie || '').match(/(?:^|;\s*)brain_session=([^;]+)/);
  return m ? 'sess_' + crypto.createHash('sha256').update(m[1]).digest('hex').slice(0, 12) : null;
}

/**
 * The only identity that may approve: an admin session cookie from the UI.
 * Returns the approver username, or null with the reason.
 */
function ownerSession(req, approvers) {
  if (req.headers.authorization || req.headers['x-api-key']) return { ok: false, why: 'agent keys cannot approve security changes' };
  if (req.authVia !== 'session' || !req.authUser) return { ok: false, why: 'sign in to OverClaw as the owner to approve security changes' };
  if (req.authUser.role !== 'admin') return { ok: false, why: 'only the owner account can approve security changes' };
  const list = Array.isArray(approvers) ? approvers.map(s => String(s).toLowerCase()).filter(Boolean) : [];
  if (list.length && !list.includes(String(req.authUser.username).toLowerCase())) return { ok: false, why: 'this account is not an approver for security changes' };
  const site = String(req.headers['sec-fetch-site'] || '');
  if (site && site !== 'same-origin' && site !== 'none') return { ok: false, why: 'cross-site approval refused' };
  if (!req.is('application/json')) return { ok: false, why: 'send JSON from the OverClaw UI' };
  return { ok: true, username: req.authUser.username };
}

/**
 * True when the caller is the owner, signed in as admin, with no agent key.
 * Catalog notes, exception text, Active Defense details, asset notes and
 * hardening payloads are only returned in that case.
 */
function notesVisible(req, approvers) {
  if (req.headers.authorization || req.headers['x-api-key']) return false;
  if (req.authVia !== 'session' || !req.authUser) return false;
  if (req.authUser.role !== 'admin') return false;
  const list = Array.isArray(approvers) ? approvers.map((s) => String(s).toLowerCase()).filter(Boolean) : [];
  if (list.length && !list.includes(String(req.authUser.username).toLowerCase())) return false;
  return true;
}

function registerSecurityRoutes(app, {
  store, agentAuth, getApprovers = () => [], discoverSources = async () => ({}), probeDeps = {}, logger = console, confirmDelayMs = 6 * 60 * 1000,
}) {
  const unavailable = (res) => res.status(503).json({ ok: false, error: 'security store unavailable' });

  function writer(req, res) {
    const raw = req.headers['x-agent-name'];
    const name = canonicalAgent(raw);
    if (!raw || name === 'unknown') {
      res.status(400).json({ ok: false, error: 'X-Agent-Name header is required (your lowercase agent name)' });
      return null;
    }
    return name.slice(0, 60);
  }

  function fail(res, err) {
    if (err instanceof SecurityError) return res.status(err.status).json({ ok: false, error: err.message });
    logger.warn('security: ' + err.message);
    return res.status(500).json({ ok: false, error: 'security request failed' });
  }

  function sessionUser(req, res) {
    if (req.authVia !== 'session' || !req.authUser) {
      res.status(403).json({ ok: false, error: 'sign in to OverClaw for this action; agents use /api/agent/security/*' });
      return null;
    }
    return req.authUser.username;
  }

  async function discover() {
    if (!store) return { created: 0, seen: 0 };
    const src = await discoverSources();
    const rows = discoverAssets(src || {});
    let created = 0;
    for (const r of rows) {
      const { source, ...body } = r;
      try { if (store.discoverAsset(body, { source }).created) created += 1; }
      catch (err) { logger.warn('security: discovery skipped ' + r.id + ': ' + err.message); }
    }
    return { created, seen: rows.length };
  }

  // ── Agent writes ──
  app.post('/api/agent/security/assets', writeLimit, agentAuth, (req, res) => {
    if (!store) return unavailable(res);
    const who = writer(req, res); if (!who) return;
    const list = Array.isArray(req.body && req.body.assets) ? req.body.assets : [req.body];
    if (!list.length || list.length > 200) return res.status(400).json({ ok: false, error: 'send 1-200 assets' });
    try {
      for (const a of list) {
        const ds = a && a.discovery_source;
        if (ds && !AGENT_DISCOVERY_SOURCES.includes(ds)) throw new SecurityError('agents may use discovery_source ' + AGENT_DISCOVERY_SOURCES.join(', '));
      }
      const tx = store.db.transaction(() => list.map(a => store.upsertAsset(a, { recordedBy: who, source: 'agent_api', via: 'agent_key' })));
      res.json({ ok: true, assets: tx() });
    } catch (err) { fail(res, err); }
  });

  app.post('/api/agent/security/requests', writeLimit, agentAuth, (req, res) => {
    if (!store) return unavailable(res);
    const who = writer(req, res); if (!who) return;
    try { res.json({ ok: true, request: store.requestStateChange(req.body, { requestedBy: who, via: 'agent_key' }) }); }
    catch (err) { fail(res, err); }
  });

  app.post('/api/agent/security/requests/:id/cancel', writeLimit, agentAuth, (req, res) => {
    if (!store) return unavailable(res);
    const who = writer(req, res); if (!who) return;
    try { res.json({ ok: true, request: store.cancelRequest(req.params.id, { by: who, via: 'agent_key' }) }); }
    catch (err) { fail(res, err); }
  });

  app.post('/api/agent/security/assets/:id/enable-request', writeLimit, agentAuth, (req, res) => {
    if (!store) return unavailable(res);
    const who = writer(req, res); if (!who) return;
    const b = req.body || {};
    try { res.json({ ok: true, request: store.requestStateChange({ asset_id: req.params.id, to_state: b.to_state || 'monitored', reason: b.reason }, { requestedBy: who, via: 'agent_key' }) }); }
    catch (err) { fail(res, err); }
  });

  // Fold a duplicate asset into another. Never changes state.
  app.post('/api/agent/security/assets/merge', writeLimit, agentAuth, (req, res) => {
    if (!store) return unavailable(res);
    const who = writer(req, res); if (!who) return;
    const list = Array.isArray(req.body && req.body.merges) ? req.body.merges : [req.body || {}];
    if (!list.length || list.length > 100) return res.status(400).json({ ok: false, error: 'send 1-100 merges' });
    try {
      for (const m of list) if (!m || !m.from || !m.to) throw new SecurityError('each merge needs from and to');
      const tx = store.db.transaction(() => list.map(m => store.mergeAsset(m.from, m.to, { actor: who, via: 'agent_key', reason: m.reason })));
      res.json({ ok: true, assets: tx() });
    } catch (err) { fail(res, err); }
  });

  // Explicit refusal so an agent gets a clear answer instead of a 404.
  const agentRefusal = (req, res) => {
    res.status(403).json({ ok: false, error: 'agents cannot approve or reject security changes; the owner decides in the OverClaw UI' });
  };
  app.post('/api/agent/security/requests/:id/:decision(approve|reject)', agentRefusal);
  app.post('/api/agent/security/approvals/:id', agentRefusal);

  app.post('/api/agent/security/results', writeLimit, agentAuth, (req, res) => {
    if (!store) return unavailable(res);
    const who = writer(req, res); if (!who) return;
    const list = Array.isArray(req.body && req.body.results) ? req.body.results : [req.body];
    try {
      const rows = store.recordResults(list, { recordedBy: who, source: 'agent' });
      res.json({ ok: true, stored: rows.length });
    } catch (err) { fail(res, err); }
  });

  app.post('/api/agent/security/hardening', writeLimit, agentAuth, (req, res) => {
    if (!store) return unavailable(res);
    const who = writer(req, res); if (!who) return;
    try { res.json({ ok: true, hardening: store.recordHardeningWrite(req.body, { agent: who }) }); }
    catch (err) { fail(res, err); }
  });

  // ── Session writes (UI) ──
  app.post('/api/security/requests', writeLimit, (req, res) => {
    if (!store) return unavailable(res);
    const who = sessionUser(req, res); if (!who) return;
    try { res.json({ ok: true, request: store.requestStateChange(req.body, { requestedBy: who, via: 'session', sessionRef: sessionRef(req) }) }); }
    catch (err) { fail(res, err); }
  });

  app.post('/api/security/assets/:id/enable-request', writeLimit, (req, res) => {
    if (!store) return unavailable(res);
    const who = sessionUser(req, res); if (!who) return;
    const b = req.body || {};
    try { res.json({ ok: true, request: store.requestStateChange({ asset_id: req.params.id, to_state: b.to_state || 'monitored', reason: b.reason }, { requestedBy: who, via: 'session', sessionRef: sessionRef(req) }) }); }
    catch (err) { fail(res, err); }
  });

  const decide = (fixedKind) => (req, res) => {
    if (!store) return unavailable(res);
    const o = ownerSession(req, getApprovers());
    if (!o.ok) {
      logger.log(`security: decision refused for request ${String(req.params.id).slice(0, 40)} (${o.why})`);
      return res.status(403).json({ ok: false, error: o.why });
    }
    let kind = fixedKind;
    if (!kind) {
      const d = String((req.body && req.body.decision) || '').toLowerCase();
      kind = d === 'approve' || d === 'approved' ? 'approve' : d === 'deny' || d === 'reject' || d === 'denied' ? 'reject' : null;
      if (!kind) return res.status(400).json({ ok: false, error: 'decision must be approve or deny' });
    }
    const note = req.body && req.body.note;
    const opts = { decidedBy: o.username, via: OWNER_CHANNEL, note, sessionRef: sessionRef(req) };
    try {
      const out = kind === 'approve' ? store.approveRequest(req.params.id, opts) : store.rejectRequest(req.params.id, opts);
      try { store.snapshot(); } catch {}
      res.json({ ok: true, ...out });
    } catch (err) { fail(res, err); }
  };
  app.post('/api/security/requests/:id/approve', decideLimit, decide('approve'));
  app.post('/api/security/requests/:id/reject', decideLimit, decide('reject'));
  app.post('/api/security/approvals/:id', decideLimit, decide(null));

  app.post('/api/security/discover', writeLimit, async (req, res) => {
    if (!store) return unavailable(res);
    if (!sessionUser(req, res)) return;
    try { res.json({ ok: true, ...(await discover()) }); }
    catch (err) { fail(res, err); }
  });

  // A fail needs a second read at least 5 minutes later before it can alert,
  // so each probe run that finds a fail schedules one confirming read of
  // just those assets. It is a single delayed re-run, not a loop.
  let probing = null;
  let confirmTimer = null;
  function scheduleConfirm(ids) {
    if (!ids || !ids.length || confirmTimer || !confirmDelayMs) return;
    confirmTimer = setTimeout(() => {
      confirmTimer = null;
      runProbes(store, probeDeps, { assetIds: ids })
        .then(() => { try { store.snapshot(); } catch {} })
        .catch(err => logger.warn('security: confirming read failed: ' + err.message));
    }, confirmDelayMs);
    if (confirmTimer.unref) confirmTimer.unref();
  }
  async function probeAll() {
    if (!store) return { probed: 0, stored: 0 };
    if (probing) return probing;
    probing = runProbes(store, probeDeps)
      .then(r => { scheduleConfirm(r.failing); return r; })
      .finally(() => { probing = null; });
    return probing;
  }
  app.post('/api/security/probe', writeLimit, async (req, res) => {
    if (!store) return unavailable(res);
    if (!sessionUser(req, res)) return;
    try { const r = await probeAll(); store.snapshot(); res.json({ ok: true, ...r }); }
    catch (err) { fail(res, err); }
  });

  // ── Reads ──
  function read(fn) {
    return (req, res) => {
      if (!store) return unavailable(res);
      res.set('Cache-Control', 'no-store');
      try { fn(req, res); }
      catch (err) { fail(res, err); }
    };
  }

  app.get('/api/security/schema', (req, res) => {
    const assetTypes = store ? [...store._typeIds()] : [];
    res.json({ ok: true, states: STATES, assetTypes, roles: ROLES, agentDiscoverySources: AGENT_DISCOVERY_SOURCES, resultStatuses: RESULT_STATUSES, requestStatuses: REQUEST_STATUSES, auditEventTypes: Object.values(EVENT_TYPES) });
  });
  app.get('/api/security/catalog', read((req, res) => res.json({ ok: true, catalog: catalogSummary(store.catalog, { notes: notesVisible(req, getApprovers()) }) })));
  app.get('/api/security/score', read((req, res) => {
    const { assets, findings, ...p } = store.portfolio();
    res.json({ ok: true, ...p, assets: assets.map(a => ({ id: a.id, name: a.name, tier: a.tier, state: a.state, score: a.score, band: a.band, confidence: a.confidence, provisional: a.provisional, cap: a.cap })) });
  }));
  app.get('/api/security/portfolio', read((req, res) => {
    const p = store.portfolio();
    const notes = notesVisible(req, getApprovers());
    const u = req.authUser;
    const canApprove = notes; // same rule: owner admin session, no agent key
    const out = { ...p, findings: notes ? p.findings : redactFindings(p.findings) };
    if (!notes) out.assets = out.assets.map((a) => redactAsset(a));
    res.json({ ok: true, viewer: { canApprove: !!canApprove, canRequest: req.authVia === 'session' && !!u && (u.role === 'admin' || u.role === 'editor'), notesVisible: notes }, ...out });
  }));
  app.get('/api/security/assets', read((req, res) => {
    const notes = notesVisible(req, getApprovers());
    const rows = store.listAssets({ includeRetired: req.query.retired === '1' }).map((a) => store.assetMetrics(a));
    res.json({ ok: true, notes_visible: notes, assets: notes ? rows : rows.map(redactAsset) });
  }));
  app.get('/api/security/assets/:id', read((req, res) => {
    const a = store.resolveAsset(String(req.params.id));
    if (!a) return res.status(404).json({ ok: false, error: 'asset not found' });
    const notes = notesVisible(req, getApprovers());
    const asset = store.assetMetrics(a, { detail: true });
    const hardening = store.listHardening({ asset: a.id });
    const audit = store.listAudit({ asset: a.id, limit: 200 });
    res.json({
      ok: true,
      notes_visible: notes,
      asset: notes ? { ...asset, notes_visible: true } : redactAsset(asset),
      requests: notes ? store.listRequests({ asset: a.id }) : store.listRequests({ asset: a.id }).map(redactRequest),
      audit: notes ? audit : redactAuditEntries(audit),
      hardening: notes ? hardening : redactHardening(hardening),
    });
  }));
  app.get('/api/security/requests', read((req, res) => {
    const notes = notesVisible(req, getApprovers());
    let rows = store.listRequests({ status: req.query.status ? String(req.query.status) : '' });
    if (!notes) rows = rows.map(redactRequest);
    res.json({ ok: true, notes_visible: notes, requests: rows });
  }));
  app.get('/api/security/audit', read((req, res) => {
    const notes = notesVisible(req, getApprovers());
    const audit = store.listAudit({ asset: req.query.asset ? String(req.query.asset) : '', limit: req.query.limit });
    res.json({ ok: true, notes_visible: notes, audit: notes ? audit : redactAuditEntries(audit) });
  }));
  app.get('/api/security/audit/export', heavyReadLimit, read((req, res) => {
    const format = String(req.query.format || 'csv').toLowerCase();
    if (format !== 'csv' && format !== 'json') return res.status(400).json({ ok: false, error: 'format must be csv or json' });
    const notes = notesVisible(req, getApprovers());
    const records = notes ? store.exportAudit() : redactAuditRecords(store.exportAudit());
    const verify = store.verifyAudit();
    const stamp = new Date().toISOString().slice(0, 10);
    res.set('Content-Disposition', `attachment; filename="overclaw-security-audit-${stamp}.${format}"`);
    if (format === 'json') {
      return res.type('application/json').send(JSON.stringify({ schema: 'overclaw.security.audit/1', exported_at: new Date().toISOString(), count: records.length, notes_visible: notes, chain: verify, audit: records }, null, 2));
    }
    res.type('text/csv').send(auditCsv(records));
  }));
  app.get('/api/security/audit/verify', heavyReadLimit, read((req, res) => res.json({ ok: true, chain: store.verifyAudit() })));
  app.get('/api/security/trend', read((req, res) => res.json({ ok: true, trend: store.trend({ days: req.query.days }) })));
  app.get('/api/security/hardening', read((req, res) => {
    const notes = notesVisible(req, getApprovers());
    const rows = store.listHardening({ asset: req.query.asset ? String(req.query.asset) : '' });
    res.json({ ok: true, notes_visible: notes, hardening: notes ? rows : redactHardening(rows) });
  }));

  // ── Pages ──
  app.get('/security', (req, res) => {
    res.render('security-portfolio', { title: 'Security | OverClaw', currentPath: '/security' });
  });
  app.get('/security/vault', (req, res) => {
    res.render('security', { title: 'Vault Security', currentPath: '/security/vault' });
  });

  // Checks with a short frequency (15 minutes to 1 hour) between full runs.
  async function probeFrequent() {
    if (!store || probing) return { probed: 0, stored: 0 };
    const r = await runProbes(store, probeDeps, { maxFrequencySeconds: 3600 });
    scheduleConfirm(r.failing);
    return r;
  }

  return { discover, probeAll, probeFrequent };
}

module.exports = registerSecurityRoutes;
module.exports.ownerSession = ownerSession;
module.exports.auditCsv = auditCsv;
module.exports.notesVisible = notesVisible;
