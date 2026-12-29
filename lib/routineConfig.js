'use strict';

/**
 * Explicit Brain declarations for routine-health trust.
 *
 * Aliases, quiet-stop silence bounds, and flag-ledger classifications are
 * read from markdown tables under 03 - Agents/Coordination/. Nothing is
 * inferred from similar names. A missing file means "no declarations".
 * A malformed row is ignored, which fails toward flagging (aliases are not
 * merged, quiet-stop bounds are not extended, ledger rows stay unclassified).
 */

const ALIASES_PATH = '03 - Agents/Coordination/Routine Aliases.md';
const QUIET_STOPS_PATH = '03 - Agents/Coordination/Routine Quiet Stops.md';
const FLAG_LEDGER_PATH = '03 - Agents/Coordination/Flag Ledger.md';
const PAUSES_PATH = '03 - Agents/Coordination/Routine Pauses.md';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MAX_QUIET_MS = 14 * DAY_MS;
const MIN_QUIET_MS = 1 * HOUR_MS;

function normName(s) {
  return String(s == null ? '' : s).toLowerCase().replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/** Linear scan: markdown links become their label. No backtracking regex. */
function stripMarkdownLinks(s) {
  const text = String(s || '');
  let out = '';
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '[') {
      const close = text.indexOf(']', i + 1);
      if (close !== -1 && text[close + 1] === '(') {
        const end = text.indexOf(')', close + 2);
        if (end !== -1) {
          out += text.slice(i + 1, close);
          i = end;
          continue;
        }
      }
    }
    out += text[i];
  }
  return out;
}

function cleanCell(s) {
  return stripMarkdownLinks(String(s || '').replace(/\*\*/g, '')).trim();
}

function looksLikeJob(name) {
  const s = cleanCell(name);
  if (!s || s.length > 80) return false;
  if (/^[\s\-–—|]+$/.test(s)) return false;
  if (s.split(/\s+/).length > 6) return false;
  if (/[.!?]$/.test(s)) return false;
  return true;
}

function headerMap(cells, spec) {
  const norm = cells.map(c => cleanCell(c).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim());
  const map = {};
  for (const [key, words] of Object.entries(spec)) {
    map[key] = norm.findIndex(c => words.some(w => c === w || c.startsWith(w + ' ')));
  }
  return map;
}

function parseTable(text, spec, required) {
  const rows = [];
  let header = null;
  for (const line of String(text || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('|')) { header = null; continue; }
    if (/^\|[\s\-:|]+\|$/.test(trimmed)) continue;
    const cells = trimmed.replace(/^\|/, '').replace(/\|$/, '').split('|').map(cleanCell);
    if (!header) {
      header = headerMap(cells, spec);
      if (required.some(k => header[k] < 0)) header = null;
      continue;
    }
    const rec = {};
    for (const k of Object.keys(spec)) rec[k] = header[k] >= 0 ? (cells[header[k]] || '') : '';
    rows.push(rec);
  }
  return rows;
}

/**
 * Parse a finite silence bound. Accepts "36h", "36 hours", "3d", "3 days".
 * Rejects empty, zero, unbounded words, and anything over 14 days.
 * @returns {number|null} milliseconds, or null when malformed
 */
function parseSilenceBound(text) {
  const s = String(text || '').trim().toLowerCase();
  if (!s) return null;
  if (/\b(forever|infinite|unlimited|never|none|unbounded)\b/.test(s)) return null;
  const m = s.match(/^(\d+(?:\.\d+)?)\s*(h|hr|hrs|hour|hours|d|day|days)$/);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return null;
  const ms = /d/.test(m[2]) ? n * DAY_MS : n * HOUR_MS;
  if (ms < MIN_QUIET_MS || ms > MAX_QUIET_MS) return null;
  return Math.round(ms);
}

function splitAliases(cell) {
  return String(cell || '').split(/[,;/]| and /i).map(s => cleanCell(s)).filter(Boolean);
}

/**
 * @returns {{ agent: string, canonical: string, aliases: string[] }[]}
 */
