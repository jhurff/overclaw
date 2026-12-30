'use strict';
/**
 * False-alarm ledger by monitor (TASK-20261226-009, OverClaw Day 18).
 *
 * Records every flag raised by three monitors, going forward only:
 *   - heartbeat_alerts:   open heartbeat alerts (NEEDS-ATTENTION / heartbeat errors)
 *   - routine_health:     routines flagged by /api/swarm/routine-health
 *   - task_board_stuck:   Task Board rows counted as stuck
 *
 * Each ledger row: source, item, first seen, cleared at, outcome.
 * Outcomes: open (still raised), real (the owner had to act), false (cleared with
 * no action, or superseded), unclassified (cannot be determined; never guessed).
 *
 * No invented backfill: the ledger starts the first time it observes the live
 * monitors (at deploy). Flags already raised then are recorded with first seen =
 * that first observation, never an earlier date taken from the flag itself.
 *
 * Storage: tables in brain.db (the same SQLite file the Brain uses), so the
 * ledger survives restarts and redeploys on a persistent host.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const SOURCES = ['heartbeat_alerts', 'routine_health', 'task_board_stuck'];
const SOURCE_LABELS = {
  heartbeat_alerts: 'Heartbeat alerts',
  routine_health: 'Routine health',
  task_board_stuck: 'Task Board stuck',
};
const OUTCOMES = ['open', 'real', 'false', 'unclassified'];
const WINDOWS = [7, 30];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS flag_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  item_key TEXT NOT NULL,
  item TEXT NOT NULL,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  cleared_at INTEGER,
  outcome TEXT NOT NULL DEFAULT 'open',
  outcome_reason TEXT,
  outcome_by TEXT,
  outcome_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_flag_ledger_src_first ON flag_ledger(source, first_seen_at);
CREATE INDEX IF NOT EXISTS idx_flag_ledger_open ON flag_ledger(source, item_key, cleared_at);
CREATE TABLE IF NOT EXISTS flag_ledger_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

let redactText = (s) => s;
try { ({ redactText } = require('./redact')); } catch {}

function safeLabel(s, max = 160) {
  let t = String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  try { const red = redactText(t); t = String(red && typeof red === 'object' ? red.text : red); } catch {}
  return t.length > max ? t.slice(0, max - 1) + '\u2026' : t;
}

function ensureSchema(db) {
  db.exec(SCHEMA);
}

function getMeta(db, key) {
  const r = db.prepare('SELECT value FROM flag_ledger_meta WHERE key = ?').get(key);
  return r ? r.value : null;
}
function setMeta(db, key, value) {
  db.prepare('INSERT INTO flag_ledger_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
}

// ---------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------

/** Stable heartbeat key: directory + file name without NEEDS-ATTENTION / HANDLED prefix. */
function heartbeatKey(relPath) {
  const p = String(relPath || '').split('\\').join('/');
  const i = p.lastIndexOf('/');
  const dir = i === -1 ? '' : p.slice(0, i + 1);
  const file = (i === -1 ? p : p.slice(i + 1)).replace(/^(?:HANDLED[-_]|NEEDS-ATTENTION[-_])/i, '');
  return dir + file;
}

function routineKey(agent, job) {
  return String(agent || '').trim().toLowerCase() + '::' + String(job || '').trim().toLowerCase();
}

// ---------------------------------------------------------------------------
// Outcome rules. Only evidence decides; anything else is unclassified.
// ---------------------------------------------------------------------------

/**
 * Heartbeat alert outcome once it is no longer an open alert.
 * @param {object} ev
 * @param {object|null} ev.listed  the alert row if getAlerts still lists it
 * @param {boolean} ev.handledFile a HANDLED- file exists for the same heartbeat
 * @param {object|null} ev.fm      frontmatter of the file (original or HANDLED)
 * @param {boolean} ev.fileExists  the original or HANDLED file exists
 */
function partialStatus(fm, content) {
  return require('./partialRun').statusOf(fm || {}, content || '');
}

