'use strict';

/**
 * Cadence-aware silence detection.
 *
 * Silence is only meaningful against an expectation. This module works out how
 * often each recurring job really runs, then calls a job late only when it is
 * well past that rhythm. Every rule below exists to keep false alarms at zero.
 *
 * METHOD (also shown on the page and in the API payload)
 *  1. A job is one heartbeat series: the same agent and the same job name
 *     (the slug in the heartbeat file name). Generic names such as "heartbeat"
 *     are not jobs and are ignored.
 *  2. Window: the last 14 days. A run is one heartbeat; two heartbeats under a
 *     minute apart count once.
 *  3. Expected interval: the median gap between consecutive runs in the window.
 *     A job needs at least 3 runs, on at least 3 different days, before it has
 *     a cadence. Fewer and it is "learning" and is never flagged.
 *  4. Override: a Task Board standing row that names the job (heartbeat_job)
 *     and carries a cadence (daily, weekdays, weekly, monthly or a cron string)
 *     replaces the measured interval. A paused (inactive) standing row pauses
 *     the job.
 *  5. Weekdays: a job that skipped every weekend in the window, with runs on
 *     both sides of a weekend, keeps a weekday rhythm. Saturdays and Sundays
 *     (America/New_York) do not count toward its interval or its lateness.
 *  6. Late: the last run is older than 2 x the expected interval plus a
 *     30 minute grace. Nothing else is ever flagged.
 *  7. Never flagged: agents that are not Active in the registry (retired or
 *     otherwise), Active agents whose registry card lists no routines
 *     (on-demand), jobs with a retired policy match or a paused standing row,
 *     jobs replaced by a renamed job of the same agent that ran later, and jobs
 *     whose runs are too uneven to call a rhythm.
 *
 * Nothing in this file names a particular agent or job. Everything comes from
 * the registry, the heartbeat series and the Task Board.
 */

const TZ = 'America/New_York';
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const WINDOW_DAYS = 14;
const MIN_RUNS = 3;
const MIN_DAYS = 3;
const FACTOR = 2;
const GRACE_MS = 30 * MIN;
const DEDUPE_MS = 60 * 1000;
const IRREGULAR_RATIO = 3;

const GENERIC_JOBS = new Set(['', 'heartbeat', 'heartbeats', 'session', 'check in', 'checkin', 'run']);

// ---------------------------------------------------------------------------
// America/New_York time helpers (no dependencies)
// ---------------------------------------------------------------------------

const dtf = new Intl.DateTimeFormat('en-US', {
  timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit',
});
const labelFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: TZ, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
});
const dayLabelFmt = new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'short', month: 'short', day: 'numeric' });

function etParts(ms) {
  const o = {};
  for (const p of dtf.formatToParts(new Date(ms))) if (p.type !== 'literal') o[p.type] = Number(p.value);
  return o;
}

function etOffsetMs(ms) {
  const p = etParts(ms);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}

/** Epoch ms for a wall-clock time in America/New_York. */
function etWallToMs(y, mo, d, h, mi, s) {
  const wall = Date.UTC(y, mo - 1, d, h || 0, mi || 0, s || 0);
  let guess = wall - etOffsetMs(wall);
  guess = wall - etOffsetMs(guess);
  return guess;
}

function etDayKey(ms) {
  const p = etParts(ms);
  return p.year + '-' + String(p.month).padStart(2, '0') + '-' + String(p.day).padStart(2, '0');
}

/** 0 = Sunday ... 6 = Saturday, in America/New_York. */
function etDow(ms) {
  const p = etParts(ms);
  return new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay();
}

function etStartOfDay(ms) {
  const p = etParts(ms);
  return etWallToMs(p.year, p.month, p.day, 0, 0, 0);
}

function etNextDay(dayStartMs) {
  // 36 hours past a midnight always lands on the next calendar day, DST or not.
  return etStartOfDay(dayStartMs + 36 * HOUR);
}

function labelET(ms) {
  if (ms == null) return null;
  return labelFmt.format(new Date(ms)).replace(',', '').replace(/,/g, '') + ' ET';
}