function parseRoutineAliases(text) {
  const raw = parseTable(text, {
    agent: ['agent', 'owner', 'who'],
    canonical: ['canonical', 'routine', 'job', 'name'],
    aliases: ['aliases', 'alias', 'also', 'slugs'],
  }, ['agent', 'canonical', 'aliases']);
  const claimed = new Map();
  const rows = [];
  for (const rec of raw) {
    const agent = cleanCell(rec.agent);
    const canonical = cleanCell(rec.canonical);
    const aliases = splitAliases(rec.aliases).filter(looksLikeJob);
    if (!agent || !looksLikeJob(canonical) || !aliases.length) continue;
    const names = [canonical, ...aliases].map(normName);
    if (new Set(names).size !== names.length) continue;
    rows.push({ agent, canonical, aliases });
  }
  // A slug claimed by two rows is ambiguous: drop every row that touches it.
  for (const row of rows) {
    const agent = row.agent.toLowerCase();
    for (const name of [row.canonical, ...row.aliases]) {
      const key = agent + '::' + normName(name);
      if (!claimed.has(key)) claimed.set(key, []);
      claimed.get(key).push(row);
    }
  }
  const dropped = new Set();
  for (const list of claimed.values()) {
    if (list.length > 1) for (const row of list) dropped.add(row);
  }
  return rows.filter(r => !dropped.has(r));
}

function aliasIndex(rows) {
  const map = new Map();
  for (const row of rows || []) {
    const agent = String(row.agent || '').trim().toLowerCase();
    const canonical = normName(row.canonical);
    if (!agent || !canonical) continue;
    const group = { agent, canonical, names: [canonical, ...(row.aliases || []).map(normName)].filter(Boolean) };
    for (const name of group.names) map.set(agent + '::' + name, group);
  }
  return map;
}

function canonicalJob(agent, job, index) {
  const key = String(agent || '').trim().toLowerCase() + '::' + normName(job);
  const hit = index && index.get(key);
  return hit ? hit.canonical : normName(job);
}

function aliasGroup(agent, job, index) {
  const key = String(agent || '').trim().toLowerCase() + '::' + normName(job);
  return (index && index.get(key)) || null;
}

function jobOrAliasMatch(agent, declaredJob, job, index) {
  const a = normName(declaredJob);
  const b = normName(job);
  if (!a || !b) return false;
  if (a === b) return true;
  const ga = aliasGroup(agent, declaredJob, index);
  const gb = aliasGroup(agent, job, index);
  return !!(ga && gb && ga.canonical === gb.canonical);
}

/**
 * @returns {{ agent: string, job: string, boundMs: number, reason: string }[]}
 */
function parseQuietStops(text) {
  const raw = parseTable(text, {
    agent: ['agent', 'owner', 'who'],
    job: ['job', 'routine', 'heartbeat', 'name', 'canonical'],
    bound: ['silence bound', 'bound', 'silence', 'quiet'],
    reason: ['reason', 'why', 'note'],
  }, ['agent', 'job', 'bound']);
  const out = [];
  for (const rec of raw) {
    const agent = cleanCell(rec.agent);
    const job = cleanCell(rec.job);
    const boundMs = parseSilenceBound(rec.bound);
    if (!agent || !looksLikeJob(job) || boundMs == null) continue;
    out.push({ agent, job, boundMs, reason: cleanCell(rec.reason) });
  }
  return out;
}

function quietStopFor(agent, job, stops, index) {
  let hit = null;
  for (const row of stops || []) {
    if (row.agent && String(row.agent).toLowerCase() !== String(agent || '').toLowerCase()) continue;
    if (!jobOrAliasMatch(agent, row.job, job, index) && normName(row.job) !== normName(job)) continue;
    hit = row;
  }
  return hit;
}

/**
 * @returns {{ id: number, outcome: 'real'|'false', reason: string, by: string }[]}
 */
function parseFlagClassifications(text) {
  const raw = parseTable(text, {
    id: ['id', 'ledger', 'flag'],
    outcome: ['outcome', 'class', 'classification'],
    reason: ['reason', 'why', 'note'],
    by: ['by', 'agent', 'who', 'owner'],
  }, ['id', 'outcome', 'reason']);
  const out = [];
  for (const rec of raw) {
    const idText = String(rec.id || '').trim();
    if (!/^\d+$/.test(idText)) continue;
    const id = Number(idText);
    const outcome = String(rec.outcome || '').trim().toLowerCase();
    const reason = cleanCell(rec.reason);
    if (!Number.isInteger(id) || id <= 0) continue;
    if (outcome !== 'real' && outcome !== 'false') continue;
    if (!reason) continue;
    out.push({ id, outcome, reason, by: cleanCell(rec.by) || 'brain' });
  }
  return out;
}

const MONITOR_PATHS = [PAUSES_PATH, ALIASES_PATH, QUIET_STOPS_PATH, FLAG_LEDGER_PATH];

module.exports = {
  ALIASES_PATH, QUIET_STOPS_PATH, FLAG_LEDGER_PATH, PAUSES_PATH, MONITOR_PATHS,
  MAX_QUIET_MS, MIN_QUIET_MS,
  normName, parseSilenceBound, parseRoutineAliases, parseQuietStops, parseFlagClassifications,
  aliasIndex, canonicalJob, aliasGroup, jobOrAliasMatch, quietStopFor,
};