function heartbeatClearOutcome(ev) {
  const listed = ev.listed || null;
  const fm = ev.fm || {};
  const status = String(fm.resolution_status || (listed && listed.resolutionStatus) || '').trim().toLowerCase();
  const by = String(fm.resolved_by || fm.resolution_closed_by || (listed && listed.resolvedBy) || '').trim().toLowerCase();
  if ((listed && listed.resolutionStatus === 'superseded') || status === 'superseded' || by === 'newer-ok-heartbeat') {
    const waiting = ev.content || fm ? require('./routineHealth').waitingReason(partialStatus(fm, ev.content), ev.content || '', fm) : '';
    if (waiting) {
      return {
        cleared: true,
        outcome: 'unclassified',
        reason: safeLabel('Superseded by a newer OK heartbeat, but this run was ' + safeLabel(waiting, 140)
          + '; whether the owner had to act is not recorded.', 240),
      };
    }
    return { cleared: true, outcome: 'false', reason: 'Superseded by a newer OK heartbeat for the same job.' };
  }
  if (listed && listed.isResolved && /retired|superseded/i.test(String(listed.resolutionNote || '') + ' ' + by)) {
    return { cleared: true, outcome: 'false', reason: 'Retired or superseded job (alert policy).' };
  }
  if (ev.handledFile || status === 'closed' || status === 'dispatched' || String(fm.resolved || '').toLowerCase() === 'true'
      || (listed && listed.isResolved)) {
    return { cleared: true, outcome: 'unclassified', reason: 'Marked handled or resolved; whether the owner had to act is not recorded.' };
  }
  if (listed && !listed.isResolved) {
    // Still listed as an open alert (for example beyond a list cap): keep open.
    return { cleared: false };
  }
  if (!ev.fileExists) {
    return { cleared: true, outcome: 'unclassified', reason: 'The alert is no longer listed and its heartbeat file was not found.' };
  }
  // File still there, no resolution recorded, not listed: it may have aged out of
  // the alert window or been suppressed. Not evidence that the flag cleared.
  return { cleared: false };
}

/** Routine health outcome once the routine is no longer flagged. */
function routineClearOutcome(row) {
  if (!row) return { cleared: true, outcome: 'unclassified', reason: 'The routine is no longer listed by routine health.' };
  if (row.flagged) return { cleared: false };
  if (row.continuedAs) return { cleared: true, outcome: 'false', reason: 'Superseded: the routine ran later under "' + safeLabel(row.continuedAs, 80) + '".' };
  if (row.aliasMerged) return { cleared: true, outcome: 'false', reason: 'Alias of "' + safeLabel(row.job || row.canonicalJob || '', 80) + '"; the routine is tracked under that name.' };
  if (row.outcome === 'paused' || row.outcome === 'ended') {
    return { cleared: true, outcome: 'unclassified', reason: 'The routine is ' + row.outcome + '; whether an earlier failed or blocked run needed action is not recorded.' };
  }
  if (row.cleared) return { cleared: true, outcome: 'unclassified', reason: 'The run is marked handled or resolved; whether the owner had to act is not recorded.' };
  if (row.outcome === 'ok' && row.recoveredWaiting && row.recoveredWaiting.reason) {
    const w = row.recoveredWaiting;
    return {
      cleared: true,
      outcome: 'unclassified',
      reason: safeLabel('A later run was healthy, but the earlier ' + safeLabel(w.status || 'failed', 30)
        + ' run was ' + safeLabel(w.reason, 150) + '; whether the owner had to act is not recorded.', 240),
    };
  }
  if (row.outcome === 'ok') return { cleared: true, outcome: 'false', reason: 'Cleared with no recorded action: a later run was healthy.' };
  return { cleared: true, outcome: 'unclassified', reason: 'No longer flagged; the reason is not recorded.' };
}

/** Task Board stuck outcome once the row is no longer counted as stuck. */
function taskClearOutcome(found) {
  if (!found) return { cleared: true, outcome: 'unclassified', reason: 'The task is no longer on the Task Board.' };
  const { column, task } = found;
  if (column === 'inProgress' && task && task.isStuck) return { cleared: false };
  if (column === 'done') return { cleared: true, outcome: 'real', reason: 'The task was completed (moved to Done).' };
  // Day 22: standing orders and epics are never stuck tasks.
  if (column === 'standing' || (task && (task.type === 'standing' || task.status === 'standing' || task.standingExcluded))) {
    return { cleared: true, outcome: 'false', reason: 'Not a stuck task: this is a standing order.' };
  }
  if (column === 'inProgress' && task && task.isEpicRollup) {
    return { cleared: true, outcome: 'false', reason: 'Not a stuck task: an epic is a roll-up only.' };
  }
  if (column === 'inProgress' && task && task.openUntil && !task.isStuck && /^Open by design/.test(String(task.notStuckReason || ''))) {
    return { cleared: true, outcome: 'false', reason: 'Not overdue: the row is open by design until ' + safeLabel(task.openUntil, 20) + '.' };
  }
  if (column === 'inProgress' && task && task.groupedUnderEpic) {
    return { cleared: true, outcome: 'false', reason: 'Superseded: grouped under its epic and counted once there.' };
  }
  if (column === 'inProgress' && task && task.isWaiting) {
    return { cleared: true, outcome: 'unclassified', reason: 'Now waiting with a follow-up date; whether the owner had to act is not recorded.' };
  }
  if (column === 'inProgress') return { cleared: true, outcome: 'unclassified', reason: 'No longer counted as stuck; the reason is not recorded.' };
  return { cleared: true, outcome: 'unclassified', reason: 'Moved to ' + column + '; whether the owner had to act is not recorded.' };
}

