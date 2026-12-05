'use strict';

/**
 * Portfolio security: asset inventory, per-asset security state, owner
 * approval of state changes, an append-only hash-chained audit log, check
 * results, scoring, coverage and daily snapshots. See docs/security.md.
 *
 * States: not_enabled, monitored (read-only checks), active_defense (agents
 * may make catalog hardening writes once a write action exists; none ship yet).
 *
 * A state only changes through approveRequest(), and approveRequest() only
 * accepts the owner session channel. The HTTP layer decides who that is; this
 * module refuses every other channel as a second line of defense.
 *
 * Scoring follows the check catalog (schema overclaw.security.catalog/1):
 *   per asset   known = 100 * sum(w * credit) / sum(w) over fresh results
 *               floor = same numerator over all applicable weight
 *               confidence = evaluated weight / applicable weight
 *               caps: critical fail 59, two fails of weight >= 8 69, one 79
 *               effective = capped known, or capped floor when confidence < 0.6
 *   portfolio   tier-weighted average (tier 1 = 3, 2 = 2, 3 = 1) over in-scope
 *               enabled assets, capped at 69 when any tier 1 asset is <= 59
 * A result older than 2x its check's frequency is unknown: no credit, no alert.
 * A fail alerts only when a second read at least 5 minutes later confirms it.
 *
 * Nothing here calls a notifier. Findings carry an `alertable` flag.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { redactText } = require('./redact');

const STATES = ['not_enabled', 'monitored', 'active_defense'];
const ENABLED_STATES = ['monitored', 'active_defense'];
// Built-in asset types. A loaded catalog adds its own asset_types.
const ASSET_TYPES = ['node', 'service', 'platform', 'app', 'endpoint'];
const ROLES = ['agent_runtime', 'app_host', 'both'];
const DISCOVERY_SOURCES = ['seed', 'instance_nodes', 'registry', 'heartbeat', 'synthetics', 'agent_api', 'catalog'];
const AGENT_DISCOVERY_SOURCES = ['seed', 'synthetics', 'agent_api'];
const RESULT_STATUSES = ['pass', 'warn', 'fail', 'excepted', 'unknown', 'n_a'];
const REQUEST_STATUSES = ['pending', 'approved', 'rejected', 'cancelled'];
const OWNER_CHANNEL = 'owner_session';
const CATALOG_SCHEMA = 'overclaw.security.catalog/1';

const DEFAULT_SCORING = {
  credit: { pass: 1, warn: 0.5, excepted: 0.5, fail: 0 },
  caps: { critical_fail: 59, two_or_more_weight_ge_8_fail: 69, one_weight_ge_8_fail: 79 },
  heavy_weight: 8,
  tier_weights: { 1: 3, 2: 2, 3: 1 },
  default_tier_weight: 1,
  portfolio_cap: 69,
  portfolio_cap_trigger: 59,
  confidence_min: 0.6,
  stale_factor: 2,
  alert_min_weight: 7,
  confirm_gap_ms: 5 * 60 * 1000,
  bands: [[90, 'good'], [75, 'fair'], [60, 'weak'], [0, 'poor']],
};

// Legacy audit event names (column `event`) and the catalog audit schema's
// event_type for each.
const EVENT_TYPES = {
  asset_added: 'asset.added',
  asset_retired: 'asset.retired',
  asset_restored: 'asset.restored',
  asset_merged: 'asset.merged',
  state_requested: 'enablement.requested',
  state_approved: 'enablement.approved',
  state_revoked: 'enablement.revoked',
  state_rejected: 'enablement.denied',
  state_request_cancelled: 'enablement.cancelled',
  hardening_write: 'action.executed',
  catalog_loaded: 'catalog.loaded',
};
const RESULT_FOR_EVENT = {
  asset_added: 'success', asset_retired: 'success', asset_restored: 'success', asset_merged: 'success',
  state_requested: 'n/a', state_approved: 'success', state_revoked: 'success', state_rejected: 'denied',
  state_request_cancelled: 'n/a', hardening_write: 'success', catalog_loaded: 'success',
};
const VIA_KIND = { owner_session: 'human', session: 'human', agent_key: 'agent', system: 'system' };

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

// Additive columns (catalog v1). ALTER TABLE ADD COLUMN only; nothing is
// rewritten, so the audit triggers never fire during migration.
const ADDED_COLUMNS = {
  security_assets: {
    tier: 'INTEGER', in_scope: 'INTEGER NOT NULL DEFAULT 1', wave: 'INTEGER', metadata: 'TEXT', aliases: "TEXT NOT NULL DEFAULT '[]'",
    verification: 'TEXT', catalog_managed: 'INTEGER NOT NULL DEFAULT 0',
  },
  security_check_results: { read_source: 'TEXT', evidence_hash: 'TEXT', critical: 'INTEGER NOT NULL DEFAULT 0', exception_id: 'TEXT' },
  security_audit: { event_type: 'TEXT', record: 'TEXT', prev_hash: 'TEXT', hash: 'TEXT' },
  security_hardening_writes: { action_id: 'TEXT' },
  security_snapshots: { asset_coverage_weighted: 'REAL', check_coverage: 'REAL', capped: 'TEXT' },
};

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,79}$/;
const CHECK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/;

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

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
/** ULID: 48-bit time plus 80 random bits, Crockford base32. */
function ulid(ms = Date.now()) {
  let t = Math.max(0, Math.floor(ms)); let time = '';
  for (let i = 0; i < 10; i++) { time = CROCKFORD[t % 32] + time; t = Math.floor(t / 32); }
  const rnd = crypto.randomBytes(16); let r = '';
  for (let i = 0; i < 16; i++) r += CROCKFORD[rnd[i] % 32];
  return time + r;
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

/** ISO 8601 local time with its UTC offset, for example 2026-12-05T07:05:00-05:00. */
function isoInZone(ms, timeZone = 'America/New_York') {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(ms)).map(p => [p.type, p.value]));
  const local = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  const off = Math.round((local - Math.floor(ms / 1000) * 1000) / 60000);
  const sign = off < 0 ? '-' : '+';
  const a = Math.abs(off);
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${sign}${String(Math.floor(a / 60)).padStart(2, '0')}:${String(a % 60).padStart(2, '0')}`;
}

/** JSON with sorted object keys, for hashing. */
function canonical(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v === undefined ? null : v);
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  return '{' + Object.keys(v).sort().filter(k => v[k] !== undefined).map(k => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
}
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function bandFor(score, bands = DEFAULT_SCORING.bands) {
  if (score === null || score === undefined) return null;
  for (const [min, name] of bands) if (score >= min) return name;
  return 'poor';
}
const round1 = (n) => Math.round(n * 10) / 10;

// ── Check catalog ──────────────────────────────────────────────────────────

const REPO_CATALOG = path.join(__dirname, '..', 'config', 'security-checks.json');
// The operator's full catalog lives on the host, outside git: it names real
// hosts, accounts and people. data/ is gitignored.
const HOST_CATALOG = process.env.OVERCLAW_SECURITY_CATALOG || path.join(__dirname, '..', 'data', 'security-catalog.json');

// Checks OverClaw can run itself. A catalog check may name a runner; these
// ids get one by default.
const DEFAULT_RUNNERS = {
  'WEB-01': 'tls_expiry', 'WEB-03': 'https_redirect', 'WEB-04': 'hsts', 'WEB-05': 'security_headers',
  'WEB-06': 'version_disclosure', 'BRAIN-07': 'enablement_integrity',
};
const RUNNERS = ['tls_expiry', 'https_redirect', 'hsts', 'security_headers', 'version_disclosure', 'enablement_integrity'];

const FREQ_UNITS = { s: 1, m: 60, h: 3600, d: 86400, w: 604800 };
function parseFrequency(f) {
  const m = String(f || '').trim().match(/^(\d+(?:\.\d+)?)\s*([smhdw])$/i);
  return m ? Math.round(Number(m[1]) * FREQ_UNITS[m[2].toLowerCase()]) : null;
}

/**
 * Parse an applies_when predicate: "key=value", "key!=value" or
 * "key in (a, b)". Returns null for an empty predicate.
 */
function parsePredicate(s) {
  const t = String(s || '').trim();
  if (!t) return null;
  let m = t.match(/^([A-Za-z_][\w.-]*)\s+in\s*\(([^)]*)\)$/i);
  if (m) return { key: m[1], op: 'in', values: m[2].split(',').map(v => v.trim()).filter(Boolean), text: t };
  m = t.match(/^([A-Za-z_][\w.-]*)\s*(!=|=)\s*(.+)$/);
  if (m) return { key: m[1], op: m[2], values: [m[3].trim()], text: t };
  return { key: null, op: 'unparsed', values: [], text: t };
}

/** True when the predicate holds for the asset. A missing key does not hold. */
function predicateHolds(pred, asset, metadata) {
  if (!pred) return true;
  if (pred.op === 'unparsed') return true; // shown in the detail view; scored as applicable
  const md = metadata || {};
  let v = Object.prototype.hasOwnProperty.call(md, pred.key) ? md[pred.key] : asset ? asset[pred.key] : undefined;
  if (v === undefined || v === null) return false;
  v = String(v).toLowerCase();
  const vals = pred.values.map(x => String(x).toLowerCase());
  if (pred.op === 'in' || pred.op === '=') return vals.includes(v);
  return !vals.includes(v);
}

function strList(v, max = 40, each = 80) {
  return (Array.isArray(v) ? v : []).map(x => str(x, each)).filter(Boolean).slice(0, max);
}

function normalizeCheck(ch, typeIds) {
  const id = str(ch && ch.id, 40);
  if (!id || !CHECK_ID_RE.test(id)) return null;
  const weight = Number(ch.weight);
  const freqSec = Number(ch.frequency_seconds) > 0 ? Math.round(Number(ch.frequency_seconds))
    : parseFrequency(ch.frequency) || (Number(ch.max_age_hours) > 0 ? Math.round(Number(ch.max_age_hours) * 1800) : 86400);
  const appliesTo = Array.isArray(ch.applies_to) ? ch.applies_to.map(String) : ['all'];
  const reads = ch.reads && typeof ch.reads === 'object' ? Object.fromEntries(Object.entries(ch.reads).slice(0, 30).map(([k, v]) => [String(k).slice(0, 40), safeText(v, 600)])) : null;
  const runner = str(ch.runner, 40) || DEFAULT_RUNNERS[id] || null;
  return {
    id,
    name: str(ch.name || ch.title, 200) || id,
    category: str(ch.category, 40) || (id.includes('-') ? id.split('-')[0] : 'other'),
    applies_to: appliesTo.includes('all') ? ['all'] : appliesTo.filter(t => !typeIds || typeIds.has(t)),
    applies_when: parsePredicate(ch.applies_when),
    critical: ch.critical === true,
    critical_when: str(ch.critical_when, 300),
    weight: Number.isFinite(weight) && weight >= 0 ? weight : 1,
    frequency: str(ch.frequency, 20) || null,
    frequency_seconds: Math.max(60, freqSec),
    soc2: strList(ch.soc2, 20, 20),
    nist_csf: strList(ch.nist_csf, 20, 20),
    nist_ai_rmf: strList(ch.nist_ai_rmf, 20, 20),
    source: ['direct', 'attestation', 'vanta'].includes(ch.source) ? ch.source : 'direct',
    runner: RUNNERS.includes(runner) ? runner : null,
    reads,
    criteria: { pass: safeText(ch.pass, 400), warn: safeText(ch.warn, 400), fail: safeText(ch.fail, 400) },
    notes: safeText(ch.notes || ch.remediation, 600),
  };
}

function normalizeAsset(a, typeIds) {
  const id = str(a && a.id, 80);
  if (!id || !ID_RE.test(id)) return null;
  const type = str(a.type, 40);
  if (!type || (typeIds && !typeIds.has(type) && !ASSET_TYPES.includes(type))) return null;
  const tier = [1, 2, 3].includes(Number(a.tier)) ? Number(a.tier) : null;
  const wave = Number.isInteger(Number(a.recommended_wave)) ? Number(a.recommended_wave) : null;
  let url = null;
  try { url = a.reachable_at && /^https?:\/\//i.test(String(a.reachable_at)) ? cleanUrl(a.reachable_at) : null; } catch { url = null; }
  const md = a.metadata && typeof a.metadata === 'object' && !Array.isArray(a.metadata) ? a.metadata : {};
  if (!url && md.host && /^[a-z0-9.-]+$/i.test(String(md.host)) && /website|web/.test(type)) url = `https://${md.host}/`;
  return {
    id, type, tier, wave,
    name: str(a.name, 120) || id,
    owner: safeText(a.owner_company, 80),
    host: url ? null : safeText(a.reachable_at, 200),
    url,
    in_scope: a.in_scope === false ? 0 : 1,
    description: safeText(a.notes, 500),
    verification: safeText(a.verification, 300),
    metadata: sanitizeMetadata(md),
  };
}

