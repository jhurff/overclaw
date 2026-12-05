'use strict';

/**
 * Portfolio security: asset inventory, per-asset security state, owner
 * approval of state changes, an append-only audit log, check results,
 * scoring and daily snapshots. See docs/security.md.
 *
 * States: not_enabled, monitored (read-only checks), active_defense (agents
 * may make hardening writes once a write action exists; none ship yet).
 *
 * A state only changes through approveRequest(), and approveRequest() only
 * accepts the owner session channel. The HTTP layer decides who that is; this
 * module refuses every other channel as a second line of defense.
 *
 * Nothing here raises alerts or calls a notifier. Findings carry an
 * `alertable` flag that is true only for verified, current, actionable fails.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { redactText } = require('./redact');

const STATES = ['not_enabled', 'monitored', 'active_defense'];
const ENABLED_STATES = ['monitored', 'active_defense'];
const ASSET_TYPES = ['node', 'service', 'platform', 'app', 'endpoint'];
const ROLES = ['agent_runtime', 'app_host', 'both'];
const DISCOVERY_SOURCES = ['seed', 'instance_nodes', 'registry', 'heartbeat', 'synthetics', 'agent_api'];
const AGENT_DISCOVERY_SOURCES = ['seed', 'synthetics', 'agent_api'];
const RESULT_STATUSES = ['pass', 'warn', 'fail', 'unknown', 'not_applicable'];
const REQUEST_STATUSES = ['pending', 'approved', 'rejected', 'cancelled'];
const OWNER_CHANNEL = 'owner_session';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS security_assets (
  id               TEXT PRIMARY KEY,
  name             TEXT NOT NULL,
  type             TEXT NOT NULL,
  role             TEXT NOT NULL DEFAULT 'app_host',
  owner            TEXT,
  provider         TEXT,
  host             TEXT,
  url              TEXT,
  parent_id        TEXT,
  description      TEXT,
  discovery_source TEXT NOT NULL,
  state            TEXT NOT NULL DEFAULT 'not_enabled',
  state_changed_at INTEGER,
  last_seen_at     INTEGER,
  retired          INTEGER NOT NULL DEFAULT 0,
  recorded_by      TEXT NOT NULL,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sa_state ON security_assets(state);

CREATE TABLE IF NOT EXISTS security_state_requests (
  id            TEXT PRIMARY KEY,
  asset_id      TEXT NOT NULL,
  from_state    TEXT NOT NULL,
  to_state      TEXT NOT NULL,
  reason        TEXT NOT NULL,
  requested_by  TEXT NOT NULL,
  requested_via TEXT NOT NULL,
  requested_at  INTEGER NOT NULL,
  status        TEXT NOT NULL DEFAULT 'pending',
  decided_by    TEXT,
  decided_via   TEXT,
  decided_at    INTEGER,
  decision_note TEXT
);
CREATE INDEX IF NOT EXISTS idx_ssr_asset  ON security_state_requests(asset_id);
CREATE INDEX IF NOT EXISTS idx_ssr_status ON security_state_requests(status);

CREATE TABLE IF NOT EXISTS security_audit (
  seq          INTEGER PRIMARY KEY AUTOINCREMENT,
  id           TEXT NOT NULL UNIQUE,
  ts           INTEGER NOT NULL,
  event        TEXT NOT NULL,
  asset_id     TEXT,
  request_id   TEXT,
  actor        TEXT NOT NULL,
  actor_via    TEXT NOT NULL,
  requested_by TEXT,
  approver     TEXT,
  reason       TEXT,
  state_before TEXT,
  state_after  TEXT,
  detail       TEXT
);
CREATE INDEX IF NOT EXISTS idx_sau_asset ON security_audit(asset_id);
CREATE TRIGGER IF NOT EXISTS security_audit_no_update BEFORE UPDATE ON security_audit
BEGIN SELECT RAISE(ABORT, 'security_audit is append-only'); END;
CREATE TRIGGER IF NOT EXISTS security_audit_no_delete BEFORE DELETE ON security_audit
BEGIN SELECT RAISE(ABORT, 'security_audit is append-only'); END;

CREATE TABLE IF NOT EXISTS security_check_results (
  id          TEXT PRIMARY KEY,
  asset_id    TEXT NOT NULL,
  check_id    TEXT NOT NULL,
  status      TEXT NOT NULL,
  evidence    TEXT,
  observed_at INTEGER NOT NULL,
  source      TEXT NOT NULL,
  recorded_by TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_scr_asset_check ON security_check_results(asset_id, check_id, observed_at DESC);

CREATE TABLE IF NOT EXISTS security_hardening_writes (
  id          TEXT PRIMARY KEY,
  asset_id    TEXT NOT NULL,
  change      TEXT NOT NULL,
  agent       TEXT NOT NULL,
  before      TEXT NOT NULL,
  after       TEXT NOT NULL,
  rollback    TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'recorded',
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_shw_asset ON security_hardening_writes(asset_id);

CREATE TABLE IF NOT EXISTS security_snapshots (
  day           TEXT PRIMARY KEY,
  score         REAL,
  coverage      REAL NOT NULL,
  total         INTEGER NOT NULL,
  enabled       INTEGER NOT NULL,
  monitored     INTEGER NOT NULL,
  active_defense INTEGER NOT NULL,
  scored_assets INTEGER NOT NULL,
  failing       INTEGER NOT NULL,
  detail        TEXT,
  taken_at      INTEGER NOT NULL
);
`;

const ID_RE = /^[a-z0-9][a-z0-9:._-]{0,79}$/;

class SecurityError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

function str(v, max) {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  if (!s) return null;
  return s.length > max ? s.slice(0, max) : s;
}

/** Text that may be shown in the UI or API: trimmed and run through redaction. */
function safeText(v, max) {
  const s = str(v, max * 2);
  if (s === null) return null;
  return redactText(s).text.slice(0, max);
}