// ---------------------------------------------------------------------------
// Observation
// ---------------------------------------------------------------------------

function openRows(db, source) {
  return db.prepare('SELECT * FROM flag_ledger WHERE source = ? AND cleared_at IS NULL').all(source);
}

/**
 * Apply one observation of one source.
 * @param {object} db better-sqlite3 handle
 * @param {string} source
 * @param {{key:string,item:string}[]} raised flags raised right now
 * @param {(row:object)=>({cleared:boolean,outcome?:string,reason?:string})} clearCheck for open rows not raised now
 * @param {number} now
 * @param {number} startedAt ledger start; first_seen is never earlier
 */
function applyObservation(db, source, raised, clearCheck, now, startedAt) {
  const stats = { opened: 0, refreshed: 0, cleared: 0 };
  const open = new Map(openRows(db, source).map(r => [r.item_key, r]));
  const seen = new Set();
  const insert = db.prepare('INSERT INTO flag_ledger (source, item_key, item, first_seen_at, last_seen_at, outcome) VALUES (?, ?, ?, ?, ?, \'open\')');
  const touch = db.prepare('UPDATE flag_ledger SET last_seen_at = ? WHERE id = ?');
  const clear = db.prepare('UPDATE flag_ledger SET cleared_at = ?, outcome = ?, outcome_reason = ?, outcome_by = \'auto\', outcome_at = ? WHERE id = ? AND cleared_at IS NULL');
  const clearKeep = db.prepare('UPDATE flag_ledger SET cleared_at = ? WHERE id = ? AND cleared_at IS NULL');
  const firstSeen = Math.max(now, startedAt || 0);
  for (const f of raised || []) {
    if (!f || !f.key || seen.has(f.key)) continue;
    seen.add(f.key);
    const row = open.get(f.key);
    if (row) { touch.run(now, row.id); stats.refreshed++; }
    else { insert.run(source, f.key, safeLabel(f.item || f.key), firstSeen, now); stats.opened++; }
  }
  for (const [key, row] of open) {
    if (seen.has(key)) continue;
    let verdict;
    try { verdict = clearCheck ? clearCheck(row) : { cleared: true, outcome: 'unclassified', reason: 'No longer flagged.' }; }
    catch { verdict = { cleared: false }; }
    if (!verdict || !verdict.cleared) continue;
    const clearedAt = Math.max(now, row.first_seen_at);
    if (explicitClassification(row)) {
      clearKeep.run(clearedAt, row.id);
    } else {
      const outcome = ['real', 'false', 'unclassified'].includes(verdict.outcome) ? verdict.outcome : 'unclassified';
      clear.run(clearedAt, outcome, safeLabel(verdict.reason || '', 240) || null, now, row.id);
    }
    stats.cleared++;
  }
  return stats;
}

function ledgerStart(db, now) {
  let v = getMeta(db, 'started_at');
  if (v == null) { setMeta(db, 'started_at', now); return now; }
  const n = Number(v);
  return Number.isFinite(n) ? n : now;
}

/**
 * Record one pass over the live monitors. A source whose data could not be read
 * (snapshot.errors[source]) is skipped entirely, so a read failure never clears flags.
 *
 * snapshot = {
 *   heartbeat: { active: [{key,item}], listed: Map(key -> alert row) } | null,
 *   heartbeatFiles: Map(key -> { handled, fm, exists }) | null,
 *   routine: { flagged: [{key,item}], rows: Map(key -> routine row) } | null,
 *   tasks: { stuck: [{key,item}], byId: Map(taskId -> {column, task}) } | null,
 *   errors: { heartbeat_alerts?, routine_health?, task_board_stuck? }
 * }
 */
