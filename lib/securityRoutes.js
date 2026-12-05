'use strict';

/**
 * HTTP routes for portfolio security.
 *
 * Agent writes:  /api/agent/security/*  (agent bearer key required, X-Agent-Name required)
 * Reads:         /api/security/*        (dashboard login or the agent bearer key)
 * Owner actions: /api/security/requests/:id/approve|reject (owner session only)
 * Pages:         /security (portfolio), /security/vault (vault secret scan)
 *
 * Approval rule: a security state change takes effect only when the owner,
 * signed in to the OverClaw UI with an admin session, approves it. Agent keys
 * can file and cancel requests and can never approve or reject one. There is
 * no route that edits or deletes the audit log.
 */

const { rateLimit } = require('express-rate-limit');
const { canonicalAgent } = require('./agents');
const {
  SecurityError, discoverAssets, AGENT_DISCOVERY_SOURCES, ASSET_TYPES, ROLES, STATES, RESULT_STATUSES, REQUEST_STATUSES, OWNER_CHANNEL,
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

const AUDIT_COLUMNS = ['seq', 'id', 'ts_iso', 'event', 'asset_id', 'request_id', 'actor', 'actor_via', 'requested_by', 'approver', 'reason', 'state_before', 'state_after', 'detail'];

function csvCell(v) {
  let s = v === null || v === undefined ? '' : (typeof v === 'object' ? JSON.stringify(v) : String(v));
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // keep spreadsheet formulas from running
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function auditCsv(rows) {
  const lines = [AUDIT_COLUMNS.join(',')];
  for (const r of rows) lines.push(AUDIT_COLUMNS.map(c => csvCell(c === 'ts_iso' ? new Date(r.ts).toISOString() : r[c])).join(','));
  return lines.join('\r\n') + '\r\n';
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

function registerSecurityRoutes(app, {
  store, agentAuth, getApprovers = () => [], discoverSources = async () => ({}), probeDeps = {}, logger = console,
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

  // Explicit refusal so an agent gets a clear answer instead of a 404.
  app.post('/api/agent/security/requests/:id/:decision(approve|reject)', (req, res) => {
    res.status(403).json({ ok: false, error: 'agents cannot approve or reject security changes; the owner decides in the OverClaw UI' });
  });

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
    try { res.json({ ok: true, request: store.requestStateChange(req.body, { requestedBy: who, via: 'session' }) }); }
    catch (err) { fail(res, err); }
  });

  const decide = (kind) => (req, res) => {
    if (!store) return unavailable(res);
    const o = ownerSession(req, getApprovers());
    if (!o.ok) {
      logger.log(`security: ${kind} refused for request ${String(req.params.id).slice(0, 40)} (${o.why})`);
      return res.status(403).json({ ok: false, error: o.why });
    }
    const note = req.body && req.body.note;
    try {
      const out = kind === 'approve'
        ? store.approveRequest(req.params.id, { decidedBy: o.username, via: OWNER_CHANNEL, note })
        : store.rejectRequest(req.params.id, { decidedBy: o.username, via: OWNER_CHANNEL, note });
      try { store.snapshot(); } catch {}
      res.json({ ok: true, ...out });
    } catch (err) { fail(res, err); }
  };
  app.post('/api/security/requests/:id/approve', decideLimit, decide('approve'));
  app.post('/api/security/requests/:id/reject', decideLimit, decide('reject'));

  app.post('/api/security/discover', writeLimit, async (req, res) => {
    if (!store) return unavailable(res);
    if (!sessionUser(req, res)) return;
    try { res.json({ ok: true, ...(await discover()) }); }
    catch (err) { fail(res, err); }
  });

  let probing = null;
  async function probeAll() {
    if (!store) return { probed: 0, stored: 0 };
    if (probing) return probing;
    probing = runProbes(store, probeDeps).finally(() => { probing = null; });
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
    res.json({ ok: true, states: STATES, assetTypes: ASSET_TYPES, roles: ROLES, agentDiscoverySources: AGENT_DISCOVERY_SOURCES, resultStatuses: RESULT_STATUSES, requestStatuses: REQUEST_STATUSES });
  });
  app.get('/api/security/catalog', read((req, res) => res.json({ ok: true, catalog: store.catalog })));
  app.get('/api/security/portfolio', read((req, res) => {
    const p = store.portfolio();
    const u = req.authUser;
    const approverList = getApprovers();
    const canApprove = req.authVia === 'session' && u && u.role === 'admin'
      && (!approverList.length || approverList.map(s => String(s).toLowerCase()).includes(String(u.username).toLowerCase()));
    res.json({ ok: true, viewer: { canApprove: !!canApprove, canRequest: req.authVia === 'session' && !!u && (u.role === 'admin' || u.role === 'editor') }, ...p });
  }));
  app.get('/api/security/assets', read((req, res) => {
    res.json({ ok: true, assets: store.listAssets({ includeRetired: req.query.retired === '1' }).map(a => store.assetMetrics(a)).map(({ _num, _den, ...a }) => a) });
  }));
  app.get('/api/security/assets/:id', read((req, res) => {
    const a = store.getAsset(String(req.params.id).toLowerCase());
    if (!a) return res.status(404).json({ ok: false, error: 'asset not found' });
    const { _num, _den, ...m } = store.assetMetrics(a);
    res.json({ ok: true, asset: m, requests: store.listRequests({ asset: a.id }), audit: store.listAudit({ asset: a.id, limit: 200 }), hardening: store.listHardening({ asset: a.id }) });
  }));
  app.get('/api/security/requests', read((req, res) => {
    res.json({ ok: true, requests: store.listRequests({ status: req.query.status ? String(req.query.status) : '' }) });
  }));
  app.get('/api/security/audit', read((req, res) => {
    res.json({ ok: true, audit: store.listAudit({ asset: req.query.asset ? String(req.query.asset) : '', limit: req.query.limit }) });
  }));
  app.get('/api/security/audit/export', read((req, res) => {
    const format = String(req.query.format || 'csv').toLowerCase();
    if (format !== 'csv' && format !== 'json') return res.status(400).json({ ok: false, error: 'format must be csv or json' });
    const rows = store.listAudit({ limit: 10000 }).reverse();
    const stamp = new Date().toISOString().slice(0, 10);
    res.set('Content-Disposition', `attachment; filename="overclaw-security-audit-${stamp}.${format}"`);
    if (format === 'json') return res.type('application/json').send(JSON.stringify({ exported_at: new Date().toISOString(), count: rows.length, audit: rows }, null, 2));
    res.type('text/csv').send(auditCsv(rows));
  }));
  app.get('/api/security/trend', read((req, res) => res.json({ ok: true, trend: store.trend({ days: req.query.days }) })));
  app.get('/api/security/hardening', read((req, res) => res.json({ ok: true, hardening: store.listHardening({ asset: req.query.asset ? String(req.query.asset) : '' }) })));

  // ── Pages ──
  app.get('/security', (req, res) => {
    res.render('security-portfolio', { title: 'Security | OverClaw', currentPath: '/security' });
  });
  app.get('/security/vault', (req, res) => {
    res.render('security', { title: 'Vault Security', currentPath: '/security/vault' });
  });

  return { discover, probeAll };
}

module.exports = registerSecurityRoutes;
module.exports.ownerSession = ownerSession;
module.exports.auditCsv = auditCsv;