function slug(s) {
  return String(s || '').toLowerCase().replace(/\([^)]*\)/g, ' ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
}

function toMs(v) {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v === 'number' && Number.isFinite(v)) return v < 1e12 ? Math.round(v * 1000) : Math.round(v);
  const t = Date.parse(String(v));
  if (Number.isNaN(t)) throw new SecurityError('bad timestamp: ' + String(v).slice(0, 40));
  return t;
}

function newId(prefix) {
  const d = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  return `${prefix}-${d}-${crypto.randomBytes(4).toString('hex')}`;
}

/** Public https/http URL with no credentials, or null. */
function cleanUrl(v) {
  const s = str(v, 500);
  if (!s) return null;
  let u;
  try { u = new URL(s); } catch { throw new SecurityError('url must be an absolute http(s) URL'); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new SecurityError('url must be http or https');
  if (u.username || u.password) throw new SecurityError('url must not contain credentials');
  u.search = ''; u.hash = '';
  return u.toString();
}

/** Calendar day in the operator's zone, YYYY-MM-DD. */
function dayKey(ms, timeZone = 'America/New_York') {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
}

// ── Check catalog ──────────────────────────────────────────────────────────

const REPO_CATALOG = path.join(__dirname, '..', 'config', 'security-checks.json');
const HOST_CATALOG = path.join(__dirname, '..', 'data', 'security-checks.json');

function normalizeCatalog(raw, source) {
  const c = raw && typeof raw === 'object' ? raw : {};
  const values = Object.assign({ pass: 1, warn: 0.5, fail: 0 }, c.status_values || {});
  const checks = [];
  const seen = new Set();
  for (const ch of Array.isArray(c.checks) ? c.checks : []) {
    const id = str(ch && ch.id, 60);
    if (!id || !/^[a-z0-9_]+$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    const weight = Number(ch.weight);
    checks.push({
      id,
      category: str(ch.category, 40) || 'other',
      title: str(ch.title, 200) || id,
      weight: Number.isFinite(weight) && weight >= 0 ? weight : 1,
      source: ch.source === 'overclaw_probe' ? 'overclaw_probe' : 'agent',
      applies_to: (Array.isArray(ch.applies_to) ? ch.applies_to : ASSET_TYPES).filter(t => ASSET_TYPES.includes(t)),
      max_age_hours: Math.max(1, Number(ch.max_age_hours) || 168),
      remediation: str(ch.remediation, 400),
    });
  }
  return { version: str(c.version, 40) || 'unversioned', provisional: c.provisional !== false, status_values: values, checks, source };
}

function loadCatalog({ hostPath = HOST_CATALOG, repoPath = REPO_CATALOG } = {}) {
  for (const [p, label] of [[hostPath, 'host'], [repoPath, 'repo']]) {
    try {
      if (p && fs.existsSync(p)) return normalizeCatalog(JSON.parse(fs.readFileSync(p, 'utf8')), label);
    } catch (err) {
      if (label === 'host') continue; // bad host override falls back to the repo copy
      throw err;
    }
  }
  return normalizeCatalog({ checks: [] }, 'empty');
}

// ── Store ──────────────────────────────────────────────────────────────────

class SecurityStore {
  constructor(db, { catalog, now = () => Date.now(), timeZone = 'America/New_York' } = {}) {
    this.db = db;
    this.now = now;
    this.timeZone = timeZone;
    this.catalog = catalog || loadCatalog();
    this.db.exec(SCHEMA);
  }

  setCatalog(catalog) { this.catalog = catalog; }

  _checkMap() {
    const m = new Map();
    for (const c of this.catalog.checks) m.set(c.id, c);
    return m;
  }

  // ── Audit (append-only) ──
  _audit(e) {
    const row = {
      id: newId('aud'),
      ts: this.now(),
      event: e.event,
      asset_id: e.asset_id || null,
      request_id: e.request_id || null,
      actor: e.actor,
      actor_via: e.actor_via,
      requested_by: e.requested_by || null,
      approver: e.approver || null,
      reason: e.reason || null,
      state_before: e.state_before || null,
      state_after: e.state_after || null,
      detail: e.detail ? JSON.stringify(e.detail) : null,
    };
    this.db.prepare(`INSERT INTO security_audit (id, ts, event, asset_id, request_id, actor, actor_via, requested_by, approver, reason, state_before, state_after, detail)
      VALUES (@id, @ts, @event, @asset_id, @request_id, @actor, @actor_via, @requested_by, @approver, @reason, @state_before, @state_after, @detail)`).run(row);
    return row;
  }

  listAudit({ asset = '', limit = 500, since } = {}) {
    const where = []; const args = [];
    if (asset) { where.push('asset_id = ?'); args.push(String(asset)); }
    if (since) { where.push('ts >= ?'); args.push(toMs(since)); }
    const lim = Math.min(Math.max(parseInt(limit, 10) || 500, 1), 10000);
    const rows = this.db.prepare(`SELECT * FROM security_audit ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY seq DESC LIMIT ${lim}`).all(...args);
    return rows.map(r => ({ ...r, detail: r.detail ? JSON.parse(r.detail) : null }));
  }

  // ── Assets ──
  getAsset(id) {
    return this.db.prepare('SELECT * FROM security_assets WHERE id = ?').get(String(id)) || null;
  }

  listAssets({ includeRetired = false } = {}) {
    return this.db.prepare(`SELECT * FROM security_assets ${includeRetired ? '' : 'WHERE retired = 0'} ORDER BY name COLLATE NOCASE`).all();
  }

  /**
   * Create or update an asset. Never changes `state`: a body that asks for a
   * different state is rejected so callers learn to file a request.
   */
  upsertAsset(body, { recordedBy, source, via = 'agent_key' } = {}) {
    const b = body || {};
    const name = str(b.name, 120);
    let id = str(b.id, 80);
    if (!id && name) id = (str(b.type, 20) || 'asset') + ':' + slug(name);
    if (!id) throw new SecurityError('id or name is required');
    id = id.toLowerCase();
    if (!ID_RE.test(id)) throw new SecurityError('id must be 1-80 chars of lowercase letters, digits, colon, dot, dash or underscore');
    const existing = this.getAsset(id);
    if (b.state !== undefined && b.state !== null && b.state !== (existing ? existing.state : 'not_enabled')) {
      throw new SecurityError('state cannot be set here; file a state change request for owner approval', 403);
    }
    const discovery = str(b.discovery_source, 30) || source || 'agent_api';
    if (!DISCOVERY_SOURCES.includes(discovery)) throw new SecurityError('discovery_source must be one of ' + DISCOVERY_SOURCES.join(', '));
    const type = str(b.type, 20) || (existing && existing.type);
    if (!type || !ASSET_TYPES.includes(type)) throw new SecurityError('type must be one of ' + ASSET_TYPES.join(', '));
    const role = str(b.role, 20) || (existing && existing.role) || 'app_host';
    if (!ROLES.includes(role)) throw new SecurityError('role must be one of ' + ROLES.join(', '));
    if (b.parent_id && !this.getAsset(String(b.parent_id).toLowerCase())) throw new SecurityError('parent asset not found: ' + String(b.parent_id).slice(0, 80), 404);
    const t = this.now();
    const lastSeen = b.last_seen_at !== undefined ? toMs(b.last_seen_at) : null;
    const row = {
      id,
      name: name || (existing && existing.name),
      type,
      role,
      owner: b.owner !== undefined ? safeText(b.owner, 80) : (existing ? existing.owner : null),
      provider: b.provider !== undefined ? safeText(b.provider, 80) : (existing ? existing.provider : null),
      host: b.host !== undefined ? safeText(b.host, 200) : (existing ? existing.host : null),
      url: b.url !== undefined ? cleanUrl(b.url) : (existing ? existing.url : null),
      parent_id: b.parent_id !== undefined ? (b.parent_id ? String(b.parent_id).toLowerCase() : null) : (existing ? existing.parent_id : null),
      description: b.description !== undefined ? safeText(b.description, 500) : (existing ? existing.description : null),
      discovery_source: existing ? existing.discovery_source : discovery,
      last_seen_at: lastSeen !== null ? Math.max(lastSeen, (existing && existing.last_seen_at) || 0) : (existing ? existing.last_seen_at : null),
      retired: b.retired !== undefined ? (b.retired ? 1 : 0) : (existing ? existing.retired : 0),
      recorded_by: recordedBy || 'unknown',
    };
    if (!row.name) throw new SecurityError('name is required');
    if (existing) {
      this.db.prepare(`UPDATE security_assets SET name=@name, type=@type, role=@role, owner=@owner, provider=@provider, host=@host, url=@url,
        parent_id=@parent_id, description=@description, last_seen_at=@last_seen_at, retired=@retired, recorded_by=@recorded_by, updated_at=@updated_at WHERE id=@id`)
        .run({ ...row, updated_at: t });
      if (row.retired !== existing.retired) {
        this._audit({ event: row.retired ? 'asset_retired' : 'asset_restored', asset_id: id, actor: row.recorded_by, actor_via: via, state_before: existing.state, state_after: existing.state });
      }
    } else {
      this.db.prepare(`INSERT INTO security_assets (id, name, type, role, owner, provider, host, url, parent_id, description, discovery_source, state, last_seen_at, retired, recorded_by, created_at, updated_at)
        VALUES (@id, @name, @type, @role, @owner, @provider, @host, @url, @parent_id, @description, @discovery_source, 'not_enabled', @last_seen_at, @retired, @recorded_by, @t, @t)`)
        .run({ ...row, t });
      this._audit({ event: 'asset_added', asset_id: id, actor: row.recorded_by, actor_via: via, state_after: 'not_enabled', detail: { discovery_source: discovery } });
    }
    return this.getAsset(id);
  }

  /** Discovery only bumps last_seen and fills empty fields; it never renames or changes state. */
  discoverAsset(body, { source }) {
    const id = String(body.id).toLowerCase();
    const existing = this.getAsset(id);
    if (!existing) return { created: true, asset: this.upsertAsset({ ...body, discovery_source: source }, { recordedBy: 'discovery', source, via: 'system' }) };
    const lastSeen = body.last_seen_at ? toMs(body.last_seen_at) : null;
    if (lastSeen && lastSeen > (existing.last_seen_at || 0)) {
      this.db.prepare('UPDATE security_assets SET last_seen_at = ?, updated_at = ? WHERE id = ?').run(lastSeen, this.now(), id);
    }
    return { created: false, asset: this.getAsset(id) };
  }

  // ── State change requests ──
  getRequest(id) {
    return this.db.prepare('SELECT * FROM security_state_requests WHERE id = ?').get(String(id)) || null;
  }

  listRequests({ status = '', asset = '' } = {}) {
    if (status && !REQUEST_STATUSES.includes(status)) throw new SecurityError('status must be one of ' + REQUEST_STATUSES.join(', '));
    const where = []; const args = [];
    if (status) { where.push('status = ?'); args.push(status); }
    if (asset) { where.push('asset_id = ?'); args.push(String(asset)); }
    return this.db.prepare(`SELECT * FROM security_state_requests ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY requested_at DESC LIMIT 500`).all(...args);
  }

  requestStateChange(body, { requestedBy, via }) {
    const b = body || {};
    const asset = this.getAsset(String(b.asset_id || '').toLowerCase());
    if (!asset) throw new SecurityError('asset not found', 404);
    if (asset.retired) throw new SecurityError('asset is retired', 409);
    const to = str(b.to_state, 20);
    if (!STATES.includes(to)) throw new SecurityError('to_state must be one of ' + STATES.join(', '));
    if (to === asset.state) throw new SecurityError('asset is already ' + to, 409);
    const reason = safeText(b.reason, 500);
    if (!reason || reason.length < 5) throw new SecurityError('reason is required (at least 5 characters)');
    const pending = this.db.prepare("SELECT id FROM security_state_requests WHERE asset_id = ? AND status = 'pending'").get(asset.id);
    if (pending) throw new SecurityError('a request is already pending for this asset: ' + pending.id, 409);
    const row = {
      id: newId('ssr'), asset_id: asset.id, from_state: asset.state, to_state: to, reason,
      requested_by: requestedBy, requested_via: via, requested_at: this.now(),
    };
    this.db.prepare(`INSERT INTO security_state_requests (id, asset_id, from_state, to_state, reason, requested_by, requested_via, requested_at)
      VALUES (@id, @asset_id, @from_state, @to_state, @reason, @requested_by, @requested_via, @requested_at)`).run(row);
    this._audit({ event: 'state_requested', asset_id: asset.id, request_id: row.id, actor: requestedBy, actor_via: via, requested_by: requestedBy, reason, state_before: asset.state, state_after: to });
    return this.getRequest(row.id);
  }

  _decide(id, decision, { decidedBy, via, note }) {
    if (via !== OWNER_CHANNEL) throw new SecurityError('only the owner, signed in to OverClaw, can approve or reject security state changes', 403);
    if (!decidedBy) throw new SecurityError('approver identity is required', 403);
    const req = this.getRequest(id);
    if (!req) throw new SecurityError('request not found', 404);
    if (req.status !== 'pending') throw new SecurityError('request is ' + req.status, 409);
    const asset = this.getAsset(req.asset_id);
    if (!asset) throw new SecurityError('asset not found', 404);
    const t = this.now();
    const noteText = safeText(note, 500);
    const run = this.db.transaction(() => {
      if (decision === 'approved') {
        if (asset.state !== req.from_state) throw new SecurityError(`asset state changed since the request (now ${asset.state}); file a new request`, 409);
        this.db.prepare('UPDATE security_assets SET state = ?, state_changed_at = ?, updated_at = ? WHERE id = ?').run(req.to_state, t, t, asset.id);
      }
      this.db.prepare('UPDATE security_state_requests SET status = ?, decided_by = ?, decided_via = ?, decided_at = ?, decision_note = ? WHERE id = ? AND status = \'pending\'')
        .run(decision, decidedBy, via, t, noteText, req.id);
      this._audit({
        event: decision === 'approved' ? 'state_approved' : 'state_rejected',
        asset_id: asset.id, request_id: req.id, actor: decidedBy, actor_via: via,
        requested_by: req.requested_by, approver: decidedBy, reason: req.reason,
        state_before: req.from_state, state_after: decision === 'approved' ? req.to_state : req.from_state,
        detail: noteText ? { note: noteText } : null,
      });
    });
    run();
    return { request: this.getRequest(req.id), asset: this.getAsset(asset.id) };
  }

  approveRequest(id, opts) { return this._decide(id, 'approved', opts || {}); }
  rejectRequest(id, opts) { return this._decide(id, 'rejected', opts || {}); }

  /** The requester (same name) can withdraw a pending request. It never changes state. */
  cancelRequest(id, { by, via }) {
    const req = this.getRequest(id);
    if (!req) throw new SecurityError('request not found', 404);
    if (req.status !== 'pending') throw new SecurityError('request is ' + req.status, 409);
    if (req.requested_by !== by) throw new SecurityError('only the requester can cancel a request', 403);
    const t = this.now();
    this.db.prepare("UPDATE security_state_requests SET status = 'cancelled', decided_by = ?, decided_via = ?, decided_at = ? WHERE id = ?").run(by, via, t, id);
    this._audit({ event: 'state_request_cancelled', asset_id: req.asset_id, request_id: id, actor: by, actor_via: via, requested_by: req.requested_by, reason: req.reason, state_before: req.from_state, state_after: req.from_state });
    return this.getRequest(id);
  }

  // ── Check results ──
  recordResults(list, { recordedBy, source }) {
    const items = Array.isArray(list) ? list : [list];
    if (!items.length || items.length > 500) throw new SecurityError('send 1-500 results');
    const checks = this._checkMap();
    const t = this.now();
    const out = [];
    const insert = this.db.prepare(`INSERT INTO security_check_results (id, asset_id, check_id, status, evidence, observed_at, source, recorded_by, created_at)
      VALUES (@id, @asset_id, @check_id, @status, @evidence, @observed_at, @source, @recorded_by, @created_at)`);
    const run = this.db.transaction(() => {
      for (const r of items) {
        const asset = this.getAsset(String((r && r.asset_id) || '').toLowerCase());
        if (!asset) throw new SecurityError('asset not found: ' + String(r && r.asset_id).slice(0, 80), 404);
        if (!ENABLED_STATES.includes(asset.state)) throw new SecurityError(`asset ${asset.id} is not enabled for security; results are only accepted for monitored or active_defense assets`, 409);
        const check = checks.get(String(r.check_id || ''));
        if (!check) throw new SecurityError('unknown check_id: ' + String(r.check_id).slice(0, 60));
        if (!RESULT_STATUSES.includes(r.status)) throw new SecurityError('status must be one of ' + RESULT_STATUSES.join(', '));
        const observed = r.observed_at ? toMs(r.observed_at) : t;
        if (observed > t + 5 * 60 * 1000) throw new SecurityError('observed_at is in the future');
        const evidence = safeText(r.evidence, 600);
        if (r.status === 'fail' && !evidence) throw new SecurityError('a fail result needs evidence (what was observed, with no secrets)');
        const row = { id: newId('scr'), asset_id: asset.id, check_id: check.id, status: r.status, evidence, observed_at: observed, source, recorded_by: recordedBy, created_at: t };
        insert.run(row);
        out.push(row);
      }
    });
    run();
    return out;
  }

  _latestResults(assetId) {
    return this.db.prepare(`SELECT r.* FROM security_check_results r
      JOIN (SELECT check_id, MAX(observed_at) AS m FROM security_check_results WHERE asset_id = ? GROUP BY check_id) x
        ON x.check_id = r.check_id AND x.m = r.observed_at
      WHERE r.asset_id = ?`).all(assetId, assetId);
  }

  // ── Hardening writes (gated record type; no write actions ship yet) ──
  recordHardeningWrite(body, { agent }) {
    const b = body || {};
    const asset = this.getAsset(String(b.asset_id || '').toLowerCase());
    if (!asset) throw new SecurityError('asset not found', 404);
    if (asset.state !== 'active_defense') throw new SecurityError('Active Defense is not approved for this asset; hardening writes are blocked', 403);
    const row = {
      id: newId('shw'), asset_id: asset.id,
      change: safeText(b.change, 500), agent,
      before: safeText(b.before, 2000), after: safeText(b.after, 2000), rollback: safeText(b.rollback, 2000),
      created_at: this.now(),
    };
    for (const k of ['change', 'before', 'after', 'rollback']) if (!row[k]) throw new SecurityError(k + ' is required');
    this.db.prepare(`INSERT INTO security_hardening_writes (id, asset_id, change, agent, before, after, rollback, created_at)
      VALUES (@id, @asset_id, @change, @agent, @before, @after, @rollback, @created_at)`).run(row);
    this._audit({ event: 'hardening_write', asset_id: asset.id, actor: agent, actor_via: 'agent_key', state_before: asset.state, state_after: asset.state, detail: { hardening_id: row.id, change: row.change } });
    return row;
  }

  listHardening({ asset = '' } = {}) {
    return asset
      ? this.db.prepare('SELECT * FROM security_hardening_writes WHERE asset_id = ? ORDER BY created_at DESC LIMIT 500').all(String(asset))
      : this.db.prepare('SELECT * FROM security_hardening_writes ORDER BY created_at DESC LIMIT 500').all();
  }

  // ── Scoring ──
  /**
   * Metrics for one asset. Not-enabled assets report `unmonitored` with a
   * null score. Enabled assets score only from current results; with none
   * the score stays null ("awaiting checks"), never a guess.
   */
  assetMetrics(asset) {
    const t = this.now();
    const values = this.catalog.status_values;
    const applicable = this.catalog.checks.filter(c => c.applies_to.includes(asset.type));
    const base = {
      id: asset.id, name: asset.name, type: asset.type, role: asset.role, owner: asset.owner, provider: asset.provider,
      host: asset.host, url: asset.url, parent_id: asset.parent_id, discovery_source: asset.discovery_source,
      state: asset.state, state_changed_at: asset.state_changed_at, last_seen_at: asset.last_seen_at,
      applicable_checks: applicable.length,
    };
    if (!ENABLED_STATES.includes(asset.state)) {
      return { ...base, enabled: false, status: 'unmonitored', score: null, checks: [], counts: null, findings: [] };
    }
    const latest = new Map(this._latestResults(asset.id).map(r => [r.check_id, r]));
    let num = 0; let den = 0;
    const counts = { pass: 0, warn: 0, fail: 0, unknown: 0, not_applicable: 0, stale: 0, missing: 0 };
    const checks = []; const findings = [];
    for (const c of applicable) {
      const r = latest.get(c.id);
      if (!r) { counts.missing += 1; checks.push({ check_id: c.id, title: c.title, category: c.category, weight: c.weight, status: 'missing', current: false }); continue; }
      const current = t - r.observed_at <= c.max_age_hours * 3600e3;
      const item = { check_id: c.id, title: c.title, category: c.category, weight: c.weight, status: r.status, current, observed_at: r.observed_at, evidence: r.evidence, source: r.source, recorded_by: r.recorded_by };
      checks.push(item);
      if (!current) { counts.stale += 1; continue; }
      counts[r.status] += 1;
      if (r.status in values) { num += c.weight * values[r.status]; den += c.weight; }
      if (r.status === 'fail' || r.status === 'warn') {
        findings.push({
          asset_id: asset.id, asset_name: asset.name, check_id: c.id, title: c.title, status: r.status, weight: c.weight,
          evidence: r.evidence, observed_at: r.observed_at, source: r.source, remediation: c.remediation,
          // Only a verified, current, actionable fail may alert.
          alertable: r.status === 'fail' && !!r.evidence && !!c.remediation,
        });
      }
    }
    const score = den > 0 ? Math.round((100 * num) / den) : null;
    return { ...base, enabled: true, status: score === null ? 'awaiting_checks' : 'scored', score, checks, counts, findings, _num: num, _den: den };
  }

  portfolio() {
    const assets = this.listAssets().map(a => this.assetMetrics(a));
    let num = 0; let den = 0;
    const byState = { not_enabled: 0, monitored: 0, active_defense: 0 };
    const byType = {};
    for (const a of assets) {
      byState[a.state] = (byState[a.state] || 0) + 1;
      const bt = byType[a.type] || (byType[a.type] = { total: 0, enabled: 0 });
      bt.total += 1; if (a.enabled) bt.enabled += 1;
      if (a.enabled) { num += a._num || 0; den += a._den || 0; }
    }
    for (const a of assets) { delete a._num; delete a._den; }
    const enabled = byState.monitored + byState.active_defense;
    const findings = assets.flatMap(a => a.findings).sort((x, y) => (y.status === 'fail') - (x.status === 'fail') || y.weight - x.weight);
    return {
      score: den > 0 ? Math.round((100 * num) / den) : null,
      score_basis: den > 0 ? 'weighted current check results across enabled assets' : 'no current check results on enabled assets yet',
      coverage: assets.length ? Math.round((1000 * enabled) / assets.length) / 10 : 0,
      totals: { assets: assets.length, enabled, not_enabled: byState.not_enabled, monitored: byState.monitored, active_defense: byState.active_defense, scored: assets.filter(a => a.score !== null).length },
      byType,
      catalog: { version: this.catalog.version, provisional: this.catalog.provisional, source: this.catalog.source },
      pending_requests: this.db.prepare("SELECT COUNT(*) AS n FROM security_state_requests WHERE status = 'pending'").get().n,
      findings,
      alertable: findings.filter(f => f.alertable).length,
      assets,
    };
  }

  /** One row per calendar day; later calls the same day refresh it. */
  snapshot() {
    const p = this.portfolio();
    const t = this.now();
    const row = {
      day: dayKey(t, this.timeZone), score: p.score, coverage: p.coverage, total: p.totals.assets, enabled: p.totals.enabled,
      monitored: p.totals.monitored, active_defense: p.totals.active_defense, scored_assets: p.totals.scored,
      failing: p.findings.filter(f => f.status === 'fail').length,
      detail: JSON.stringify({ assets: p.assets.filter(a => a.enabled).map(a => ({ id: a.id, score: a.score })) }),
      taken_at: t,
    };
    this.db.prepare(`INSERT INTO security_snapshots (day, score, coverage, total, enabled, monitored, active_defense, scored_assets, failing, detail, taken_at)
      VALUES (@day, @score, @coverage, @total, @enabled, @monitored, @active_defense, @scored_assets, @failing, @detail, @taken_at)
      ON CONFLICT(day) DO UPDATE SET score=excluded.score, coverage=excluded.coverage, total=excluded.total, enabled=excluded.enabled,
        monitored=excluded.monitored, active_defense=excluded.active_defense, scored_assets=excluded.scored_assets, failing=excluded.failing,
        detail=excluded.detail, taken_at=excluded.taken_at`).run(row);
    return row;
  }

  trend({ days = 90 } = {}) {
    const n = Math.min(Math.max(parseInt(days, 10) || 90, 1), 730);
    return this.db.prepare(`SELECT day, score, coverage, total, enabled, monitored, active_defense, scored_assets, failing, taken_at
      FROM security_snapshots ORDER BY day DESC LIMIT ${n}`).all().reverse();
  }
}

// ── Discovery from what OverClaw already knows ─────────────────────────────

function isRetiredStatus(s) { return /retired|inactive|removed/i.test(String(s || '')); }

/**
 * Build asset rows from instance nodes, the agent registry and heartbeats.
 * Returns plain rows; the caller passes them to store.discoverAsset().
 */
function discoverAssets({ instanceNodes = [], registry = [], heartbeats = [], operator = null } = {}) {
  const out = new Map();
  const lastByMachine = new Map();
  for (const hb of heartbeats || []) {
    if (!hb || !hb.date || !hb.machine) continue;
    const t = Date.parse(hb.date.length === 10 ? hb.date + 'T12:00' : hb.date);
    if (Number.isNaN(t)) continue;
    const k = String(hb.machine).toLowerCase();
    if (t > (lastByMachine.get(k) || 0)) lastByMachine.set(k, t);
  }
  const seen = (...keys) => keys.filter(Boolean).map(k => lastByMachine.get(String(k).toLowerCase()) || 0).reduce((a, b) => Math.max(a, b), 0) || null;

  for (const n of instanceNodes || []) {
    const name = str(n && n.name, 120);
    if (!name) continue;
    const id = 'node:' + slug(name);
    out.set(id, {
      id, name, type: 'node', role: 'agent_runtime', owner: operator, provider: str(n.os, 80),
      description: safeText(n.desc, 300), last_seen_at: seen(n.hbKey, name), source: 'instance_nodes',
    });
  }
  for (const r of registry || []) {
    if (!r || isRetiredStatus(r.status)) continue;
    const platform = str(r.platform, 120);
    if (!platform) continue;
    const m = platform.match(/^(.*?)\s*\(([^)]+)\)\s*$/);
    const base = (m ? m[1] : platform).trim();
    const host = m ? m[2].trim() : null;
    if (host) {
      const hid = 'node:' + slug(host);
      if (!out.has(hid)) out.set(hid, { id: hid, name: host, type: 'node', role: 'agent_runtime', owner: operator, source: 'registry', last_seen_at: seen(host) });
    }
    const pid = 'platform:' + slug(base);
    if (base && !out.has(pid)) out.set(pid, { id: pid, name: base, type: 'platform', role: 'agent_runtime', owner: operator, source: 'registry', last_seen_at: null });
  }
  return [...out.values()];
}

module.exports = {
  SecurityStore, SecurityError, loadCatalog, normalizeCatalog, discoverAssets, dayKey, slug,
  STATES, ENABLED_STATES, ASSET_TYPES, ROLES, DISCOVERY_SOURCES, AGENT_DISCOVERY_SOURCES, RESULT_STATUSES, REQUEST_STATUSES, OWNER_CHANNEL,
};