function observe(db, snapshot, now = Date.now()) {
  ensureSchema(db);
  const errors = snapshot.errors || {};
  const result = {};
  const run = db.transaction(() => {
    const startedAt = ledgerStart(db, now);
    if (snapshot.heartbeat && !errors.heartbeat_alerts) {
      const listed = snapshot.heartbeat.listed || new Map();
      const files = snapshot.heartbeatFiles || new Map();
      result.heartbeat_alerts = applyObservation(db, 'heartbeat_alerts', snapshot.heartbeat.active, (row) => {
        const f = files.get(row.item_key) || {};
        return heartbeatClearOutcome({ listed: listed.get(row.item_key) || null, handledFile: !!f.handled, fm: f.fm || null, fileExists: !!f.exists, content: f.content || '' });
      }, now, startedAt);
    }
    if (snapshot.routine && !errors.routine_health) {
      const rows = snapshot.routine.rows || new Map();
      result.routine_health = applyObservation(db, 'routine_health', snapshot.routine.flagged,
        (row) => routineClearOutcome(rows.get(row.item_key) || null), now, startedAt);
    }
    if (snapshot.tasks && !errors.task_board_stuck) {
      const byId = snapshot.tasks.byId || new Map();
      result.task_board_stuck = applyObservation(db, 'task_board_stuck', snapshot.tasks.stuck,
        (row) => taskClearOutcome(byId.get(row.item_key) || null), now, startedAt);
    }
    setMeta(db, 'last_observed_at', now);
  });
  run();
  return result;
}

// ---------------------------------------------------------------------------
// Manual classification (owner says whether a cleared flag was real or false)
// ---------------------------------------------------------------------------

function explicitClassification(row) {
  if (!row) return false;
  const by = String(row.outcome_by || '');
  return (row.outcome === 'real' || row.outcome === 'false') && !!row.outcome_reason && !!by && by !== 'auto';
}

function brainAttribution(by) {
  const name = safeLabel(by || 'brain', 54);
  return name.startsWith('brain:') ? name : ('brain:' + name);
}

/** Brain file edits may replace auto or earlier Brain outcomes, never a signed-in editor. */
function brainMayUpdate(row) {
  const by = String(row && row.outcome_by || '');
  if (!by || by === 'auto' || by === 'brain' || by === 'agent') return true;
  return by.startsWith('brain:');
}

function classify(db, id, outcome, by, now = Date.now(), reason) {
  ensureSchema(db);
  const n = Number(id);
  if (!Number.isInteger(n) || n <= 0) return { ok: false, status: 400, error: 'Invalid ledger id' };
  if (!['real', 'false', 'unclassified'].includes(outcome)) return { ok: false, status: 400, error: 'outcome must be real, false or unclassified' };
  const row = db.prepare('SELECT * FROM flag_ledger WHERE id = ?').get(n);
  if (!row) return { ok: false, status: 404, error: 'Ledger row not found' };
  if (row.cleared_at == null) return { ok: false, status: 409, error: 'Only cleared flags can be classified' };
  const why = safeLabel(reason, 240) || ('Classified by ' + safeLabel(by || 'owner', 60) + '.');
  db.prepare('UPDATE flag_ledger SET outcome = ?, outcome_by = ?, outcome_at = ?, outcome_reason = ? WHERE id = ?')
    .run(outcome, safeLabel(by || 'owner', 60), now, why, n);
  return { ok: true, row: db.prepare('SELECT * FROM flag_ledger WHERE id = ?').get(n) };
}

/**
 * Apply classifications written in Flag Ledger.md. Open and cleared rows can
 * both receive an explicit real/false outcome with a reason. The flag itself
 * stays open until the monitor clears it. A signed-in session classification
 * is kept. Malformed rows never change a ledger outcome. An explicit
 * classification wins over any later automatic outcome.
 */