function dayLabelET(ms) {
  return dayLabelFmt.format(new Date(ms)).replace(/,/g, '') + ' ET';
}

/** Parse a heartbeat date: "YYYY-MM-DDTHH:MM" (ET wall clock) or "YYYY-MM-DD". */
function parseHeartbeatDate(raw) {
  const s = String(raw || '').trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (m) return { ms: etWallToMs(+m[1], +m[2], +m[3], +m[4], +m[5], +(m[6] || 0)), precision: 'minute' };
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return { ms: etWallToMs(+m[1], +m[2], +m[3], 12, 0, 0), precision: 'day' };
  return null;
}

// ---------------------------------------------------------------------------
// Weekday ("business time") helpers: Saturdays and Sundays do not count.
// ---------------------------------------------------------------------------

function isWeekendDow(dow) { return dow === 0 || dow === 6; }

/** Milliseconds of weekend time in [a, b). */
function weekendOverlapMs(a, b) {
  if (!(b > a)) return 0;
  let total = 0;
  let day = etStartOfDay(a);
  while (day < b) {
    const next = etNextDay(day);
    if (isWeekendDow(etDow(day + 12 * HOUR))) {
      const lo = Math.max(day, a);
      const hi = Math.min(next, b);
      if (hi > lo) total += hi - lo;
    }
    day = next;
  }
  return total;
}

/** start + dur of non-weekend time. */
function addBusinessMs(start, dur) {
  let end = start + dur;
  let day = etStartOfDay(start);
  // Walk day by day; every weekend day that begins before `end` pushes it out.
  for (let guard = 0; day < end && guard < 400; guard++) {
    const next = etNextDay(day);
    if (isWeekendDow(etDow(day + 12 * HOUR))) end += next - Math.max(day, start);
    day = next;
  }
  return end;
}

// ---------------------------------------------------------------------------
// Cadence parsing
// ---------------------------------------------------------------------------

const cronCache = new Map();