/** Flat, redacted metadata: scalars and short lists only. */
function sanitizeMetadata(md) {
  const out = {};
  for (const [k, v] of Object.entries(md || {}).slice(0, 40)) {
    const key = String(k).slice(0, 40);
    if (v === null || typeof v === 'boolean' || typeof v === 'number') out[key] = v;
    else if (typeof v === 'string') out[key] = safeText(v, 300);
    else if (Array.isArray(v)) out[key] = v.slice(0, 20).map(x => (typeof x === 'string' ? safeText(x, 120) : typeof x === 'number' || typeof x === 'boolean' ? x : null)).filter(x => x !== null);
  }
  return out;
}

function normalizeScoring(s) {
  const out = JSON.parse(JSON.stringify(DEFAULT_SCORING));
  if (!s || typeof s !== 'object') return out;
  if (s.caps && typeof s.caps === 'object') {
    for (const k of Object.keys(out.caps)) if (Number.isFinite(Number(s.caps[k]))) out.caps[k] = Number(s.caps[k]);
  }
  if (s.tier_weights && typeof s.tier_weights === 'object') {
    for (const k of ['1', '2', '3']) if (Number(s.tier_weights[k]) > 0) out.tier_weights[k] = Number(s.tier_weights[k]);
  }
  return out;
}

function normalizeCatalog(raw, source) {
  const c = raw && typeof raw === 'object' ? raw : {};
  const assetTypes = (Array.isArray(c.asset_types) ? c.asset_types : []).map(t => ({
    id: str(t && t.id, 40), label: str(t && t.label, 80), access: safeText(t && t.credential_and_access, 400),
  })).filter(t => t.id && /^[a-z0-9][a-z0-9-]{0,39}$/.test(t.id));
  const typeIds = new Set([...ASSET_TYPES, ...assetTypes.map(t => t.id)]);
  const checks = []; const seen = new Set();
  for (const ch of Array.isArray(c.checks) ? c.checks : []) {
    const n = normalizeCheck(ch, typeIds);
    if (!n || seen.has(n.id)) continue;
    seen.add(n.id); checks.push(n);
  }
  const assets = []; const aseen = new Set();
  for (const a of Array.isArray(c.assets) ? c.assets : []) {
    const n = normalizeAsset(a, typeIds);
    if (!n || aseen.has(n.id)) continue;
    aseen.add(n.id); assets.push(n);
  }
  const exceptions = (Array.isArray(c.exceptions) ? c.exceptions : []).map(e => ({
    id: str(e && e.id, 40), text: safeText(e && e.text, 400), effect: safeText(e && e.effect, 300), checks_touched: strList(e && e.checks_touched, 40, 40),
  })).filter(e => e.id);
  const actions = (Array.isArray(c.active_defense_actions) ? c.active_defense_actions : []).map(a => ({
    id: str(a && a.id, 40), title: safeText(a && a.title, 200),
    applies_to_assets: strList(a && a.applies_to_assets, 60, 80), fixes_checks: strList(a && a.fixes_checks, 30, 40),
    preconditions: strList(a && a.precondition_checks, 20, 400).map(x => redactText(x).text),
    exact_change: strList(a && a.exact_change, 20, 400).map(x => redactText(x).text),
    rollback: strList(a && a.rollback, 20, 400).map(x => redactText(x).text),
    blast_radius: safeText(a && a.blast_radius, 500), risk: str(a && a.risk, 20), downtime: safeText(a && a.restart_or_downtime, 200),
    approval_modes: strList(a && a.approval && a.approval.modes, 5, 40),
    status: str(a && a.status, 40) || 'proposed_not_built',
  })).filter(a => a.id);
  const isV1 = c.schema === CATALOG_SCHEMA;
  return {
    schema: isV1 ? CATALOG_SCHEMA : 'legacy',
    version: str(c.catalog_version || c.version, 40) || 'unversioned',
    generated_at: str(c.generated_at, 40),
    status: safeText(c.status, 200),
    provisional: c.provisional === true || /spec only|draft|provisional/i.test(String(c.status || '')),
    source,
    scoring: normalizeScoring(c.scoring),
    asset_types: assetTypes,
    checks, assets, exceptions, actions,
    deferred: Array.isArray(c.deferred_candidates) ? c.deferred_candidates.length : 0,
  };
}