function applyBrainClassifications(db, records, now = Date.now()) {
  ensureSchema(db);
  const stats = { applied: 0, skipped: 0 };
  const update = db.prepare('UPDATE flag_ledger SET outcome = ?, outcome_by = ?, outcome_at = ?, outcome_reason = ? WHERE id = ?');
  for (const rec of records || []) {
    if (!rec || !rec.id || !['real', 'false'].includes(rec.outcome) || !rec.reason) { stats.skipped++; continue; }
    const row = db.prepare('SELECT * FROM flag_ledger WHERE id = ?').get(rec.id);
    if (!row) { stats.skipped++; continue; }
    if (!brainMayUpdate(row) && (row.outcome === 'real' || row.outcome === 'false')) {
      stats.skipped++;
      continue;
    }
    update.run(rec.outcome, brainAttribution(rec.by), now, safeLabel(rec.reason, 240), rec.id);
    stats.applied++;
  }
  return stats;
}

// ---------------------------------------------------------------------------
// Rollups
// ---------------------------------------------------------------------------

function emptyCounts() {
  return { flags: 0, open: 0, real: 0, false: 0, unclassified: 0, classified: 0, falseAlarmRate: null };
}

function finishCounts(c) {
  c.classified = c.real + c.false;
  // No rate without classified data: never show 0% or 100% from nothing.
  c.falseAlarmRate = c.classified > 0 ? Math.round((c.false / c.classified) * 1000) / 1000 : null;
  return c;
}

function rowOut(r) {
  return {
    id: r.id,
    source: r.source,
    sourceLabel: SOURCE_LABELS[r.source] || r.source,
    item: r.item,
    firstSeenAt: new Date(r.first_seen_at).toISOString(),
    clearedAt: r.cleared_at == null ? null : new Date(r.cleared_at).toISOString(),
    outcome: (r.cleared_at == null && !explicitClassification(r))
      ? 'open'
      : (OUTCOMES.includes(r.outcome) ? r.outcome : 'unclassified'),
    outcomeReason: r.outcome_reason || null,
    outcomeBy: r.outcome_by || null,
    open: r.cleared_at == null,
  };
}

/**
 * Per-source counts for flags first seen in the last 7 and 30 days.
 * Windows never reach back before the ledger start.
 */
function summarize(db, now = Date.now(), opts = {}) {
  ensureSchema(db);
  const startedRaw = getMeta(db, 'started_at');
  const startedAt = startedRaw == null ? null : Number(startedRaw);
  const lastRaw = getMeta(db, 'last_observed_at');
  const rows = db.prepare('SELECT * FROM flag_ledger ORDER BY first_seen_at DESC, id DESC').all();
  const sources = {};
  for (const s of SOURCES) {
    sources[s] = { label: SOURCE_LABELS[s], windows: {} };
    for (const d of WINDOWS) {
      const from = now - d * DAY_MS;
      const c = emptyCounts();
      for (const r of rows) {
        if (r.source !== s || r.first_seen_at < from || r.first_seen_at > now) continue;
        c.flags++;
        const o = r.cleared_at == null ? 'open' : r.outcome;
        if (o === 'open' || o === 'real' || o === 'false') c[o]++;
        else c.unclassified++;
      }
      const covered = startedAt != null && startedAt <= from;
      sources[s].windows[d + 'd'] = Object.assign(finishCounts(c), {
        days: d,
        from: new Date(Math.max(from, startedAt == null ? from : startedAt)).toISOString(),
        fullWindow: covered,
      });
    }
  }
  const limit = Math.min(Math.max(Number(opts.limit) || 100, 1), 500);
  return {
    historyStartsAt: startedAt == null ? null : new Date(startedAt).toISOString(),
    lastObservedAt: lastRaw == null ? null : new Date(Number(lastRaw)).toISOString(),
    // Stable between observations so ETag / If-None-Match can return 304.
    generatedAt: lastRaw == null ? new Date(now).toISOString() : new Date(Number(lastRaw)).toISOString(),
    sources,
    totalRows: rows.length,
    ledger: rows.slice(0, limit).map(rowOut),
    outcomes: {
      open: 'Still raised.',
      real: 'Cleared, and the owner had to act.',
      false: 'Cleared with no action, or superseded.',
      unclassified: 'Cleared, but the evidence does not say whether the owner had to act.',
    },
    note: 'History starts when this ledger was first deployed. Nothing before that is filled in.',
  };
}

module.exports = {
  SOURCES, SOURCE_LABELS, OUTCOMES, WINDOWS, DAY_MS,
  ensureSchema, observe, applyObservation, classify, applyBrainClassifications, summarize,
  heartbeatKey, routineKey, heartbeatClearOutcome, routineClearOutcome, taskClearOutcome, safeLabel, explicitClassification,
};