function expandCronField(spec, min, max) {
  const out = new Set();
  for (const part of String(spec).split(',')) {
    const m = part.match(/^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/);
    if (!m) return null;
    const step = m[2] ? Number(m[2]) : 1;
    if (!(step >= 1)) return null;
    let lo; let hi;
    if (m[1] === '*') { lo = min; hi = max; }
    else if (m[1].includes('-')) { [lo, hi] = m[1].split('-').map(Number); }
    else { lo = Number(m[1]); hi = m[2] ? max : lo; }
    if (lo < min || hi > max || lo > hi) return null;
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

/**
 * Typical gap of a cron expression, found by walking 70 days of wall-clock
 * minutes. Returns { intervalMs, weekdays } or null if it cannot be read.
 */
function cronInterval(expr) {
  const key = String(expr || '').trim();
  if (cronCache.has(key)) return cronCache.get(key);
  let result = null;
  const f = key.split(/\s+/);
  if (f.length === 5) {
    const minute = expandCronField(f[0], 0, 59);
    const hour = expandCronField(f[1], 0, 23);
    const dom = expandCronField(f[2], 1, 31);
    const mon = expandCronField(f[3], 1, 12);
    let dowSet = expandCronField(f[4].replace(/7/g, '0'), 0, 6);
    if (minute && hour && dom && mon && dowSet) {
      const domStar = f[2] === '*';
      const dowStar = f[4] === '*';
      const fires = [];
      const start = Date.UTC(2026, 0, 5, 0, 0); // a Monday; wall-clock only, no zone
      for (let i = 0; i < 70 * 1440; i++) {
        const t = new Date(start + i * MIN);
        if (!minute.has(t.getUTCMinutes()) || !hour.has(t.getUTCHours()) || !mon.has(t.getUTCMonth() + 1)) continue;
        const domOk = dom.has(t.getUTCDate());
        const dowOk = dowSet.has(t.getUTCDay());
        const dayOk = (domStar || dowStar) ? (domOk && dowOk) : (domOk || dowOk);
        if (dayOk) fires.push(start + i * MIN);
      }
      if (fires.length >= 2) {
        const gaps = [];
        for (let i = 1; i < fires.length; i++) gaps.push(fires[i] - fires[i - 1]);
        const weekdays = !dowSet.has(0) && !dowSet.has(6) && dowSet.size > 0 && dowSet.size < 7;
        // For a weekday cron the gaps that span a weekend are not the rhythm.
        const rhythm = weekdays ? gaps.filter(g => g <= 24 * HOUR * 1.01 || g < 3 * DAY) : gaps;
        const pool = rhythm.length ? rhythm : gaps;
        result = { intervalMs: median(pool), weekdays };
      }
    }
  }
  cronCache.set(key, result);
  return result;
}

/**
 * A Task Board cadence value as { intervalMs, weekdays, label } or null.
 * Accepts daily, weekdays, weekly, monthly, or a cron expression.
 */
function parseCadence(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return null;
  const lower = raw.toLowerCase();
  if (lower === 'daily') return { intervalMs: DAY, weekdays: false, label: 'daily' };
  if (lower === 'weekdays') return { intervalMs: DAY, weekdays: true, label: 'weekdays' };
  if (lower === 'weekly') return { intervalMs: 7 * DAY, weekdays: false, label: 'weekly' };
  if (lower === 'monthly') return { intervalMs: 30 * DAY, weekdays: false, label: 'monthly' };
  const c = cronInterval(raw);
  if (c) return { intervalMs: c.intervalMs, weekdays: c.weekdays, label: 'cron ' + raw };
  return null;
}

// ---------------------------------------------------------------------------
// Small statistics and formatting
// ---------------------------------------------------------------------------

function median(arr) {
  if (!arr.length) return null;
  const a = arr.slice().sort((x, y) => x - y);
  const mid = a.length >> 1;
  return a.length % 2 ? a[mid] : Math.round((a[mid - 1] + a[mid]) / 2);
}

function percentile(arr, p) {
  if (!arr.length) return null;
  const a = arr.slice().sort((x, y) => x - y);
  return a[Math.min(a.length - 1, Math.ceil(p * a.length) - 1)];
}

function humanInterval(ms) {
  if (ms == null) return null;
  if (ms < 90 * MIN) return 'every ' + Math.max(1, Math.round(ms / MIN)) + ' min';
  if (ms < 47 * HOUR) {
    const h = ms / HOUR;
    const txt = Math.abs(h - Math.round(h)) < 0.15 ? String(Math.round(h)) : h.toFixed(1);
    return 'every ' + txt + ' h';
  }
  const d = ms / DAY;
  const txt = Math.abs(d - Math.round(d)) < 0.15 ? String(Math.round(d)) : d.toFixed(1);
  return 'every ' + txt + ' days';
}

function humanDuration(ms) {
  const a = Math.abs(ms);
  if (a < 90 * MIN) return Math.max(1, Math.round(a / MIN)) + ' min';
  if (a < 36 * HOUR) return (a / HOUR).toFixed(1).replace(/\.0$/, '') + ' h';
  return (a / DAY).toFixed(1).replace(/\.0$/, '') + ' days';
}

function normName(s) {
  return String(s == null ? '' : s).toLowerCase().replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function stripPrefix(s) { return normName(s).replace(/^(daily|weekly|monthly) /, ''); }

function jobNamesMatch(a, b) {
  const na = normName(a);
  const nb = normName(b);
  if (!na || !nb) return false;
  return na === nb || stripPrefix(na) === stripPrefix(nb);
}

function nameTokens(s) { return normName(s).split(' ').filter(Boolean); }

/**
 * True when one job name is the other with words added or dropped (the shorter
 * name's words all appear, in order, in the longer one, and it keeps at least
 * two of them). "daily ship" and "daily content ship" read as the same job.
 */
function isRenameOf(oldName, newName) {
  const a = nameTokens(oldName);
  const b = nameTokens(newName);
  if (!a.length || !b.length || normName(oldName) === normName(newName)) return false;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (short.length < 2) return false;
  let at = 0;
  for (const t of long) if (t === short[at]) at++;
  return at === short.length;
}

/**
 * A late-looking job is replaced when the same agent has another job that
 *  - has runs after the old job's last run, and
 *  - either carries a renamed version of the old name, or first appeared after
 *    the old job's last run, runs at about the same time of day and has a similar
 *    (or not yet measured) interval.
 */
function findSuccessor(old, others) {
  const candidates = others.filter(o => o !== old && o.state !== 'late' && o.state !== 'retired' && o.state !== 'paused' && o.lastRunMs > old.lastRunMs);
  // A renamed version of the same name is the strongest evidence, so it is checked first.
  const renamed = candidates.find(o => isRenameOf(old.job, o.job));
  if (renamed) return { job: renamed, how: 'renamed' };
  const oldGap = old.expectedIntervalMs != null ? old.expectedIntervalMs : old.observedGapMs;
  const oldTokens = new Set(nameTokens(old.job));
  const slot = [];
  for (const o of candidates) {
    // A new job of a similar rhythm in the same slot: either it is still too new to
    // have a measured interval, or that interval is within half to double the old one.
    const similar = o.observedGapMs == null
      || (oldGap != null && o.observedGapMs >= oldGap / 2 && o.observedGapMs <= oldGap * 2);
    if (old.minuteOnly && o.minuteOnly && o.firstRunMs > old.lastRunMs && old.todMs != null && o.todMs != null
        && Math.abs(old.todMs - o.todMs) <= 2 * HOUR && similar) {
      slot.push({ o, shared: nameTokens(o.job).filter(t => oldTokens.has(t)).length, apart: Math.abs(old.todMs - o.todMs) });
    }
  }
  // Best match: most words in common with the old name, then the closest time of day.
  slot.sort((a, b) => b.shared - a.shared || a.apart - b.apart);
  return slot.length ? { job: slot[0].o, how: 'same time slot' } : null;
}

// ---------------------------------------------------------------------------
// Registry parsing
// ---------------------------------------------------------------------------

const NO_ROUTINES_RE = /^(none|n\/a|na|no routines?|no recurring|on[- ]demand|-+)\b/i;

/**
 * Routines per agent card in the registry markdown.
 * Returns { [nicknameLowercase]: { text, onDemand } }. onDemand is true only
 * when the card has a Routines line that says there are none.
 */
function parseAgentRoutines(registryText) {
  const out = {};
  const lines = String(registryText || '').split('\n');
  let name = null;
  let inCards = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^## /.test(line)) { inCards = /agent cards/i.test(line); name = null; continue; }
    if (!inCards) continue;
    const h = line.match(/^### (.+?)\s*$/);
    if (h) { name = h[1].replace(/\*\*/g, '').trim().toLowerCase(); continue; }
    if (!name) continue;
    const m = line.match(/^- \*\*Routines?:\*\*\s*(.*)$/i);
    if (!m) continue;
    let text = m[1].trim();
    // Bullet continuation lines belong to the same field.
    let j = i + 1;
    const extra = [];
    while (j < lines.length && /^\s+- /.test(lines[j])) { extra.push(lines[j].trim().replace(/^- /, '')); j++; }
    if (extra.length) text = (text ? text + '; ' : '') + extra.join('; ');
    const clean = text.replace(/[*_`]/g, '').trim();
    out[name] = { text: clean.slice(0, 300), onDemand: !extra.length && NO_ROUTINES_RE.test(clean) };
  }
  return out;
}

function agentRegistryState(status) {
  const s = String(status || '').toLowerCase();
  if (/retired|decommission|superseded|removed/.test(s)) return 'retired';
  if (/\binactive\b|paused|on hold|parked/.test(s)) return 'inactive';
  if (/\bactive\b/.test(s)) return 'active';
  return 'inactive';
}

// ---------------------------------------------------------------------------
// Core computation
// ---------------------------------------------------------------------------

function agentSlug(reg) { return String((reg && (reg.nickname || reg.agent)) || '').trim(); }

/**
 * @param {object} input
 * @param {object[]} input.registry          rows of the agent directory (nickname, status, heartbeats ...)
 * @param {string}   input.registryText      raw registry markdown (for routines)
 * @param {object[]} input.heartbeats        { machine, subAgent, date, type, filename }
 * @param {object[]} input.standing          Task Board standing rows { taskId, cadence, heartbeatJob, standingStatus, agent }
 * @param {object}   input.retiredPolicy     alert policy { jobs, agents }
 * @param {function} input.deriveKeys        (registryRow) => heartbeat folder keys
 * @param {function} input.matchRetired      (fm, ctx, policy) => { match, reason }
 * @param {number}   input.now               epoch ms
 */
function buildCadence(input) {
  const now = input.now != null ? input.now : Date.now();
  const registry = input.registry || [];
  const heartbeats = input.heartbeats || [];
  const standing = input.standing || [];
  const routines = parseAgentRoutines(input.registryText || '');
  const policy = input.retiredPolicy || { jobs: [], agents: [] };
  const windowStart = now - WINDOW_DAYS * DAY;
  const registryNames = new Set(registry.map(r => agentSlug(r).toLowerCase()).filter(Boolean));

  const byFolder = new Map();
  for (const hb of heartbeats) {
    const key = hb.subAgent ? hb.machine + '/' + hb.subAgent : hb.machine;
    if (!byFolder.has(key)) byFolder.set(key, []);
    byFolder.get(key).push(hb);
  }

  const agents = [];
  for (const reg of registry) {
    const name = agentSlug(reg);
    if (!name) continue;
    const regState = agentRegistryState(reg.status);
    const card = routines[name.toLowerCase()] || null;
    const registryOnDemand = regState === 'active' && !!(card && card.onDemand);
    const folders = (input.deriveKeys ? input.deriveKeys(reg) : []) || [];
    const entries = [];
    for (const f of folders) for (const hb of byFolder.get(f) || []) entries.push(hb);

    const agent = {
      name,
      registryStatus: String(reg.status || '').replace(/[\u{1F300}-\u{1FAFF}\u2600-\u27BF]/gu, '').trim(),
      state: regState === 'active' ? (registryOnDemand ? 'on_demand' : 'active') : regState,
      registryRoutines: card ? (card.onDemand ? 'none' : 'listed') : 'unknown',
      jobs: [],
    };
    agents.push(agent);
    // Retired and not-active agents are never evaluated: no jobs, no flags.
    if (regState !== 'active') continue;

    const groups = new Map();
    for (const hb of entries) {
      const named = splitClockPrefix(hb);
      const job = named.job;
      if (GENERIC_JOBS.has(job) || /^\d/.test(job)) continue;
      const when = parseHeartbeatDate(named.date);
      if (!when || when.ms > now + 5 * MIN || when.ms < windowStart) continue;
      if (!groups.has(job)) groups.set(job, []);
      groups.get(job).push({ ms: when.ms, precision: when.precision, file: hb.filename || '' });
    }

    // "On-demand" is the registry's word. It holds only while the heartbeats agree:
    // an agent with a listed rhythm in its heartbeats is judged on that rhythm.
    let onDemand = registryOnDemand;
    if (registryOnDemand) {
      for (const raw of groups.values()) {
        if (hasRhythm(raw)) { onDemand = false; agent.state = 'active'; agent.note = 'The registry lists no routines, but these heartbeats repeat on a rhythm.'; break; }
      }
    }
    const evaluated = [];
    for (const [job, raw] of groups) {
      evaluated.push(evaluateJob({
        job, raw, onDemand, now, standing, policy, matchRetired: input.matchRetired, agentName: name, registryNames,
      }));
    }
    // Renamed jobs: an older name is superseded by a longer or shorter name of the
    // same agent that ran after it.
    for (const j of evaluated) {
      if (j.state !== 'late') continue;
      const successor = findSuccessor(j, evaluated);
      if (successor) {
        j.state = 'superseded';
        j.reason = 'Replaced by "' + successor.job.job + '" (' + successor.how + '), which ran ' + labelET(successor.job.lastRunMs) + '.';
        j.lateByMs = null;
      }
    }
    agent.jobs = evaluated
      .map(stripInternal)
      .sort((a, b) => stateRank(a.state) - stateRank(b.state) || (b.lastRun ? b.lastRun.ms : 0) - (a.lastRun ? a.lastRun.ms : 0));
  }

  const jobCounts = { late: 0, on_time: 0, learning: 0, on_demand: 0, retired: 0, paused: 0, superseded: 0, irregular: 0 };
  const agentCounts = { active: 0, on_demand: 0, retired: 0, inactive: 0 };
  const flags = [];
  for (const a of agents) {
    if (a.state in agentCounts) agentCounts[a.state] += 1;
    for (const j of a.jobs) {
      if (j.state in jobCounts) jobCounts[j.state] += 1;
      if (j.state === 'late') flags.push({ agent: a.name, job: j.job, lateByMs: j.lateByMs, lastRun: j.lastRun, nextDue: j.nextDue, lateAfter: j.lateAfter, expectedCadence: j.expectedCadence, reason: j.reason, evidence: j.evidence });
    }
  }

  return {
    generatedAt: new Date(now).toISOString(),
    generatedAtET: labelET(now),
    timezone: TZ,
    rules: {
      windowDays: WINDOW_DAYS, minRuns: MIN_RUNS, minDays: MIN_DAYS, lateFactor: FACTOR, graceMinutes: GRACE_MS / MIN,
      method: [
        'Expected interval is the median gap between a job\'s runs over the last ' + WINDOW_DAYS + ' days, with at least ' + MIN_RUNS + ' runs on ' + MIN_DAYS + ' different days.',
        'A Task Board standing row with a cadence replaces the measured interval.',
        'A job is late only when its last run is older than ' + FACTOR + ' x the interval plus ' + (GRACE_MS / MIN) + ' minutes, for an Active agent.',
        'Jobs that skip weekends keep a weekday rhythm. Retired, not-active and on-demand agents, jobs with too few runs, retired jobs and renamed jobs are never flagged.',
      ],
    },
    summary: { flagged: flags.length, jobs: jobCounts, agents: Object.assign({ total: agents.length }, agentCounts) },
    flags,
    agents,
  };
}

const STATE_RANK = { late: 0, on_time: 1, irregular: 2, paused: 3, superseded: 4, retired: 5, on_demand: 6, learning: 7 };
/**
 * Some heartbeat files put the time in the name without a separator
 * (YYYY-MM-DD-HHMM-job). The shared filename parser then reports a date and a
 * type that starts with the four digits. Read the time from them here.
 */
function splitClockPrefix(hb) {
  const job = normName(hb.type);
  const date = String(hb.date || '');
  const m = job.match(/^(\d{2})(\d{2}) (.+)$/);
  if (m && /^\d{4}-\d{2}-\d{2}$/.test(date) && +m[1] < 24 && +m[2] < 60) {
    return { job: m[3], date: date + 'T' + m[1] + ':' + m[2] };
  }
  return { job, date };
}

/** Enough runs, on enough different days, to measure a rhythm. */
function hasRhythm(raw) {
  const times = raw.map(r => r.ms).sort((a, b) => a - b).filter((t, i, a) => i === 0 || t - a[i - 1] >= DEDUPE_MS);
  return times.length >= MIN_RUNS && new Set(times.map(etDayKey)).size >= MIN_DAYS;
}

function stateRank(s) { return STATE_RANK[s] != null ? STATE_RANK[s] : 9; }

function stripInternal(j) {
  const o = Object.assign({}, j);
  delete o.lastRunMs;
  delete o.firstRunMs;
  delete o.minuteOnly;
  delete o.todMs;
  delete o.observedGapMs;
  return o;
}

/**
 * A standing row applies to an agent when its owner names that agent, or when
 * it names no registered agent at all (so the heartbeat job name decides).
 */
function rowAppliesToAgent(row, agentName, registryNames) {
  const tokens = String(row.agent || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (!tokens.length) return true;
  if (tokens.includes(String(agentName).toLowerCase())) return true;
  return !tokens.some(t => registryNames.has(t));
}

/** Median gap between distinct runs, whether or not the job has a cadence yet. */
function observedGap(runs) {
  const gaps = [];
  for (let i = 1; i < runs.length; i++) { const g = runs[i].ms - runs[i - 1].ms; if (g >= DEDUPE_MS) gaps.push(g); }
  return gaps.length ? median(gaps) : null;
}

/** Median time of day (ms since ET midnight) of a job's runs. */
function timeOfDayMedian(runs) {
  return median(runs.map(r => r.ms - etStartOfDay(r.ms)));
}

function evaluateJob({ job, raw, onDemand, now, standing, policy, matchRetired, agentName, registryNames }) {
  // Sort and de-duplicate runs that are a heartbeat retry, not a new run.
  raw.sort((a, b) => a.ms - b.ms);
  const runs = [];
  for (const r of raw) {
    if (runs.length && r.ms - runs[runs.length - 1].ms < DEDUPE_MS) { runs[runs.length - 1] = r; continue; }
    runs.push(r);
  }
  const dayPrecision = runs.some(r => r.precision === 'day');
  const days = new Set(runs.map(r => etDayKey(r.ms)));
  const last = runs[runs.length - 1];
  const lastEnd = last.precision === 'day' ? etNextDay(etStartOfDay(last.ms)) - 1000 : last.ms;

  const out = {
    job,
    label: job,
    state: 'learning',
    expectedIntervalMs: null,
    expectedCadence: null,
    cadenceSource: null,
    weekdays: false,
    runs14d: runs.length,
    runDays14d: days.size,
    precision: dayPrecision ? 'day' : 'minute',
    lastRun: { ms: last.ms, iso: new Date(last.ms).toISOString(), et: last.precision === 'day' ? dayLabelET(last.ms) + ' (date only)' : labelET(last.ms), file: last.file },
    nextDue: null,
    lateAfter: null,
    lateByMs: null,
    reason: '',
    evidence: null,
    lastRunMs: lastEnd,
    firstRunMs: runs[0].ms,
    minuteOnly: runs.every(r => r.precision === 'minute'),
    todMs: timeOfDayMedian(runs),
    observedGapMs: observedGap(runs),
  };

  // Standing row override for this job.
  let override = null;
  let pausedBy = null;
  for (const row of standing) {
    if (!row || !row.heartbeatJob || !jobNamesMatch(row.heartbeatJob, job)) continue;
    if (!rowAppliesToAgent(row, agentName, registryNames)) continue;
    const st = String(row.standingStatus || row.standing_status || '').toLowerCase();
    if (st === 'inactive') { pausedBy = row; continue; }
    const parsed = parseCadence(row.cadence);
    if (parsed) { override = Object.assign({ taskId: row.taskId }, parsed); break; }
  }

  // Retired policy match.
  if (typeof matchRetired === 'function') {
    const m = matchRetired({ job }, { type: job, job, agent: agentName }, { jobs: policy.jobs || [], agents: [] });
    if (m && m.match) {
      out.state = 'retired';
      out.reason = m.reason || 'Retired job.';
      return out;
    }
  }
  if (pausedBy) {
    out.state = 'paused';
    out.reason = 'Standing task ' + (pausedBy.taskId || '') + ' is inactive.';
    return out;
  }
  if (onDemand) {
    out.state = 'on_demand';
    out.reason = 'The registry lists no routines for this agent, so nothing is due on a schedule.';
    return out;
  }
  if (runs.length < MIN_RUNS) {
    out.state = 'learning';
    out.reason = runs.length + ' run' + (runs.length === 1 ? '' : 's') + ' in ' + WINDOW_DAYS + ' days; needs ' + MIN_RUNS + '.';
    return out;
  }
  if (days.size < MIN_DAYS) {
    out.state = 'learning';
    out.reason = 'Runs fall on ' + days.size + ' day' + (days.size === 1 ? '' : 's') + '; needs ' + MIN_DAYS + ' different days.';
    return out;
  }

  // Weekday rhythm: no weekend runs, with a weekend between the first and last run.
  const hasWeekendRun = runs.some(r => isWeekendDow(etDow(r.ms)));
  const spansWeekend = weekendOverlapMs(runs[0].ms, last.ms) > 0;
  let weekdays = !hasWeekendRun && spansWeekend;
  let intervalMs;
  let source;
  if (override) {
    intervalMs = override.intervalMs;
    weekdays = override.weekdays;
    source = 'standing task ' + override.taskId + ' (' + override.label + ')';
  } else {
    const gaps = [];
    for (let i = 1; i < runs.length; i++) {
      let g = runs[i].ms - runs[i - 1].ms;
      if (dayPrecision) g = Math.round(g / DAY) * DAY;
      if (weekdays) g -= weekendOverlapMs(runs[i - 1].ms, runs[i].ms);
      if (g >= DEDUPE_MS) gaps.push(g);
    }
    if (gaps.length < MIN_RUNS - 1) {
      out.state = 'learning';
      out.reason = 'Too few distinct gaps to measure a rhythm.';
      return out;
    }
    intervalMs = median(gaps);
    source = 'median of ' + gaps.length + ' gaps over ' + WINDOW_DAYS + ' days';
    const p90 = percentile(gaps, 0.9);
    if (p90 > IRREGULAR_RATIO * intervalMs + GRACE_MS) {
      out.state = 'irregular';
      out.expectedIntervalMs = intervalMs;
      out.expectedCadence = humanInterval(intervalMs) + ' (uneven)';
      out.cadenceSource = 'heartbeats';
      out.reason = 'Runs are too uneven to call a rhythm (median ' + humanDuration(intervalMs) + ', longest gap ' + humanDuration(p90) + ').';
      return out;
    }
  }

  out.weekdays = !!weekdays;
  out.expectedIntervalMs = intervalMs;
  out.expectedCadence = (weekdays ? 'weekdays, ' : '') + humanInterval(intervalMs);
  out.cadenceSource = override ? 'standing' : 'heartbeats';
  const advance = (from, d) => (weekdays ? addBusinessMs(from, d) : from + d);
  const nextDue = advance(last.precision === 'day' ? last.ms : last.ms, intervalMs);
  const deadline = advance(lastEnd, FACTOR * intervalMs) + GRACE_MS;
  out.nextDue = { ms: nextDue, iso: new Date(nextDue).toISOString(), et: labelET(nextDue) };
  out.lateAfter = { ms: deadline, iso: new Date(deadline).toISOString(), et: labelET(deadline) };
  const recent = runs.slice(-6).map(r => ({ et: r.precision === 'day' ? dayLabelET(r.ms) + ' (date only)' : labelET(r.ms), iso: new Date(r.ms).toISOString(), file: r.file }));
  out.evidence = {
    method: source,
    runsInWindow: runs.length,
    runDays: days.size,
    lastRuns: recent,
    lateAfterRule: FACTOR + ' x ' + humanDuration(intervalMs) + (weekdays ? ' of weekday time' : '') + ' + ' + (GRACE_MS / MIN) + ' min after the last run',
    checkedAtET: labelET(now),
  };
  if (now > deadline) {
    out.state = 'late';
    out.lateByMs = now - deadline;
    out.reason = 'Last run ' + labelET(last.ms) + '. Expected ' + out.expectedCadence + '; late after ' + out.lateAfter.et + '.';
  } else {
    out.state = 'on_time';
    out.reason = now > nextDue ? 'Due ' + labelET(nextDue) + ', inside the grace window.' : 'Next run due ' + labelET(nextDue) + '.';
  }
  return out;
}

module.exports = {
  TZ, WINDOW_DAYS, MIN_RUNS, MIN_DAYS, FACTOR, GRACE_MS,
  buildCadence, parseCadence, cronInterval, parseAgentRoutines, agentRegistryState,
  parseHeartbeatDate, etWallToMs, labelET, weekendOverlapMs, addBusinessMs, isRenameOf, jobNamesMatch, median,
};