function loadCatalog({ hostPath = HOST_CATALOG, repoPath = REPO_CATALOG } = {}) {
  for (const [p, label] of [[hostPath, 'host'], [repoPath, 'repo']]) {
    try {
      if (p && fs.existsSync(p)) {
        const text = fs.readFileSync(p, 'utf8');
        const cat = normalizeCatalog(JSON.parse(text), label);
        cat.hash = sha256(text).slice(0, 16);
        return cat;
      }
    } catch (err) {
      if (label === 'host') continue; // a bad host file falls back to the repo copy
      throw err;
    }
  }
  return normalizeCatalog({ checks: [] }, 'empty');
}

/** Public view of the catalog for the API and UI. */
function catalogSummary(cat, { notes = true } = {}) {
  const full = {
    schema: cat.schema, version: cat.version, generated_at: cat.generated_at, status: cat.status, provisional: cat.provisional,
    source: cat.source, hash: cat.hash || null, scoring: cat.scoring, asset_types: cat.asset_types,
    counts: { checks: cat.checks.length, assets: cat.assets.length, exceptions: cat.exceptions.length, actions: cat.actions.length, deferred: cat.deferred,
      critical: cat.checks.filter(c => c.critical).length, runnable: cat.checks.filter(c => c.runner).length },
    checks: cat.checks, exceptions: cat.exceptions, actions: cat.actions,
    notes_visible: true,
  };
  return notes ? full : redactCatalog(full);
}

/**
 * Drop host notes, location and access fields, exception text, Active
 * Defense action details and check how-to text. Used for anyone who is not
 * the owner signed in as admin. Counts, ids, names, weights, scores and
 * mappings stay. Public https URLs stay; host, private URLs and access
 * instructions do not.
 */
function redactCatalog(cat) {
  return {
    ...cat,
    notes_visible: false,
    asset_types: (cat.asset_types || []).map(({ access, credential_and_access, ...t }) => t),
    checks: (cat.checks || []).map(({ notes, reads, criteria, ...c }) => c),
    exceptions: (cat.exceptions || []).map((e) => ({ id: e.id, checks_touched: e.checks_touched })),
    actions: (cat.actions || []).map((a) => ({ id: a.id, status: a.status, risk: a.risk, fixes_checks: a.fixes_checks })),
  };
}

/**
 * A public https (or http) URL on the open internet. Private, loopback,
 * link-local, CGNAT/tailnet (100.64/10) addresses and *.ts.net / *.local
 * hostnames are not public.
 */
function isPublicHttpUrl(v) {
  let u;
  try { u = new URL(String(v || '')); } catch { return false; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
  if (u.username || u.password) return false;
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost')) return false;
  if (host.includes(':') && (host === '::1' || host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd'))) return false;
  if (/(?:^|\.)(ts\.net|local|internal|lan|home|corp)$/i.test(host)) return false;
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 100 && b >= 64 && b <= 127)) return false;
    if (ipv4.slice(1).some((n) => Number(n) > 255)) return false;
  }
  return true;
}

/** RFC1918, loopback, link-local, and CGNAT/tailnet (100.64/10) IPv4. */
const PRIVATE_IPV4_RE = /(?:^|[^0-9])(?:(?:10|127)\.\d{1,3}\.\d{1,3}\.\d{1,3}|169\.254\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}|0\.0\.0\.0)(?:\/\d+)?(?!\d)/;
const ACCESS_TEXT_RE = new RegExp(
  PRIVATE_IPV4_RE.source + '|\\.ts\\.net\\b|\\b(?:ssh|scp|sftp)(?:\\s|$|\\b)|\\bkey auth\\b|PasswordAuthentication',
  'i'
);

function hasAccessText(s) {
  return typeof s === 'string' && ACCESS_TEXT_RE.test(s);
}

function redactAsset(asset) {
  if (!asset) return asset;
  const out = { ...asset, notes_visible: false };
  delete out.description;
  delete out.verification;
  delete out.metadata;
  delete out.host;
  delete out.owner;
  delete out.provider;
  if (out.url && !isPublicHttpUrl(out.url)) delete out.url;
  if (Array.isArray(out.actions)) out.actions = out.actions.map((a) => ({ id: a.id, status: a.status, risk: a.risk, fixes_checks: a.fixes_checks }));
  if (Array.isArray(out.findings)) out.findings = out.findings.map(({ remediation, evidence, ...f }) => (hasAccessText(evidence) ? f : { ...f, evidence }));
  if (Array.isArray(out.checks)) out.checks = out.checks.map(({ criteria, notes, reads, evidence, ...c }) => (hasAccessText(evidence) ? c : { ...c, evidence }));
  return out;
}

function redactHardening(rows) {
  return (rows || []).map(({ change, before, after, rollback, ...r }) => r);
}

function redactAuditDetail(d) {
  if (!d || typeof d !== 'object') return d;
  const out = { ...d };
  delete out.change;
  delete out.before;
  delete out.after;
  delete out.rollback;
  for (const k of Object.keys(out)) {
    if (typeof out[k] === 'string' && hasAccessText(out[k])) delete out[k];
  }
  return out;
}

function redactAuditChange(ch) {
  if (!ch || typeof ch !== 'object') return ch;
  return { command_id: ch.command_id || null, target: ch.target || null };
}

function redactAuditText(row) {
  if (!row || typeof row !== 'object') return row;
  const out = { ...row };
  if (typeof out.reason === 'string' && hasAccessText(out.reason)) delete out.reason;
  if (out.result && typeof out.result === 'object' && hasAccessText(out.result.message)) {
    out.result = { ...out.result, message: undefined };
  }
  return out;
}

function redactAuditEntries(rows) {
  return (rows || []).map((r) => {
    const entry = r.entry ? redactAuditText({ ...r.entry, change: redactAuditChange(r.entry.change), detail: redactAuditDetail(r.entry.detail) }) : r.entry;
    return redactAuditText({ ...r, entry, detail: redactAuditDetail(r.detail) });
  });
}

function redactAuditRecords(records) {
  return (records || []).map((r) => redactAuditText({ ...r, change: redactAuditChange(r.change), detail: redactAuditDetail(r.detail) }));
}

function redactFindings(list) {
  return (list || []).map(({ remediation, evidence, ...f }) => (hasAccessText(evidence) ? f : { ...f, evidence }));
}

function redactRequest(r) {
  if (!r || typeof r !== 'object') return r;
  const out = { ...r };
  if (typeof out.reason === 'string' && hasAccessText(out.reason)) delete out.reason;
  if (typeof out.note === 'string' && hasAccessText(out.note)) delete out.note;
  if (out.detail && typeof out.detail === 'object') out.detail = redactAuditDetail(out.detail);
  return out;
}

// ── Store ──────────────────────────────────────────────────────────────────

const parseJson = (s, d) => { if (!s) return d; try { return JSON.parse(s); } catch { return d; } };

class SecurityStore {
  constructor(db, { catalog, now = () => Date.now(), timeZone = 'America/New_York' } = {}) {
    this.db = db;
    this.now = now;
    this.timeZone = timeZone;
    this.catalog = catalog || loadCatalog();
    this.db.exec(SCHEMA);
    this._migrate();
  }

  _migrate() {
    for (const [table, cols] of Object.entries(ADDED_COLUMNS)) {
      const have = new Set(this.db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name));
      for (const [col, def] of Object.entries(cols)) {
        if (!have.has(col)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
      }
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_sau_event ON security_audit(event)');
  }

  setCatalog(catalog) { this.catalog = catalog; }

  _checkMap() {
    const m = new Map();
    for (const c of this.catalog.checks) m.set(c.id, c);
    return m;
  }

  _typeIds() { return new Set([...ASSET_TYPES, ...(this.catalog.asset_types || []).map(t => t.id)]); }
  _scoring() { return this.catalog.scoring || DEFAULT_SCORING; }

  // ── Audit (append-only, hash-chained) ──

  /**
   * The audit record in the catalog schema. Rows written before the chain
   * existed are mapped from their stored columns, so the mapping is stable.
   */
  _recordFor(row, prevHash) {
    if (row.record) return parseJson(row.record, null);
    const detail = parseJson(row.detail, null);
    const via = row.actor_via;
    const approved = row.event === 'state_approved' || row.event === 'state_revoked';
    return {
      id: row.id,
      ts: isoInZone(row.ts, this.timeZone),
      ts_utc: new Date(row.ts).toISOString(),
      event_type: EVENT_TYPES[row.event] || row.event,
      actor: { kind: VIA_KIND[via] || 'system', name: row.actor, via },
      approval: approved ? { approved_by: row.approver, approved_at: isoInZone(row.ts, this.timeZone), mode: 'per_run', expires_at: null, approval_ref: row.request_id, scope: row.asset_id } : null,
      asset_id: row.asset_id,
      asset_type: null,
      from_state: row.state_before,
      to_state: row.state_after,
      action_id: null,
      preconditions: [],
      change: null,
      result: { status: RESULT_FOR_EVENT[row.event] || 'n/a', message: null },
      request_id: row.request_id,
      requested_by: row.requested_by,
      reason: row.reason,
      detail,
      prev_hash: prevHash,
    };
  }

  _tailHash() {
    const last = this.db.prepare('SELECT * FROM security_audit ORDER BY seq DESC LIMIT 1').get();
    if (!last) return null;
    if (last.hash) return last.hash;
    // Rows from before the chain: hash them in order once.
    let prev = null;
    for (const r of this.db.prepare('SELECT * FROM security_audit ORDER BY seq').iterate()) {
      prev = r.hash || sha256(canonical(this._recordFor(r, prev)));
    }
    return prev;
  }

  _audit(e) {
    const t = this.now();
    const id = ulid(t);
    const via = e.actor_via;
    const approval = e.approval || null;
    const record = {
      id,
      ts: isoInZone(t, this.timeZone),
      ts_utc: new Date(t).toISOString(),
      event_type: EVENT_TYPES[e.event] || e.event,
      actor: { kind: VIA_KIND[via] || 'system', name: e.actor, via, ...(e.session_ref ? { session_ref: e.session_ref } : {}) },
      approval,
      asset_id: e.asset_id || null,
      asset_type: e.asset_type || null,
      from_state: e.state_before || null,
      to_state: e.state_after || null,
      action_id: e.action_id || null,
      preconditions: e.preconditions || [],
      change: e.change || null,
      result: { status: e.result_status || RESULT_FOR_EVENT[e.event] || 'n/a', message: e.message || null },
      request_id: e.request_id || null,
      requested_by: e.requested_by || null,
      reason: e.reason || null,
      detail: e.detail || null,
      prev_hash: this._tailHash(),
    };
    const hash = sha256(canonical(record));
    const row = {
      id, ts: t, event: e.event, asset_id: record.asset_id, request_id: record.request_id, actor: e.actor, actor_via: via,
      requested_by: record.requested_by, approver: e.approver || null, reason: record.reason,
      state_before: record.from_state, state_after: record.to_state, detail: e.detail ? JSON.stringify(e.detail) : null,
      event_type: record.event_type, record: JSON.stringify(record), prev_hash: record.prev_hash, hash,
    };
    this.db.prepare(`INSERT INTO security_audit (id, ts, event, asset_id, request_id, actor, actor_via, requested_by, approver, reason, state_before, state_after, detail, event_type, record, prev_hash, hash)
      VALUES (@id, @ts, @event, @asset_id, @request_id, @actor, @actor_via, @requested_by, @approver, @reason, @state_before, @state_after, @detail, @event_type, @record, @prev_hash, @hash)`).run(row);
    return row;
  }

  /** Rows in order with their catalog-schema record and chain hash. */
  _chain() {
    const out = []; let prev = null;
    for (const r of this.db.prepare('SELECT * FROM security_audit ORDER BY seq').all()) {
      const record = this._recordFor(r, prev);
      const hash = r.hash || sha256(canonical(record));
      out.push({ row: r, record: { ...record, hash }, chained: !!r.hash });
      prev = hash;
    }
    return out;
  }

  /** Recompute the chain. ok is false at the first row whose hash or link does not match. */
  verifyAudit() {
    let prev = null; let n = 0; let legacy = 0;
    for (const r of this.db.prepare('SELECT * FROM security_audit ORDER BY seq').all()) {
      n += 1;
      if (!r.hash) { legacy += 1; prev = sha256(canonical(this._recordFor(r, prev))); continue; }
      const rec = parseJson(r.record, null);
      if (!rec || rec.prev_hash !== prev || sha256(canonical(rec)) !== r.hash) return { ok: false, rows: n, legacy_rows: legacy, broken_at: r.seq, id: r.id };
      prev = r.hash;
    }
    return { ok: true, rows: n, legacy_rows: legacy, head: prev };
  }

  listAudit({ asset = '', limit = 500, since } = {}) {
    const lim = Math.min(Math.max(parseInt(limit, 10) || 500, 1), 10000);
    const sinceMs = since ? toMs(since) : null;
    let ids = null;
    if (asset) {
      const a = this.resolveAsset(asset);
      ids = new Set([String(asset), ...(a ? [a.id, ...parseJson(a.aliases, [])] : [])]);
    }
    return this._chain()
      .filter(x => (!ids || ids.has(x.row.asset_id)) && (!sinceMs || x.row.ts >= sinceMs))
      .reverse().slice(0, lim)
      .map(({ row, record }) => ({ ...row, detail: parseJson(row.detail, null), record: undefined, event_type: record.event_type, hash: record.hash, prev_hash: record.prev_hash, entry: record }));
  }

  /** Export records in the catalog audit schema, oldest first. */
  exportAudit() { return this._chain().map(x => x.record); }

  // ── Assets ──
  getAsset(id) {
    return this.db.prepare('SELECT * FROM security_assets WHERE id = ?').get(String(id)) || null;
  }

  /** Look an asset up by id or by an alias left behind by a merge. */
  resolveAsset(id) {
    const s = String(id || '');
    if (!s) return null;
    return this.getAsset(s)
      || this.db.prepare('SELECT a.* FROM security_assets a, json_each(a.aliases) j WHERE j.value = ? LIMIT 1').get(s)
      || null;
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
    if (!ID_RE.test(id)) throw new SecurityError('id must be 1-80 chars of letters, digits, colon, dot, dash or underscore');
    const existing = this.resolveAsset(id);
    if (existing) id = existing.id;
    if (b.state !== undefined && b.state !== null && b.state !== (existing ? existing.state : 'not_enabled')) {
      throw new SecurityError('state cannot be set here; file a state change request for owner approval', 403);
    }
    const discovery = str(b.discovery_source, 30) || source || 'agent_api';
    if (!DISCOVERY_SOURCES.includes(discovery)) throw new SecurityError('discovery_source must be one of ' + DISCOVERY_SOURCES.join(', '));
    const types = this._typeIds();
    const type = str(b.type, 40) || (existing && existing.type);
    if (!type || !types.has(type)) throw new SecurityError('type must be one of ' + [...types].join(', '));
    const role = str(b.role, 20) || (existing && existing.role) || 'app_host';
    if (!ROLES.includes(role)) throw new SecurityError('role must be one of ' + ROLES.join(', '));
    let parentId = existing ? existing.parent_id : null;
    if (b.parent_id !== undefined) {
      if (b.parent_id) {
        const p = this.resolveAsset(b.parent_id);
        if (!p) throw new SecurityError('parent asset not found: ' + String(b.parent_id).slice(0, 80), 404);
        parentId = p.id;
      } else parentId = null;
    }
    const t = this.now();
    const lastSeen = b.last_seen_at !== undefined ? toMs(b.last_seen_at) : null;
    const tier = b.tier !== undefined ? ([1, 2, 3].includes(Number(b.tier)) ? Number(b.tier) : null) : (existing ? existing.tier : null);
    const row = {
      id,
      name: name || (existing && existing.name),
      type,
      role,
      owner: b.owner !== undefined ? safeText(b.owner, 80) : (existing ? existing.owner : null),
      provider: b.provider !== undefined ? safeText(b.provider, 80) : (existing ? existing.provider : null),
      host: b.host !== undefined ? safeText(b.host, 200) : (existing ? existing.host : null),
      url: b.url !== undefined ? cleanUrl(b.url) : (existing ? existing.url : null),
      parent_id: parentId,
      description: b.description !== undefined ? safeText(b.description, 500) : (existing ? existing.description : null),
      discovery_source: existing ? existing.discovery_source : discovery,
      last_seen_at: lastSeen !== null ? Math.max(lastSeen, (existing && existing.last_seen_at) || 0) : (existing ? existing.last_seen_at : null),
      retired: b.retired !== undefined ? (b.retired ? 1 : 0) : (existing ? existing.retired : 0),
      tier,
      in_scope: b.in_scope !== undefined ? (b.in_scope === false || b.in_scope === 0 ? 0 : 1) : (existing ? existing.in_scope : 1),
      wave: b.wave !== undefined ? (Number.isInteger(Number(b.wave)) ? Number(b.wave) : null) : (existing ? existing.wave : null),
      recorded_by: recordedBy || 'unknown',
    };
    if (!row.name) throw new SecurityError('name is required');
    if (existing) {
      this.db.prepare(`UPDATE security_assets SET name=@name, type=@type, role=@role, owner=@owner, provider=@provider, host=@host, url=@url,
        parent_id=@parent_id, description=@description, last_seen_at=@last_seen_at, retired=@retired, tier=@tier, in_scope=@in_scope, wave=@wave,
        recorded_by=@recorded_by, updated_at=@updated_at WHERE id=@id`)
        .run({ ...row, updated_at: t });
      if (row.retired !== existing.retired) {
        this._audit({ event: row.retired ? 'asset_retired' : 'asset_restored', asset_id: id, asset_type: type, actor: row.recorded_by, actor_via: via, state_before: existing.state, state_after: existing.state, reason: safeText(b.reason, 300) });
      }
    } else {
      this.db.prepare(`INSERT INTO security_assets (id, name, type, role, owner, provider, host, url, parent_id, description, discovery_source, state, last_seen_at, retired, tier, in_scope, wave, recorded_by, created_at, updated_at)
        VALUES (@id, @name, @type, @role, @owner, @provider, @host, @url, @parent_id, @description, @discovery_source, 'not_enabled', @last_seen_at, @retired, @tier, @in_scope, @wave, @recorded_by, @t, @t)`)
        .run({ ...row, t });
      this._audit({ event: 'asset_added', asset_id: id, asset_type: type, actor: row.recorded_by, actor_via: via, state_after: 'not_enabled', detail: { discovery_source: discovery } });
    }
    return this.getAsset(id);
  }

  /** Discovery only bumps last_seen and fills empty fields; it never renames or changes state. */
  discoverAsset(body, { source }) {
    const existing = this.resolveAsset(body.id);
    if (!existing) return { created: true, asset: this.upsertAsset({ ...body, discovery_source: source }, { recordedBy: 'discovery', source, via: 'system' }) };
    const lastSeen = body.last_seen_at ? toMs(body.last_seen_at) : null;
    if (lastSeen && lastSeen > (existing.last_seen_at || 0)) {
      this.db.prepare('UPDATE security_assets SET last_seen_at = ?, updated_at = ? WHERE id = ?').run(lastSeen, this.now(), existing.id);
    }
    return { created: false, asset: this.getAsset(existing.id) };
  }

  /**
   * Bring the catalog's assets into the inventory. Creates missing ones as
   * not_enabled and refreshes catalog fields (name, type, owner, tier, scope,
   * wave, metadata) on existing ones. Never touches state, discovery_source,
   * retired, or anything an approval controls.
   */
  importCatalogAssets({ actor = 'catalog' } = {}) {
    const t = this.now();
    let created = 0; let updated = 0;
    const run = this.db.transaction(() => {
      for (const a of this.catalog.assets || []) {
        const existing = this.resolveAsset(a.id);
        const fields = {
          name: a.name, type: a.type, owner: a.owner, tier: a.tier, in_scope: a.in_scope, wave: a.wave,
          description: a.description, verification: a.verification, metadata: JSON.stringify(a.metadata || {}),
        };
        if (!existing) {
          this.db.prepare(`INSERT INTO security_assets (id, name, type, role, owner, host, url, description, discovery_source, state, retired, tier, in_scope, wave, metadata, verification, catalog_managed, recorded_by, created_at, updated_at)
            VALUES (@id, @name, @type, 'app_host', @owner, @host, @url, @description, 'catalog', 'not_enabled', 0, @tier, @in_scope, @wave, @metadata, @verification, 1, @actor, @t, @t)`)
            .run({ ...fields, id: a.id, host: a.host, url: a.url, actor, t });
          this._audit({ event: 'asset_added', asset_id: a.id, asset_type: a.type, actor, actor_via: 'system', state_after: 'not_enabled', detail: { discovery_source: 'catalog', catalog_version: this.catalog.version } });
          created += 1;
          continue;
        }
        const next = { ...fields, url: a.url || existing.url, host: a.host || existing.host };
        const changed = Object.keys(next).some(k => String(next[k] ?? '') !== String(existing[k] ?? '')) || !existing.catalog_managed;
        if (!changed) continue;
        this.db.prepare(`UPDATE security_assets SET name=@name, type=@type, owner=@owner, tier=@tier, in_scope=@in_scope, wave=@wave, description=@description,
          verification=@verification, metadata=@metadata, url=@url, host=@host, catalog_managed=1, updated_at=@t WHERE id=@id`).run({ ...next, id: existing.id, t });
        updated += 1;
      }
      const last = this.db.prepare("SELECT detail FROM security_audit WHERE event = 'catalog_loaded' ORDER BY seq DESC LIMIT 1").get();
      const lastHash = last ? (parseJson(last.detail, {}) || {}).hash : null;
      if (this.catalog.hash && lastHash !== this.catalog.hash) {
        this._audit({ event: 'catalog_loaded', actor, actor_via: 'system', detail: {
          version: this.catalog.version, hash: this.catalog.hash, source: this.catalog.source,
          checks: this.catalog.checks.length, assets: (this.catalog.assets || []).length, created, updated,
        } });
      }
    });
    run();
    return { created, updated, catalog_assets: (this.catalog.assets || []).length };
  }

  /**
   * Fold one asset into another so the inventory has no duplicates. The
   * target keeps its id and catalog fields; it keeps the oldest non-catalog
   * discovery_source, the latest last seen time and all history, and the source id becomes
   * an alias so discovery and agents that still use it land on the target.
   * Both must be in the same state and the source must have no pending
   * request: a merge never changes state or moves a pending request.
   */
  mergeAsset(fromId, toId, { actor, via = 'agent_key', reason } = {}) {
    const from = this.getAsset(String(fromId || ''));
    const to = this.resolveAsset(toId);
    if (!from) throw new SecurityError('asset to merge not found: ' + String(fromId).slice(0, 80), 404);
    if (!to) throw new SecurityError('target asset not found: ' + String(toId).slice(0, 80), 404);
    if (from.id === to.id) throw new SecurityError('an asset cannot merge into itself', 409);
    if (from.state !== to.state) throw new SecurityError(`states differ (${from.state} and ${to.state}); a merge never changes state`, 409);
    // A pending request on the asset being folded away would have to move; refuse.
    // A pending request on the target stays exactly as it is.
    const pend = this.db.prepare("SELECT id FROM security_state_requests WHERE asset_id = ? AND status = 'pending'").get(from.id);
    if (pend) throw new SecurityError(`a state request is pending on ${from.id} (${pend.id}); merge the other way or wait for the decision`, 409);
    const t = this.now();
    const aliases = [...new Set([...parseJson(to.aliases, []), from.id, ...parseJson(from.aliases, [])])].slice(0, 50);
    // Keep how the asset was first found: the oldest non-catalog source wins.
    const origin = [from, to].filter(a => a.discovery_source !== 'catalog').sort((a, b) => a.created_at - b.created_at)[0];
    const discovery = origin ? origin.discovery_source : 'catalog';
    const run = this.db.transaction(() => {
      this.db.prepare(`UPDATE security_assets SET aliases = ?, discovery_source = ?, last_seen_at = ?, url = COALESCE(url, ?), host = COALESCE(host, ?),
        provider = COALESCE(provider, ?), parent_id = COALESCE(parent_id, ?), role = ?, created_at = MIN(created_at, ?), updated_at = ? WHERE id = ?`)
        .run(JSON.stringify(aliases), discovery, Math.max(from.last_seen_at || 0, to.last_seen_at || 0) || null, from.url, from.host,
          from.provider, from.parent_id === to.id ? null : from.parent_id, from.role, from.created_at, t, to.id);
      for (const tbl of ['security_state_requests', 'security_check_results', 'security_hardening_writes']) {
        this.db.prepare(`UPDATE ${tbl} SET asset_id = ? WHERE asset_id = ?`).run(to.id, from.id);
      }
      this.db.prepare('UPDATE security_assets SET parent_id = ? WHERE parent_id = ?').run(to.id, from.id);
      this.db.prepare('DELETE FROM security_assets WHERE id = ?').run(from.id);
      this._audit({ event: 'asset_merged', asset_id: to.id, asset_type: to.type, actor, actor_via: via, state_before: to.state, state_after: to.state,
        reason: safeText(reason, 300), detail: { merged_from: from.id, discovery_source: discovery } });
    });
    run();
    return this.getAsset(to.id);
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

  requestStateChange(body, { requestedBy, via, sessionRef } = {}) {
    const b = body || {};
    const asset = this.resolveAsset(b.asset_id);
    if (!asset) throw new SecurityError('asset not found', 404);
    if (asset.retired) throw new SecurityError('asset is retired', 409);
    const to = str(b.to_state, 20);
    if (!STATES.includes(to)) throw new SecurityError('to_state must be one of ' + STATES.join(', '));
    if (to === asset.state) throw new SecurityError('asset is already ' + to, 409);
    const reason = safeText(b.reason, 500);
    if (!reason || reason.length < 5) throw new SecurityError('reason is required (at least 5 characters)');
    const pending = this.db.prepare("SELECT id FROM security_state_requests WHERE asset_id = ? AND status = 'pending'").get(asset.id);
    if (pending) throw new SecurityError('a request is already pending for this asset: ' + pending.id, 409);
    if (to === 'active_defense' && asset.state !== 'monitored') {
      throw new SecurityError('Active Defense requires the asset to be Monitored first', 409);
    }
    const row = {
      id: newId('ssr'), asset_id: asset.id, from_state: asset.state, to_state: to, reason,
      requested_by: requestedBy, requested_via: via, requested_at: this.now(),
    };
    this.db.prepare(`INSERT INTO security_state_requests (id, asset_id, from_state, to_state, reason, requested_by, requested_via, requested_at)
      VALUES (@id, @asset_id, @from_state, @to_state, @reason, @requested_by, @requested_via, @requested_at)`).run(row);
    this._audit({ event: 'state_requested', asset_id: asset.id, asset_type: asset.type, request_id: row.id, actor: requestedBy, actor_via: via, session_ref: sessionRef,
      requested_by: requestedBy, reason, state_before: asset.state, state_after: to });
    return this.getRequest(row.id);
  }

  _decide(id, decision, { decidedBy, via, note, sessionRef }) {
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
      const revoke = decision === 'approved' && req.to_state === 'not_enabled';
      this._audit({
        event: decision === 'approved' ? (revoke ? 'state_revoked' : 'state_approved') : 'state_rejected',
        asset_id: asset.id, asset_type: asset.type, request_id: req.id, actor: decidedBy, actor_via: via, session_ref: sessionRef,
        requested_by: req.requested_by, approver: decidedBy, reason: req.reason,
        approval: decision === 'approved'
          ? { approved_by: decidedBy, approved_at: isoInZone(t, this.timeZone), mode: 'per_run', expires_at: null, approval_ref: req.id, scope: asset.id }
          : null,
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

  /** Checks that apply to an asset: by type, then by the applies_when predicate. */
  applicableChecks(asset) {
    const md = parseJson(asset.metadata, {});
    return this.catalog.checks.filter(c => (c.applies_to.includes('all') || c.applies_to.includes(asset.type)) && predicateHolds(c.applies_when, asset, md));
  }

  recordResults(list, { recordedBy, source }) {
    const items = Array.isArray(list) ? list : [list];
    if (!items.length || items.length > 500) throw new SecurityError('send 1-500 results');
    const checks = this._checkMap();
    const exceptions = new Map((this.catalog.exceptions || []).map(e => [e.id, e]));
    const t = this.now();
    const out = [];
    const insert = this.db.prepare(`INSERT INTO security_check_results (id, asset_id, check_id, status, evidence, observed_at, source, recorded_by, created_at, read_source, evidence_hash, critical, exception_id)
      VALUES (@id, @asset_id, @check_id, @status, @evidence, @observed_at, @source, @recorded_by, @created_at, @read_source, @evidence_hash, @critical, @exception_id)`);
    const run = this.db.transaction(() => {
      for (const r of items) {
        // Shape checks first (400), then lookups (404), then state (409).
        if (!r || typeof r !== 'object') throw new SecurityError('each result must be an object');
        const assetRef = str(r.asset_id, 80);
        if (!assetRef) throw new SecurityError('asset_id is required');
        const check = checks.get(String(r.check_id || ''));
        if (!check) throw new SecurityError('unknown check_id: ' + String(r.check_id).slice(0, 60));
        const status = r.status === 'not_applicable' ? 'n_a' : r.status;
        if (!RESULT_STATUSES.includes(status)) throw new SecurityError('status must be one of ' + RESULT_STATUSES.join(', '));
        const collectedRaw = r.collected_at !== undefined ? r.collected_at : r.observed_at;
        const observed = collectedRaw ? toMs(collectedRaw) : t;
        if (observed > t + 5 * 60 * 1000) throw new SecurityError('collected_at is in the future');
        const evidence = safeText(r.evidence_summary !== undefined ? r.evidence_summary : r.evidence, 600);
        if (status === 'fail' && !evidence) throw new SecurityError('a fail result needs evidence (what was observed, with no secrets)');
        if (status === 'excepted' && !str(r.exception_id, 40)) throw new SecurityError('an excepted result needs exception_id');
        const asset = this.resolveAsset(assetRef);
        if (!asset) throw new SecurityError('asset not found: ' + assetRef, 404);
        if (!check.applies_to.includes('all') && !check.applies_to.includes(asset.type)) throw new SecurityError(`check ${check.id} does not apply to asset type ${asset.type}`);
        if (!ENABLED_STATES.includes(asset.state)) throw new SecurityError(`asset ${asset.id} is not enabled for security; results are only accepted for monitored or active_defense assets`, 409);
        let exceptionId = null;
        if (status === 'excepted') {
          exceptionId = str(r.exception_id, 40);
          if (!exceptionId) throw new SecurityError('an excepted result needs exception_id');
          if (exceptions.size) {
            const ex = exceptions.get(exceptionId);
            if (!ex) throw new SecurityError('unknown exception_id: ' + exceptionId);
            if (ex.checks_touched.length && !ex.checks_touched.includes(check.id)) throw new SecurityError(`exception ${exceptionId} does not cover ${check.id}`);
          }
        }
        const hashIn = str(r.evidence_hash, 128);
        const row = {
          id: newId('scr'), asset_id: asset.id, check_id: check.id, status, evidence, observed_at: observed, source, recorded_by: recordedBy, created_at: t,
          read_source: str(r.read_source, 40) || source,
          evidence_hash: hashIn && /^[A-Za-z0-9:_-]+$/.test(hashIn) ? hashIn : sha256(`${check.id}|${evidence || ''}`).slice(0, 16),
          critical: r.critical === true && (check.critical || check.critical_when) ? 1 : 0,
          exception_id: exceptionId,
        };
        insert.run(row);
        out.push(row);
      }
    });
    run();
    return out;
  }

  /** The latest two results per check for an asset (the second confirms a fail). */
  _recentResults(assetId) {
    const rows = this.db.prepare(`SELECT * FROM (
        SELECT r.*, ROW_NUMBER() OVER (PARTITION BY check_id ORDER BY observed_at DESC, created_at DESC) AS rn
        FROM security_check_results r WHERE asset_id = ?) WHERE rn <= 2`).all(assetId);
    const m = new Map();
    for (const r of rows) { const e = m.get(r.check_id) || []; e[r.rn - 1] = r; m.set(r.check_id, e); }
    return m;
  }

  // ── Hardening writes (gated record type; no write actions ship yet) ──
  recordHardeningWrite(body, { agent }) {
    const b = body || {};
    const asset = this.resolveAsset(b.asset_id);
    if (!asset) throw new SecurityError('asset not found', 404);
    if (asset.state !== 'active_defense') throw new SecurityError('Active Defense is not approved for this asset; hardening writes are blocked', 403);
    const actionId = str(b.action_id, 40);
    if (actionId && (this.catalog.actions || []).length && !this.catalog.actions.some(a => a.id === actionId)) throw new SecurityError('unknown action_id: ' + actionId);
    const row = {
      id: newId('shw'), asset_id: asset.id, action_id: actionId,
      change: safeText(b.change, 500), agent,
      before: safeText(b.before, 2000), after: safeText(b.after, 2000), rollback: safeText(b.rollback, 2000),
      created_at: this.now(),
    };
    for (const k of ['change', 'before', 'after', 'rollback']) if (!row[k]) throw new SecurityError(k + ' is required');
    this.db.prepare(`INSERT INTO security_hardening_writes (id, asset_id, action_id, change, agent, before, after, rollback, created_at)
      VALUES (@id, @asset_id, @action_id, @change, @agent, @before, @after, @rollback, @created_at)`).run(row);
    this._audit({ event: 'hardening_write', asset_id: asset.id, asset_type: asset.type, actor: agent, actor_via: 'agent_key', action_id: actionId,
      state_before: asset.state, state_after: asset.state,
      change: { command_id: row.id, target: asset.id, before: row.before, after: row.after, rollback_ref: row.id },
      detail: { hardening_id: row.id, change: row.change } });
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
   * null score. Enabled assets score only from fresh results; with none the
   * score stays null ("awaiting checks"), never a guess.
   * With { detail: true } the per-check rows (and their SOC 2 and NIST
   * mapping) are included.
   */
  assetMetrics(asset, { detail = false } = {}) {
    const applicable = this.applicableChecks(asset);
    const enabled = ENABLED_STATES.includes(asset.state);
    const base = {
      id: asset.id, name: asset.name, type: asset.type, role: asset.role, owner: asset.owner, provider: asset.provider,
      host: asset.host, url: asset.url, parent_id: asset.parent_id, discovery_source: asset.discovery_source,
      state: asset.state, state_changed_at: asset.state_changed_at, last_seen_at: asset.last_seen_at,
      tier: asset.tier, in_scope: asset.in_scope !== 0, wave: asset.wave, aliases: parseJson(asset.aliases, []),
      catalog_managed: !!asset.catalog_managed, retired: !!asset.retired,
      applicable_checks: applicable.length,
    };
    if (detail) {
      base.description = asset.description; base.verification = asset.verification; base.metadata = parseJson(asset.metadata, {});
      base.actions = (this.catalog.actions || []).filter(a => a.applies_to_assets.includes(asset.id) || base.aliases.some(x => a.applies_to_assets.includes(x)));
    }
    const recent = enabled ? this._recentResults(asset.id) : new Map();
    const s = scoreAsset({ checks: applicable, recent, now: this.now(), scoring: this._scoring(), enabled });
    const out = { ...base, enabled, ...s.summary, findings: s.findings.map(f => ({ ...f, asset_id: asset.id, asset_name: asset.name, tier: asset.tier })) };
    if (detail) out.checks = s.rows;
    return out;
  }

  portfolio({ detail = false } = {}) {
    const assets = this.listAssets().map(a => this.assetMetrics(a, { detail }));
    const sc = this._scoring();
    const tw = (tier) => sc.tier_weights[String(tier)] || sc.default_tier_weight;
    let num = 0; let den = 0; let capped = null;
    const byState = { not_enabled: 0, monitored: 0, active_defense: 0 };
    const byType = {}; const byTier = {}; const byWave = {};
    let inScope = 0; let inScopeEnabled = 0; let wIn = 0; let wEnabled = 0;
    let applicableOnEnabled = 0; let freshOnEnabled = 0;
    for (const a of assets) {
      byState[a.state] = (byState[a.state] || 0) + 1;
      const bt = byType[a.type] || (byType[a.type] = { total: 0, enabled: 0 });
      bt.total += 1; if (a.enabled) bt.enabled += 1;
      const tk = a.tier ? String(a.tier) : 'none';
      const bti = byTier[tk] || (byTier[tk] = { total: 0, enabled: 0, in_scope: 0 });
      bti.total += 1; if (a.enabled) bti.enabled += 1; if (a.in_scope) bti.in_scope += 1;
      const wk = a.wave === null || a.wave === undefined ? 'none' : String(a.wave);
      const bw = byWave[wk] || (byWave[wk] = { total: 0, enabled: 0 });
      bw.total += 1; if (a.enabled) bw.enabled += 1;
      if (!a.in_scope) continue;
      inScope += 1; wIn += tw(a.tier);
      if (!a.enabled) continue;
      inScopeEnabled += 1; wEnabled += tw(a.tier);
      applicableOnEnabled += a.coverage.applicable; freshOnEnabled += a.coverage.fresh;
      if (a.score === null) continue;
      num += tw(a.tier) * a.score; den += tw(a.tier);
      if (a.tier === 1 && a.score <= sc.portfolio_cap_trigger) capped = capped || { cap: sc.portfolio_cap, reason: `tier 1 asset ${a.name} is at ${a.score}` };
    }
    const raw = den > 0 ? round1(num / den) : null;
    if (capped) capped.applied = raw !== null && raw > capped.cap;
    const score = capped && capped.applied ? capped.cap : raw;
    const findings = assets.flatMap(a => a.findings).sort((x, y) => (y.alertable - x.alertable) || ((y.status === 'fail') - (x.status === 'fail')) || (x.tier || 9) - (y.tier || 9) || y.weight - x.weight);
    const enabled = byState.monitored + byState.active_defense;
    const sorted = assets.slice().sort((a, b) => (a.tier || 9) - (b.tier || 9) || ((a.score === null) - (b.score === null)) || ((a.score ?? 0) - (b.score ?? 0)) || String(a.name).localeCompare(String(b.name)));
    return {
      score,
      band: bandFor(score, sc.bands),
      cap: capped,
      score_basis: den > 0 ? 'tier-weighted effective scores of in-scope enabled assets with fresh results' : 'no fresh check results on in-scope enabled assets yet',
      coverage: inScope ? round1((100 * inScopeEnabled) / inScope) : 0,
      coverage_detail: {
        assets_in_scope: inScope, assets_enabled: inScopeEnabled,
        asset_pct: inScope ? round1((100 * inScopeEnabled) / inScope) : 0,
        asset_pct_tier_weighted: wIn ? round1((100 * wEnabled) / wIn) : 0,
        checks_applicable: applicableOnEnabled, checks_fresh: freshOnEnabled,
        check_pct: applicableOnEnabled ? round1((100 * freshOnEnabled) / applicableOnEnabled) : null,
        implementation: { checks: this.catalog.checks.length, runnable_by_overclaw: this.catalog.checks.filter(c => c.runner).length },
      },
      totals: { assets: assets.length, in_scope: inScope, enabled, not_enabled: byState.not_enabled, monitored: byState.monitored, active_defense: byState.active_defense, scored: assets.filter(a => a.score !== null).length },
      byType, byTier, byWave,
      catalog: { schema: this.catalog.schema, version: this.catalog.version, provisional: this.catalog.provisional, source: this.catalog.source, status: this.catalog.status,
        checks: this.catalog.checks.length, assets: (this.catalog.assets || []).length, actions: (this.catalog.actions || []).length },
      pending_requests: this.db.prepare("SELECT COUNT(*) AS n FROM security_state_requests WHERE status = 'pending'").get().n,
      findings,
      alertable: findings.filter(f => f.alertable).length,
      assets: sorted,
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
      asset_coverage_weighted: p.coverage_detail.asset_pct_tier_weighted,
      check_coverage: p.coverage_detail.check_pct,
      capped: p.cap && p.cap.applied ? p.cap.reason : null,
      detail: JSON.stringify({ assets: p.assets.filter(a => a.enabled).map(a => ({ id: a.id, score: a.score, known: a.known, floor: a.floor, confidence: a.confidence, cap: a.cap })) }),
      taken_at: t,
    };
    this.db.prepare(`INSERT INTO security_snapshots (day, score, coverage, total, enabled, monitored, active_defense, scored_assets, failing, asset_coverage_weighted, check_coverage, capped, detail, taken_at)
      VALUES (@day, @score, @coverage, @total, @enabled, @monitored, @active_defense, @scored_assets, @failing, @asset_coverage_weighted, @check_coverage, @capped, @detail, @taken_at)
      ON CONFLICT(day) DO UPDATE SET score=excluded.score, coverage=excluded.coverage, total=excluded.total, enabled=excluded.enabled,
        monitored=excluded.monitored, active_defense=excluded.active_defense, scored_assets=excluded.scored_assets, failing=excluded.failing,
        asset_coverage_weighted=excluded.asset_coverage_weighted, check_coverage=excluded.check_coverage, capped=excluded.capped,
        detail=excluded.detail, taken_at=excluded.taken_at`).run(row);
    return row;
  }

  trend({ days = 90 } = {}) {
    const n = Math.min(Math.max(parseInt(days, 10) || 90, 1), 730);
    return this.db.prepare(`SELECT day, score, coverage, asset_coverage_weighted, check_coverage, capped, total, enabled, monitored, active_defense, scored_assets, failing, taken_at
      FROM security_snapshots ORDER BY day DESC LIMIT ${n}`).all().reverse();
  }
}

// ── Scoring (pure) ─────────────────────────────────────────────────────────

/**
 * Score one asset from its applicable checks and its latest two results per
 * check. Pure, for tests.
 *   recent: Map(check_id -> [latest, previous])
 * Returns { summary, rows, findings }.
 */
function scoreAsset({ checks, recent, now, scoring = DEFAULT_SCORING, enabled = true }) {
  const sc = scoring;
  const credit = sc.credit;
  const rows = []; const findings = [];
  let wApplicable = 0; let wEvaluated = 0; let earned = 0;
  let criticalFail = false; let heavyFails = 0; let freshCount = 0;
  const counts = { pass: 0, warn: 0, fail: 0, excepted: 0, unknown: 0, n_a: 0, stale: 0, missing: 0 };
  for (const c of checks) {
    const pair = (recent && recent.get(c.id)) || [];
    const r = pair[0]; const prev = pair[1];
    const maxAge = sc.stale_factor * c.frequency_seconds * 1000;
    const base = {
      check_id: c.id, name: c.name, category: c.category, weight: c.weight, critical: c.critical, frequency: c.frequency, frequency_seconds: c.frequency_seconds,
      source: c.source, runner: c.runner, soc2: c.soc2, nist_csf: c.nist_csf, nist_ai_rmf: c.nist_ai_rmf,
      applies_when: c.applies_when ? c.applies_when.text : null, criteria: c.criteria,
    };
    if (!enabled) { rows.push({ ...base, status: 'not_enabled', fresh: false }); continue; }
    if (r && r.status === 'n_a') { counts.n_a += 1; rows.push({ ...base, status: 'n_a', raw_status: 'n_a', fresh: true, collected_at: r.observed_at }); continue; }
    wApplicable += c.weight;
    if (!r) { counts.missing += 1; rows.push({ ...base, status: 'unknown', raw_status: null, fresh: false, why: 'no result yet' }); continue; }
    const fresh = now - r.observed_at <= maxAge;
    const row = { ...base, raw_status: r.status, fresh, collected_at: r.observed_at, evidence: r.evidence, read_source: r.read_source || r.source,
      recorded_by: r.recorded_by, exception_id: r.exception_id || null, critical_flag: !!r.critical };
    if (!fresh) { counts.stale += 1; rows.push({ ...row, status: 'unknown', why: 'stale: older than 2x the check frequency' }); continue; }
    if (r.status === 'unknown' || !(r.status in credit)) { counts.unknown += 1; rows.push({ ...row, status: 'unknown', why: 'reader could not evaluate' }); continue; }
    freshCount += 1;
    counts[r.status] += 1;
    wEvaluated += c.weight; earned += c.weight * credit[r.status];
    const isCritical = c.critical || !!r.critical;
    if (r.status === 'fail') {
      if (isCritical) criticalFail = true;
      if (c.weight >= sc.heavy_weight) heavyFails += 1;
    }
    let confirmed = false; let independent = false;
    if (r.status === 'fail' && prev && prev.status === 'fail' && now - prev.observed_at <= maxAge && r.observed_at - prev.observed_at >= sc.confirm_gap_ms) {
      confirmed = true;
      independent = (prev.read_source || prev.source) !== (r.read_source || r.source);
    }
    row.status = r.status; row.confirmed = confirmed; row.independent_confirm = independent;
    rows.push(row);
    if (r.status === 'fail' || r.status === 'warn') {
      const alertable = r.status === 'fail' && confirmed && (isCritical || c.weight >= sc.alert_min_weight);
      findings.push({
        check_id: c.id, title: c.name, status: r.status, weight: c.weight, critical: isCritical, evidence: r.evidence, observed_at: r.observed_at,
        source: r.read_source || r.source, confirmed, alertable,
        alert_key: alertable ? `${r.asset_id}|${c.id}|${r.evidence_hash || ''}` : null,
        awaiting_confirmation: r.status === 'fail' && !confirmed,
        soc2: c.soc2, nist_csf: c.nist_csf, remediation: c.notes,
      });
    }
  }
  if (!enabled) {
    return { summary: { status: 'unmonitored', score: null, known: null, floor: null, confidence: null, cap: null, provisional: false, band: null, counts: null, coverage: { applicable: 0, fresh: 0 } }, rows, findings };
  }
  const known = wEvaluated > 0 ? (100 * earned) / wEvaluated : null;
  const floor = wApplicable > 0 ? (100 * earned) / wApplicable : null;
  const confidence = wApplicable > 0 ? wEvaluated / wApplicable : 0;
  let cap = null;
  const caps = [];
  if (criticalFail) caps.push({ cap: sc.caps.critical_fail, reason: 'critical check failing' });
  if (heavyFails >= 2) caps.push({ cap: sc.caps.two_or_more_weight_ge_8_fail, reason: `${heavyFails} failing checks of weight ${sc.heavy_weight} or more` });
  else if (heavyFails === 1) caps.push({ cap: sc.caps.one_weight_ge_8_fail, reason: `a failing check of weight ${sc.heavy_weight} or more` });
  if (caps.length) cap = caps.reduce((a, b) => (b.cap < a.cap ? b : a));
  let score = null; let provisional = false;
  if (wEvaluated > 0) {
    provisional = confidence < sc.confidence_min;
    const b = provisional ? floor : known;
    score = round1(cap ? Math.min(cap.cap, b) : b);
  }
  return {
    summary: {
      status: score === null ? (checks.length ? 'awaiting_checks' : 'no_checks') : 'scored',
      score, band: bandFor(score, sc.bands),
      known: known === null ? null : round1(known), floor: floor === null ? null : round1(floor),
      confidence: round1(confidence * 100) / 100, provisional, cap,
      counts, coverage: { applicable: checks.length - counts.n_a, fresh: freshCount },
    },
    rows, findings,
  };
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
    // A node that stands for a managed platform (its platform asset is already
    // discovered from the registry) opts out with securityAsset: false.
    if (n.securityAsset === false) continue;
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
  SecurityStore, SecurityError, loadCatalog, normalizeCatalog, catalogSummary, redactCatalog, redactAsset, redactHardening, redactAuditEntries, redactAuditRecords, redactFindings, redactRequest, isPublicHttpUrl, hasAccessText, discoverAssets, scoreAsset, parsePredicate, predicateHolds,
  dayKey, isoInZone, canonical, slug, ulid,
  STATES, ENABLED_STATES, ASSET_TYPES, ROLES, DISCOVERY_SOURCES, AGENT_DISCOVERY_SOURCES, RESULT_STATUSES, REQUEST_STATUSES, OWNER_CHANNEL,
  CATALOG_SCHEMA, DEFAULT_SCORING, DEFAULT_RUNNERS, EVENT_TYPES, HOST_CATALOG,
};
