'use strict';

const fs = require('fs');
const path = require('path');
const routineConfig = require('./routineConfig');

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
 *     a cadence (it graduates from "learning" to on_time, late or irregular).
 *     A single run in the window is a one-off session/task heartbeat: collapsed
 *     into the one_off bucket and never flagged. Other short series stay
 *     "learning" and are never flagged.
 *  4. Override: a Task Board standing row that names the job (heartbeat_job)
 *     and carries a cadence (daily, weekdays, weekly, monthly or a cron string)
 *     replaces the measured interval. A standing row that is inactive, or marked
 *     Paused, pauses the job. Routine Pauses.md is the other pause list: a row
 *     marked Paused pauses that job. A row marked Resumed with a time gets one
 *     full cadence interval of grace after that time.
 *  5. Weekdays: a declared weekday, daily, or cron schedule wins. Otherwise a
 *     job that skipped every weekend in the last 28 days, with runs on both
 *     sides of a weekend, keeps a weekday rhythm. The 14-day window still
 *     measures the interval. Saturdays and Sundays (America/New_York) do not
 *     count toward a weekday job's interval or its lateness. A daily job that
 *     ran on a weekend is not inferred as weekdays.
 *  6. Late: the last run is older than 2 x the expected interval plus a
 *     30 minute grace. The reason reads "No heartbeat since <time>". A missing
 *     heartbeat is not called stuck. Nothing else is ever flagged.
 *  7. Never flagged: agents that are not Active in the registry (retired or
 *     otherwise), Active agents whose registry card lists no routines
 *     (on-demand), jobs with a retired policy match, jobs currently marked
 *     Paused (Routine Pauses.md or a standing row), jobs inside the one-interval
 *     grace after a dated resume, jobs replaced by a renamed job of the same
 *     agent that ran later (including a same-slot rename within 60 minutes that
 *     shares a name word or a measured similar interval), and jobs whose runs
 *     are too uneven to call a rhythm.
 *
 * Nothing in this file names a particular agent or job. Everything comes from
 * the registry, the heartbeat series and the Task Board.
 */

const TZ = 'America/New_York';
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const WINDOW_DAYS = 14;
// Weekday inference looks further back than the interval window. A Mon-Fri
// stretch inside 14 days can miss the weekend that proves the job skips weekends.
const WEEKDAY_LOOKBACK_DAYS = 28;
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

/**
 * Time one heartbeat run (TASK-20261224-009).
 *
 * A minute-precision name is timed from its name, as before. A date-only name
 * (YYYY-MM-DD-job.md) used to be placed at 12:00 PM ET, so before noon it looked
 * like a future run and was dropped ("when.ms > now + 5 min"). A date-only name
 * is now timed from a timestamp written in its content (only when that timestamp
 * falls on the file's date and is not after the saved time), else from its saved
 * time (Brain updated_at, or the file mtime) when that falls on the file's date.
 * With neither, it keeps the noon placeholder but is never dropped as "future":
 * the file exists, so the run already happened, and it counts as of now.
 *
 * @param {string} date  named.date from splitClockPrefix
 * @param {object} hb    heartbeat entry ({ savedAt })
 * @param {string} [content] heartbeat markdown, when the caller has it
 * @param {number} now
 * @returns {{ ms:number, precision:'minute'|'day', timedFrom?:string }|null}
 */
function resolveHeartbeatWhen(date, hb, content, now) {
  const when = parseHeartbeatDate(date);
  if (!when || when.precision !== 'day') return when;
  const day = String(date || '').trim().slice(0, 10);
  let saved = hb && hb.savedAt != null ? Number(hb.savedAt) : NaN;
  if (!Number.isFinite(saved) || saved <= 0) saved = null;
  if (saved != null && saved > now + 5 * MIN) saved = null;
  const savedOnDay = saved != null && etDayKey(saved) === day;
  if (content && savedOnDay) {
    const c = contentTimeOnDay(content, day, saved);
    if (c != null) return { ms: c, precision: 'minute', timedFrom: 'content' };
  }
  if (savedOnDay) return { ms: saved, precision: 'minute', timedFrom: 'saved' };
  if (when.ms > now + 5 * MIN && day === etDayKey(now)) return { ms: now, precision: 'minute', timedFrom: 'seen' };
  return when;
}

/**
 * A run timestamp written in a date-only heartbeat: frontmatter
 * (timestamp/time/date/run_at/ran_at) or a "YYYY-MM-DD H:MM AM ET" / "YYYY-MM-DD HH:MM"
 * stamp in the first lines. Must be on the file's date and no later than the
 * saved time plus 5 minutes (a later stamp is a plan or a typo, not the run).
 */
function contentTimeOnDay(content, day, saved) {
  const text = String(content || '').slice(0, 1500);
  const cands = [];
  if (text.startsWith('---')) {
    const end = text.indexOf('\n---', 3);
    if (end !== -1) {
      for (const line of text.slice(3, end).split('\n')) {
        const m = line.match(/^\s*(timestamp|time|date|run_at|ran_at|datetime)\s*:\s*(.+?)\s*$/i);
        if (m) cands.push(m[2].replace(/^["']|["']$/g, ''));
      }
    }
  }
  const re = /(\d{4}-\d{2}-\d{2})[ T]+(\d{1,2}):(\d{2})(?::\d{2})?\s*([AaPp])?\.?[Mm]?\.?/g;
  let m;
  while ((m = re.exec(text))) {
    let h = +m[2];
    const mer = (m[4] || '').toLowerCase();
    if (mer === 'p' && h < 12) h += 12;
    if (mer === 'a' && h === 12) h = 0;
    if (h > 23 || +m[3] > 59) continue;
    cands.push(m[1] + 'T' + String(h).padStart(2, '0') + ':' + m[3]);
  }
  for (const c of cands) {
    const iso = c.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::\d{2})?(Z|[+-]\d{2}:?\d{2})?$/);
    let ms = null;
    let cday = null;
    if (iso && iso[4]) {
      const t = Date.parse(c);
      if (!Number.isNaN(t)) { ms = t; cday = etDayKey(t); }
    } else {
      const w = parseHeartbeatDate(iso ? iso[1] + 'T' + iso[2] + ':' + iso[3] : c);
      if (w && w.precision === 'minute') { ms = w.ms; cday = iso ? iso[1] : null; }
    }
    if (ms == null || cday !== day) continue;
    if (saved != null && ms > saved + 5 * MIN) continue;
    return ms;
  }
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
/**
 * Approved schedules that heartbeats alone cannot see yet. A routine that ran
 * on weekends before its schedule changed still has those weekend runs in the
 * 28-day lookback, so weekday inference stays wrong until a new weekend passes.
 * A Task Board standing cadence still wins over this file.
 */
function loadDeclaredSchedules(file) {
  const target = file || path.join(__dirname, '..', 'config', 'routine-schedules.json');
  try {
    const raw = JSON.parse(fs.readFileSync(target, 'utf8'));
    return Array.isArray(raw.schedules) ? raw.schedules : [];
  } catch {
    return [];
  }
}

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

// Same-slot rename / successor window. Matches the standing cadence spec (60 min).
const SAME_SLOT_MS = 60 * MIN;
const CADENCE_NAME_WORDS = new Set(['daily', 'weekly', 'monthly']);

/**
 * A late-looking job is replaced when the same agent has another job that
 *  - has runs after the old job's last run, and
 *  - either carries a renamed version of the old name, or first appeared after
 *    the old job's last run, runs within 60 minutes of the same time of day, and
 *    either shares a meaningful name word or has a measured similar interval.
 */
function sameDailySlot(a, b) {
  return !!(a && b && a.minuteOnly && b.minuteOnly && a.todMs != null && b.todMs != null
    && Math.abs(a.todMs - b.todMs) <= SAME_SLOT_MS);
}

/** True when the only difference is a leading daily/weekly/monthly word. */
function cadencePrefixRename(a, b) {
  const na = normName(a);
  const nb = normName(b);
  if (!na || !nb || na === nb) return false;
  const sa = stripPrefix(na);
  const sb = stripPrefix(nb);
  if (!sa || sa !== sb) return false;
  return sa !== na || sb !== nb;
}

/** Name words that can link two jobs (drop cadence prefixes and 1-char tokens). */
function meaningfulTokens(s) {
  return nameTokens(s).filter(t => t.length > 1 && !CADENCE_NAME_WORDS.has(t));
}

/** Enough runs to treat a job's observed gap as a measured rhythm. */
function hasMeasuredInterval(o) {
  return !!(o && o.runs14d >= MIN_RUNS && o.runDays14d >= MIN_DAYS && o.observedGapMs != null);
}

function findSuccessor(old, others) {
  const candidates = others.filter(o => o !== old && o.state !== 'late' && o.state !== 'retired' && o.state !== 'paused' && o.state !== 'resumed' && o.lastRunMs > old.lastRunMs);
  // A renamed version of the same name is the strongest evidence, so it is checked first.
  // "daily 3 ways" replaced by "3 ways" in the same daily slot is a rename.
  const renamed = candidates.find(o => isRenameOf(old.job, o.job));
  if (renamed) return { job: renamed, how: sameDailySlot(old, renamed) ? 'renamed, same daily slot' : 'renamed' };
  const prefixed = candidates.find(o => cadencePrefixRename(old.job, o.job) && sameDailySlot(old, o));
  if (prefixed) return { job: prefixed, how: 'renamed, same daily slot' };
  const oldGap = old.expectedIntervalMs != null ? old.expectedIntervalMs : old.observedGapMs;
  const oldTokens = new Set(meaningfulTokens(old.job));
  const slot = [];
  for (const o of candidates) {
    if (!(old.minuteOnly && o.minuteOnly && o.firstRunMs > old.lastRunMs && old.todMs != null && o.todMs != null)) continue;
    const apart = Math.abs(old.todMs - o.todMs);
    if (apart > SAME_SLOT_MS) continue;
    const shared = meaningfulTokens(o.job).filter(t => oldTokens.has(t)).length;
    // Same-slot fallback: share a real name word, or a measured interval similar to the old job.
    // A single-run / unmeasured successor with no shared word must not hide a real miss.
    const similar = hasMeasuredInterval(o) && oldGap != null
      && o.observedGapMs >= oldGap / 2 && o.observedGapMs <= oldGap * 2;
    if (shared > 0 || similar) slot.push({ o, shared, apart });
  }
  // Best match: most words in common with the old name, then the closest time of day.
  slot.sort((a, b) => b.shared - a.shared || a.apart - b.apart);
  return slot.length ? { job: slot[0].o, how: 'same time slot' } : null;
}

// ---------------------------------------------------------------------------
// Routine Pauses.md — only rows that say Paused, Resumed or Ended become records.
// ---------------------------------------------------------------------------

const PAUSE_HEADINGS = /^(routine pauses|pauses|notes|log|current|overview|how|rules|standing|resumed|paused|ended)$/i;
const MONTH_NUM = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

function readPauseMark(text) {
  const s = String(text || '');
  const marks = [
    ['ended', s.search(/\bended\b/i)],
    ['resumed', s.search(/\bresumed\b/i)],
    ['paused', s.search(/\bpaused\b/i)],
  ].filter(([, at]) => at !== -1);
  if (!marks.length) return null;
  marks.sort((a, b) => b[1] - a[1]);
  return marks[0][0];
}

function applyAmPm(h, mer) {
  if (!mer) return h;
  if (/p/i.test(mer) && h < 12) return h + 12;
  if (/a/i.test(mer) && h === 12) return 0;
  return h;
}

/** Epoch ms for a resume date written by a person, or null when there is no date. */
function parsePauseWhen(text, now) {
  const s = String(text || '');
  const clock = now != null ? now : Date.now();
  let m = s.match(/\b(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/);
  if (m) return etWallToMs(+m[1], +m[2], +m[3], +m[4], +m[5], +(m[6] || 0));
  m = s.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
  if (m) return etWallToMs(+m[1], +m[2], +m[3], 0, 0, 0);
  m = s.match(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?(?:[ T]+(\d{1,2}):(\d{2})(?:\s*([AaPp][Mm]))?)?/);
  if (m) {
    const p = etParts(clock);
    let y = m[3] != null ? +m[3] : p.year;
    if (y < 100) y += 2000;
    const h = m[4] != null ? applyAmPm(+m[4], m[6]) : 0;
    const mi = m[5] != null ? +m[5] : 0;
    let ms = etWallToMs(y, +m[1], +m[2], h, mi, 0);
    if (m[3] == null && ms > clock + 30 * DAY) ms = etWallToMs(y - 1, +m[1], +m[2], h, mi, 0);
    return ms;
  }
  m = s.match(/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+(\d{1,2})(?:,?\s+(\d{4}))?(?:[ T]+(\d{1,2}):(\d{2})(?:\s*([AaPp][Mm]))?)?/i);
  if (m) {
    const mo = MONTH_NUM[m[1].slice(0, 3).toLowerCase()];
    const p = etParts(clock);
    const y = m[3] != null ? +m[3] : p.year;
    const h = m[4] != null ? applyAmPm(+m[4], m[6]) : 0;
    const mi = m[5] != null ? +m[5] : 0;
    let ms = etWallToMs(y, mo, +m[2], h, mi, 0);
    if (m[3] == null && ms > clock + 30 * DAY) ms = etWallToMs(y - 1, mo, +m[2], h, mi, 0);
    return ms;
  }
  return null;
}

/**
 * Parse a hold end written after "until": "1/2 6:14 AM ET", "2027-01-02 6:14 AM",
 * "Jan 2, 2027". A date with no time lasts through that ET day. A missing year
 * uses the current year, then rolls forward when that date is more than 30 days
 * past (so "1/2" written in December means next January). Returns null when no
 * date or time is present.
 */
function parseHoldWhen(text, now) {
  const s = String(text || '').trim();
  if (!s) return null;
  const clock = now != null ? now : Date.now();
  const finish = (y, mo, d, h, mi, sec, yearGiven) => {
    let ms = etWallToMs(y, mo, d, h, mi, sec);
    if (!yearGiven) ms = inferHoldYear(ms, y, mo, d, h, mi, sec, clock);
    return ms;
  };
  let m = s.match(/\b(\d{4})-(\d{2})-(\d{2})(?:[T ]+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AaPp][Mm])?)?/);
  if (m) {
    const hasTime = m[4] != null;
    return finish(+m[1], +m[2], +m[3], hasTime ? applyAmPm(+m[4], m[7]) : 23, hasTime ? +m[5] : 59, hasTime ? +(m[6] || 0) : 59, true);
  }
  m = s.match(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?(?:\s+(\d{1,2}):(\d{2})(?:\s*([AaPp][Mm]))?)?/);
  if (m) {
    const p = etParts(clock);
    let y = m[3] != null ? +m[3] : p.year;
    if (y < 100) y += 2000;
    const hasTime = m[4] != null;
    return finish(y, +m[1], +m[2], hasTime ? applyAmPm(+m[4], m[6]) : 23, hasTime ? +m[5] : 59, hasTime ? 0 : 59, m[3] != null);
  }
  m = s.match(/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+(\d{1,2})(?:,?\s+(\d{4}))?(?:\s+(\d{1,2}):(\d{2})(?:\s*([AaPp][Mm]))?)?/i);
  if (m) {
    const mo = MONTH_NUM[m[1].slice(0, 3).toLowerCase()];
    const p = etParts(clock);
    const y = m[3] != null ? +m[3] : p.year;
    const hasTime = m[4] != null;
    return finish(y, mo, +m[2], hasTime ? applyAmPm(+m[4], m[6]) : 23, hasTime ? +m[5] : 59, hasTime ? 0 : 59, m[3] != null);
  }
  return null;
}

function inferHoldYear(ms, y, mo, d, h, mi, sec, clock) {
  // ponytail: 30-day window matches parsePauseWhen. A hold written more than
  // 30 days after its own end, with no year, stays in the past and does not hide a flag.
  if (ms < clock - 30 * DAY) {
    const next = etWallToMs(y + 1, mo, d, h, mi, sec);
    if (next >= clock - DAY) return next;
  }
  if (ms > clock + 30 * DAY) {
    const prev = etWallToMs(y - 1, mo, d, h, mi, sec);
    if (prev > clock - 30 * DAY) return prev;
  }
  return ms;
}

/** Frontmatter, heading, and first paragraph only, so a mention of another
 * routine's hold does not pause this one. */
function holdScanText(content) {
  const text = String(content || '');
  const parts = [];
  let body = text;
  if (text.startsWith('---')) {
    const end = text.indexOf('\n---', 3);
    if (end !== -1) {
      const block = text.slice(3, end);
      for (const line of block.split('\n')) {
        const m = line.match(/^(status|output_summary|note|paused_until|hold_until|hold)\s*:\s*(.*)$/i);
        if (!m) continue;
        const key = m[1].toLowerCase();
        const val = m[2].replace(/^["'\s]+|["'\s]+$/g, '');
        if (key === 'paused_until' || key === 'hold_until') parts.push('paused until ' + val);
        else parts.push(val);
      }
      body = text.slice(end + 4);
    }
  }
  const heading = body.match(/^#\s+(.+)$/m);
  if (heading) parts.push(heading[1]);
  let rest = body.replace(/^\s+/, '');
  if (/^#\s+/.test(rest)) rest = rest.replace(/^#[^\n]*\n+/, '');
  const para = rest.split(/\n\s*\n/)[0] || '';
  parts.push(para.slice(0, 500));
  return parts.join('\n');
}

/**
 * Latest hold marker in a heartbeat: "usage hold until …" or "paused until …".
 * Returns { untilMs, untilText } even when untilMs is null (no date). Null when
 * the heartbeat has no such marker. Negated markers ("not paused until") are ignored.
 * Only the heartbeat's own status, heading and first paragraph are read.
 */
function parseHeartbeatHold(content, now) {
  const text = holdScanText(content);
  const re = /\b(?:(?:usage|deliberate)\s+)?(?:on\s+)?hold\s+until\b|\bpaused\s+until\b/ig;
  let m;
  let found = null;
  while ((m = re.exec(text)) !== null) {
    const lineStart = text.lastIndexOf('\n', m.index) + 1;
    const before = text.slice(lineStart, m.index);
    if (/\b(?:not|no longer|never|without)\b[^.\n]{0,40}$/i.test(before)) continue;
    const untilText = text.slice(m.index + m[0].length).split('\n')[0].replace(/^[:\s]+/, '').trim();
    found = { untilText, untilMs: parseHoldWhen(untilText, now) };
  }
  return found;
}

/** Active hold: a parseable future end, plus the normal 30 minute grace. */
function activeHeartbeatHold(content, now) {
  const parsed = parseHeartbeatHold(content, now);
  if (!parsed || parsed.untilMs == null) return null;
  const clock = now != null ? now : Date.now();
  if (clock > parsed.untilMs + GRACE_MS) return null;
  return {
    untilMs: parsed.untilMs,
    graceUntilMs: parsed.untilMs + GRACE_MS,
    reason: 'Paused until ' + labelET(parsed.untilMs) + '.',
  };
}

function cleanCell(s) {
  return String(s || '').replace(/\*\*/g, '').replace(/\[(.+?)\]\([^)]*\)/g, '$1').trim();
}

function looksLikeJob(name) {
  const s = cleanCell(name);
  if (!s || s.length > 80) return false;
  if (/^[\s\-–—|]+$/.test(s)) return false;
  const words = s.split(/\s+/);
  if (words.length > 6) return false;
  if (/[.!?]$/.test(s)) return false;
  return true;
}

function splitAgentJob(names, agentFromHeading) {
  let agent = agentFromHeading || '';
  const jobText = cleanCell(names);
  const paren = jobText.match(/^(.*?)\s*\(([^)]+)\)\s*$/);
  if (paren && looksLikeJob(paren[1])) {
    return { agent: agent || paren[2].trim(), job: paren[1].trim() };
  }
  const parts = jobText.split(/\s*(?:—|–|\||\/)\s*/).map(x => x.trim()).filter(Boolean);
  if (parts.length >= 2 && looksLikeJob(parts.slice(1).join(' '))) {
    return { agent: parts[0], job: parts.slice(1).join(' ') };
  }
  if (!looksLikeJob(jobText)) return null;
  return { agent, job: jobText };
}

function pauseHeaderMap(cells) {
  const norm = cells.map(c => cleanCell(c).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim());
  const find = (...words) => norm.findIndex(c => words.some(w => c === w || c.startsWith(w + ' ')));
  const map = {
    agent: find('agent', 'owner', 'who'),
    job: find('job', 'routine', 'heartbeat', 'name'),
    status: find('status', 'state', 'mark'),
    when: find('since', 'date', 'when', 'timestamp', 'time'),
  };
  if (map.job < 0 || map.status < 0) return null;
  return map;
}

/**
 * Rows from Routine Pauses.md. A row is kept only when its status says Paused,
 * Resumed or Ended. Prose and sentences are ignored, so a job that is not listed
 * never becomes a pause record.
 * @returns {{ agent: string, job: string, status: 'paused'|'resumed'|'ended', atMs: number|null }[]}
 */
function parseRoutinePauses(text, now) {
  const rows = [];
  const lines = String(text || '').split('\n');
  let agentFromHeading = '';
  let header = null;
  const push = (rec) => {
    if (!rec || !looksLikeJob(rec.job) || (rec.status !== 'paused' && rec.status !== 'resumed' && rec.status !== 'ended')) return;
    rows.push({
      agent: cleanCell(rec.agent || ''),
      job: cleanCell(rec.job),
      status: rec.status,
      atMs: rec.atMs != null ? rec.atMs : null,
    });
  };
  for (const line of lines) {
    const heading = line.match(/^#{1,3}\s+(.+?)\s*$/);
    if (heading) {
      header = null;
      const name = heading[1].replace(/\*\*/g, '').replace(/^agent\s*:\s*/i, '').trim();
      agentFromHeading = PAUSE_HEADINGS.test(name) ? '' : name;
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('|')) {
      if (/^\|[\s\-:|]+\|$/.test(trimmed)) continue;
      const cells = trimmed.replace(/^\|/, '').replace(/\|$/, '').split('|').map(cleanCell);
      if (!header) {
        header = pauseHeaderMap(cells);
        continue;
      }
      const statusText = cells[header.status] || '';
      const mark = readPauseMark(statusText);
      if (!mark) continue;
      const job = cells[header.job] || '';
      const agent = (header.agent >= 0 ? cells[header.agent] : '') || agentFromHeading;
      const whenText = statusText + ' ' + (header.when >= 0 ? (cells[header.when] || '') : '');
      push({ agent, job, status: mark, atMs: parsePauseWhen(whenText, now) });
      continue;
    }
    header = null;
    if (!/^\s*[-*]\s+/.test(line)) continue;
    const body = line.replace(/^\s*[-*]\s+/, '').trim();
    const bullet = body.match(/^(.*)\s(?:—|–|\|)\s*((?:paused|resumed|ended)\b.*)$/i)
      || body.match(/^(.*):\s*((?:paused|resumed|ended)\b.*)$/i);
    if (!bullet) continue;
    const mark = readPauseMark(bullet[2]);
    if (!mark) continue;
    const who = splitAgentJob(bullet[1], agentFromHeading);
    if (!who) continue;
    push({ agent: who.agent, job: who.job, status: mark, atMs: parsePauseWhen(bullet[2], now) });
  }
  return rows;
}

function routineEntryFor(job, agentName, entries, registryNames, aliasIdx) {
  let hit = null;
  for (const e of entries || []) {
    if (!e) continue;
    const matched = jobNamesMatch(e.job, job)
      || (aliasIdx && routineConfig.jobOrAliasMatch(agentName, e.job, job, aliasIdx));
    if (!matched) continue;
    if (e.agent && !rowAppliesToAgent({ agent: e.agent }, agentName, registryNames)) continue;
    hit = e;
  }
  return hit;
}

function standingRowPauses(row) {
  if (!row) return false;
  const st = String(row.standingStatus || row.standing_status || '').toLowerCase();
  if (st === 'inactive' || st === 'paused') return true;
  if (row.pauseMark) return true;
  const title = String(row.title || '');
  return /\bpaused\b/i.test(title) && !/\bresumed\b/i.test(title);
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
    const onDemand = !extra.length && NO_ROUTINES_RE.test(clean);
    const items = extra.length ? extra : (clean ? clean.split(/;\s*/) : []);
    out[name] = {
      text: clean.slice(0, 300),
      onDemand,
      entries: onDemand ? [] : items.map(routineEntryFromItem).filter(Boolean),
    };
  }
  return out;
}

const CADENCE_WORDS = ['daily', 'weekly', 'monthly'];
const ROUTINE_STOP_WORDS = new Set(['daily', 'weekly', 'monthly', 'routine', 'loop', 'loops', 'the', 'and', 'for', 'to', 'of', 'a', 'check']);

/** Words of a name, lowercased, with punctuation and markdown removed. */
function routineWords(s) {
  return String(s || '')
    .replace(/\[\[([^\]|]*\|)?([^\]]*)\]\]/g, ' $2 ')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
}

/**
 * One registry routine line -> { name, words, slugs, suspended }.
 * The name is the text before the first comma, parenthesis or spaced dash.
 * Backticked slugs and "routine <slug>" mentions are kept as exact ids.
 */
function routineEntryFromItem(item) {
  const raw = String(item || '').trim();
  if (!raw) return null;
  const slugs = [];
  for (const m of raw.matchAll(/`([a-z0-9][a-z0-9-]*)`/gi)) slugs.push(normName(m[1]));
  for (const m of raw.matchAll(/\broutine\s+([a-z0-9]+(?:-[a-z0-9]+)+)/gi)) slugs.push(normName(m[1]));
  const plain = raw
    .replace(/\[\[([^\]|]*\|)?([^\]]*)\]\]/g, '$2')
    .replace(/[*_`]/g, '');
  const name = plain.split(/,|\(|\s(?:—|–|-)\s|\.\s/)[0].trim();
  const words = routineWords(name);
  if (!words.length && !slugs.length) return null;
  const cron = plain.match(/\b(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\b/);
  let schedule = null;
  if (/\bweekdays?\b/i.test(plain)) schedule = 'weekdays';
  else if (cron && parseCadence(cron[1])) schedule = cron[1];
  else if (/\bevery day\b|\bdaily\b/i.test(plain)) schedule = 'daily';
  return { name, words, slugs, suspended: /\b(suspended|retired|decommissioned)\b/i.test(raw), schedule, raw: plain };
}

/**
 * True when a heartbeat job is a routine listed on the agent's registry card.
 * Exact: same words as the routine name (ignoring a leading daily/weekly/monthly),
 * or the job is a slug named on the line. Close: every meaningful word of the
 * shorter name appears in the longer one, and they share at least two
 * meaningful words ("itu monitor" is "UN/ITU AI framework monitor").
 */
function registryRoutineFor(job, entries) {
  const jn = normName(job);
  if (!jn) return null;
  const jw = routineWords(stripPrefix(jn));
  const jMean = jw.filter(w => !ROUTINE_STOP_WORDS.has(w));
  for (const e of entries || []) {
    if (!e || e.suspended) continue;
    if (e.slugs.includes(jn)) return e;
    const ew = e.words[0] && /^(daily|weekly|monthly)$/.test(e.words[0]) ? e.words.slice(1) : e.words;
    if (ew.length && ew.join(' ') === jw.join(' ')) return e;
    const eMean = ew.filter(w => !ROUTINE_STOP_WORDS.has(w));
    // A different rhythm word (daily vs weekly vs monthly) means a different routine.
    const jCad = CADENCE_WORDS.find(w => routineWords(jn).includes(w));
    const eCad = CADENCE_WORDS.find(w => e.words.includes(w));
    if (jCad && eCad && jCad !== eCad) continue;
    if (jMean.length < 2 || eMean.length < 2) continue;
    const [short, long] = jMean.length <= eMean.length ? [jMean, eMean] : [eMean, jMean];
    if (short.every(w => long.includes(w))) return e;
  }
  return null;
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
 * @param {object[]} input.standing          Task Board standing rows { taskId, cadence, heartbeatJob, standingStatus, agent, title, pauseMark }
 * @param {string}   input.routinePausesText Routine Pauses.md markdown
 * @param {object[]} input.routinePauses     parsed pause rows, when already read
 * @param {string}   input.routineAliasesText Routine Aliases.md markdown
 * @param {string}   input.quietStopsText    Routine Quiet Stops.md markdown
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
  const routinePauses = Array.isArray(input.routinePauses)
    ? input.routinePauses
    : parseRoutinePauses(input.routinePausesText || '', now);
  const aliasRows = Array.isArray(input.routineAliases)
    ? input.routineAliases
    : routineConfig.parseRoutineAliases(input.routineAliasesText || '');
  const aliasIdx = routineConfig.aliasIndex(aliasRows);
  const quietStops = Array.isArray(input.quietStops)
    ? input.quietStops
    : routineConfig.parseQuietStops(input.quietStopsText || '');
  const routines = parseAgentRoutines(input.registryText || '');
  const declaredSchedules = Array.isArray(input.declaredSchedules) ? input.declaredSchedules : loadDeclaredSchedules();
  // Optional docPath -> markdown, used only to time date-only heartbeat names.
  const contents = input.contents instanceof Map ? input.contents
    : (input.contents && typeof input.contents === 'object' ? new Map(Object.entries(input.contents)) : null);
  const policy = input.retiredPolicy || { jobs: [], agents: [] };
  const windowStart = now - WINDOW_DAYS * DAY;
  const lookbackStart = now - WEEKDAY_LOOKBACK_DAYS * DAY;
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
    const lookback = new Map();
    for (const hb of entries) {
      const named = splitClockPrefix(hb);
      const job = routineConfig.canonicalJob(name, named.job, aliasIdx);
      // A leftover clock ("0910" or "0910 sweep") is not a job. A real name
      // that starts with a digit, such as "3 ways", is.
      if (GENERIC_JOBS.has(job) || isClockLeftover(job)) continue;
      if (hb.savedAt != null && Number(hb.savedAt) > now + 5 * MIN) continue;
      const when = resolveHeartbeatWhen(named.date, hb, contents ? contents.get(hb.docPath) : null, now);
      if (!when || when.ms > now + 5 * MIN || when.ms < lookbackStart) continue;
      const run = { ms: when.ms, precision: when.precision, file: hb.filename || '', docPath: hb.docPath || '' };
      if (!lookback.has(job)) lookback.set(job, []);
      lookback.get(job).push(run);
      if (when.ms < windowStart) continue;
      if (!groups.has(job)) groups.set(job, []);
      groups.get(job).push(run);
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
        job, raw, history: lookback.get(job) || raw, onDemand, now, standing, policy, matchRetired: input.matchRetired, agentName: name, registryNames,
        routinePauses,
        registryRoutines: card && !card.onDemand ? card.entries : [],
        declaredSchedules,
        aliasIdx,
        quietStops,
        contents,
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

  const jobCounts = { late: 0, on_time: 0, learning: 0, one_off: 0, on_demand: 0, retired: 0, paused: 0, resumed: 0, ended: 0, superseded: 0, irregular: 0 };
  const agentCounts = { active: 0, on_demand: 0, retired: 0, inactive: 0 };
  const flags = [];
  const paused = [];
  for (const a of agents) {
    if (a.state in agentCounts) agentCounts[a.state] += 1;
    for (const j of a.jobs) {
      if (j.state in jobCounts) jobCounts[j.state] += 1;
      if (j.state === 'late') flags.push({ agent: a.name, job: j.job, lateByMs: j.lateByMs, lastRun: j.lastRun, nextDue: j.nextDue, lateAfter: j.lateAfter, expectedCadence: j.expectedCadence, reason: j.reason, evidence: j.evidence });
      if (j.state === 'paused' || j.state === 'resumed' || j.state === 'ended') {
        paused.push({
          agent: a.name,
          job: j.job,
          state: j.state,
          reason: j.reason,
          source: j.pauseSource || null,
          since: j.pauseSince || null,
          graceUntil: j.graceUntil || null,
          lastRun: j.lastRun,
        });
      }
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
        'A job listed as Paused or Ended in Routine Pauses, or a standing row marked Paused or inactive, is paused or ended and is not flagged.',
        'A latest heartbeat that says the routine is on hold or paused until a date or time is paused until that time plus the 30 minute grace. A hold with no end time, or an end already past, does not hide a late flag.',
        'A Routine Pauses row marked Resumed with a time gets one cadence interval of grace after that time before it can be late.',
        'Heartbeats listed as aliases of one routine in Routine Aliases.md are one job. One silent alias never flags that routine by itself.',
        'A quiet-stop routine declared in Routine Quiet Stops.md may stay silent up to its finite bound. Past that bound it is late.',
        'A job is late only when its last run is older than ' + FACTOR + ' x the interval plus ' + (GRACE_MS / MIN) + ' minutes, for an Active agent.',
        'A declared weekday or cron schedule wins, including a schedule in config/routine-schedules.json. Otherwise a job that skipped every weekend in the last ' + WEEKDAY_LOOKBACK_DAYS + ' days, with runs on both sides of a weekend, keeps a weekday rhythm. Weekend silence alone does not make that job late.',
        'A renamed job running in the same daily slot supersedes the old name, so the old name is not flagged.',
        'Default /api/swarm/cadence is a slim payload (no per-job evidence). Pass detail=1 for full evidence and timestamps.',
      ],
    },
    summary: { flagged: flags.length, jobs: jobCounts, agents: Object.assign({ total: agents.length }, agentCounts) },
    flags,
    paused,
    agents,
  };
}

const STATE_RANK = { late: 0, on_time: 1, resumed: 2, irregular: 3, paused: 4, ended: 4, superseded: 5, retired: 6, on_demand: 7, one_off: 8, learning: 9 };

/** A bare clock or an unstripped HHMM prefix, not a job name like "3 ways". */
function isClockLeftover(job) {
  if (/^\d+$/.test(job)) return true;
  return /^\d{4}(?:\s|$)/.test(job) && +job.slice(0, 2) < 24 && +job.slice(2, 4) < 60;
}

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

function dedupeRuns(raw) {
  raw = (raw || []).slice().sort((a, b) => a.ms - b.ms);
  const runs = [];
  for (const r of raw) {
    if (runs.length && r.ms - runs[runs.length - 1].ms < DEDUPE_MS) { runs[runs.length - 1] = r; continue; }
    runs.push(r);
  }
  return runs;
}

function skippedWeekends(runs) {
  if (!runs || runs.length < 2) return false;
  if (runs.some(r => isWeekendDow(etDow(r.ms)))) return false;
  return weekendOverlapMs(runs[0].ms, runs[runs.length - 1].ms) > 0;
}

// ---------------------------------------------------------------------------
// Daily active window (TASK-20261224-009)
// ---------------------------------------------------------------------------
//
// A job that repeats through the day but stops overnight (for example every
// hour from about 8:30 AM to 9:30 PM) is not late at 12:02 AM. Its quiet hours
// are learned from its own runs: on days with several runs, the quiet stretch
// starts after the day's last run and ends at the next run day's first run.
// Only the time inside the active window counts toward lateness, so a real miss
// inside the window still flags once enough active time has passed.

const ACTIVE_MIN_RUNS_PER_DAY = 3;
const ACTIVE_MIN_DAYS = 2;
const ACTIVE_EDGE_SLACK_MIN = 60;
const ACTIVE_MIN_QUIET_MIN = 4 * 60;

function minuteOfDayET(ms) {
  const p = etParts(ms);
  return p.hour * 60 + p.minute;
}

function clockLabel(min) {
  const m = ((Math.round(min) % 1440) + 1440) % 1440;
  const h = Math.floor(m / 60);
  const mm = String(m % 60).padStart(2, '0');
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return h12 + ':' + mm + ' ' + (h < 12 ? 'AM' : 'PM');
}

/**
 * Learn a job's daily active window from minute-precision runs.
 * Returns { startMin, endMin, label } or null. startMin/endMin are minutes
 * after ET midnight; the quiet stretch is [endMin, 24h + startMin) and crosses midnight.
 */
function inferActiveWindow(runs, intervalMs) {
  if (!intervalMs || intervalMs > 6 * HOUR) return null;
  const sorted = (runs || []).filter(r => r.precision !== 'day').slice().sort((a, b) => a.ms - b.ms);
  const byDay = new Map();
  for (const r of sorted) {
    const k = etDayKey(r.ms);
    byDay.set(k, (byDay.get(k) || 0) + 1);
  }
  const multiDays = [...byDay.values()].filter(n => n >= ACTIVE_MIN_RUNS_PER_DAY).length;
  if (multiDays < ACTIVE_MIN_DAYS) return null;
  // Overnight rests: consecutive runs on different ET days, at least 4 h apart.
  const eveningEnds = [];
  const morningStarts = [];
  for (let i = 1; i < sorted.length; i++) {
    const a = sorted[i - 1];
    const b = sorted[i];
    if (etDayKey(a.ms) === etDayKey(b.ms)) continue;
    if (b.ms - a.ms < ACTIVE_MIN_QUIET_MIN * MIN) continue;
    eveningEnds.push(minuteOfDayET(a.ms));
    morningStarts.push(minuteOfDayET(b.ms));
  }
  if (eveningEnds.length < ACTIVE_MIN_DAYS) return null;
  const endMin = Math.min(1439, Math.round(median(eveningEnds)) + ACTIVE_EDGE_SLACK_MIN);
  const startMin = Math.max(0, Math.round(median(morningStarts)) - ACTIVE_EDGE_SLACK_MIN);
  // The quiet stretch must cross midnight and be long enough to matter, and the
  // evening edge must come after the morning edge on the clock.
  const quiet = (1440 - endMin) + startMin;
  if (startMin >= endMin || quiet < ACTIVE_MIN_QUIET_MIN) return null;
  // A job that also runs inside the quiet stretch (overnight runs on 2+ days)
  // has no quiet hours.
  const nightDays = new Set();
  for (const r of sorted) {
    const m = minuteOfDayET(r.ms);
    if (m >= endMin + 30 || m < startMin - 30) nightDays.add(etDayKey(r.ms));
  }
  if (nightDays.size >= 2) return null;
  return { startMin, endMin, label: clockLabel(startMin) + ' to ' + clockLabel(endMin) + ' ET' };
}

/** Milliseconds between a and b that fall inside the daily active window (weekends skipped for weekday jobs). */
function activeMsBetween(a, b, win, weekdays) {
  if (b <= a) return 0;
  let total = 0;
  let dayStart = etStartOfDay(a);
  let guard = 0;
  while (dayStart < b && guard++ < 400) {
    const next = etNextDay(dayStart);
    const p = etParts(dayStart + 12 * HOUR);
    const dow = etDow(dayStart + 12 * HOUR);
    if (!(weekdays && isWeekendDow(dow))) {
      const ws = etWallToMs(p.year, p.month, p.day, 0, win.startMin, 0);
      const we = etWallToMs(p.year, p.month, p.day, 0, win.endMin, 0);
      const lo = Math.max(a, ws);
      const hi = Math.min(b, we);
      if (hi > lo) total += hi - lo;
    }
    dayStart = next;
  }
  return total;
}

/** The moment when dur ms of active-window time have passed after from. */
function addActiveMs(from, dur, win, weekdays) {
  let t = from;
  let left = dur;
  let guard = 0;
  while (guard++ < 800) {
    const dayStart = etStartOfDay(t);
    const next = etNextDay(dayStart);
    const p = etParts(dayStart + 12 * HOUR);
    const dow = etDow(dayStart + 12 * HOUR);
    const ws = etWallToMs(p.year, p.month, p.day, 0, win.startMin, 0);
    const we = etWallToMs(p.year, p.month, p.day, 0, win.endMin, 0);
    if (weekdays && isWeekendDow(dow)) { t = next; continue; }
    if (t < ws) t = ws;
    if (t >= we) { t = next; continue; }
    const avail = we - t;
    if (left <= avail) return t + left;
    left -= avail;
    t = next;
  }
  return t;
}

// ---------------------------------------------------------------------------
// Daily -> weekdays-only schedule change (TASK-20261227-007, OverClaw Day 19)
// ---------------------------------------------------------------------------
//
// A routine that ran daily (weekends included) and then moved to weekdays only
// still has its old weekend runs in the 28-day lookback, so the plain weekday
// inference ("skipped every weekend") stays false and the routine is called
// late on the first weekend after the change.
//
// Change point: the last weekend run. Everything after it is the recent
// segment. The recent segment shows a weekday-only schedule when:
//   - it has no weekend runs,
//   - it has runs on at least 4 different weekdays, and
//   - at least one full weekend (Saturday and Sunday, America/New_York) lies
//     between the change point and now with zero runs. A weekend counts once
//     its Saturday has started.
// Older daily runs before the change point are then left out of the interval.
// A declared schedule (standing row, config, registry) still wins.

const CHANGE_MIN_WEEKDAY_DAYS = 4;

/** Start (Saturday 00:00 ET) of the weekend on or before ms. */
function weekendStartOnOrBefore(ms) {
  let day = etStartOfDay(ms);
  for (let guard = 0; guard < 8; guard++) {
    if (etDow(day + 12 * HOUR) === 6) return day;
    day = etStartOfDay(day - 12 * HOUR);
  }
  return day;
}

function addDaysET(dayStart, n) {
  let d = dayStart;
  for (let i = 0; i < n; i++) d = etNextDay(d);
  return d;
}

/**
 * Detect a daily -> weekdays-only change in a job's lookback runs.
 * Returns { changeMs, since, skippedWeekends } or null.
 */
function detectWeekdayChange(historyRuns, now) {
  const runs = dedupeRuns(historyRuns).filter(r => r.ms <= now + 5 * MIN);
  let lastWeekend = -1;
  for (let i = 0; i < runs.length; i++) if (isWeekendDow(etDow(runs[i].ms))) lastWeekend = i;
  if (lastWeekend < 0) return null;
  const since = runs.slice(lastWeekend + 1);
  const weekdayDays = new Set(since.map(r => etDayKey(r.ms)));
  if (weekdayDays.size < CHANGE_MIN_WEEKDAY_DAYS) return null;
  // The gap must be weekend-only: the Friday right before the first skipped
  // weekend has a run. A routine that also went quiet on a weekday (for
  // example last ran Thursday) is not treated as a schedule change.
  const lastRun = runs[runs.length - 1];
  if (etDow(lastRun.ms) !== 5) return null;
  const changeMs = runs[lastWeekend].ms;
  // First Saturday strictly after the weekend that holds the last weekend run.
  let wk = addDaysET(weekendStartOnOrBefore(changeMs), 7);
  let skipped = 0;
  for (let guard = 0; wk <= now && guard < 60; guard++) {
    const end = addDaysET(wk, 2);
    if (!runs.some(r => r.ms >= wk && r.ms < end)) skipped++;
    wk = addDaysET(wk, 7);
  }
  if (skipped < 1) return null;
  return { changeMs, since, skippedWeekends: skipped };
}

/** Learned schedule label, e.g. "weekdays, about 8:30 AM ET" or "daily, about 9:55 AM ET". */
function learnedScheduleLabel(runs, intervalMs, weekdays, dayPrecision) {
  const base = (weekdays ? 'weekdays, ' : '') + humanInterval(intervalMs);
  if (dayPrecision || !runs || !runs.length || intervalMs == null) return base;
  if (intervalMs < 20 * HOUR || intervalMs > 26 * HOUR) return base;
  const minuteRuns = runs.filter(r => r.precision !== 'day');
  if (!minuteRuns.length) return base;
  const tod = timeOfDayMedian(minuteRuns);
  return (weekdays ? 'weekdays' : 'daily') + ', about ' + clockLabel(tod / MIN) + ' ET';
}

function evaluateJob({ job, raw, history, onDemand, now, standing, policy, matchRetired, agentName, registryNames, routinePauses, registryRoutines, declaredSchedules, aliasIdx, quietStops, contents }) {
  // Sort and de-duplicate runs that are a heartbeat retry, not a new run.
  const runs = dedupeRuns(raw);
  const historyRuns = dedupeRuns(history && history.length ? history : raw);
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

  const routine = routineEntryFor(job, agentName, routinePauses, registryNames, aliasIdx);

  // Standing row override for this job.
  let override = null;
  let pausedBy = null;
  // A repo declaration can also say a job only runs when asked (on_demand).
  let declaredOnDemand = false;
  for (const row of standing) {
    if (!row || !row.heartbeatJob) continue;
    const standingMatch = jobNamesMatch(row.heartbeatJob, job)
      || (aliasIdx && routineConfig.jobOrAliasMatch(agentName, row.heartbeatJob, job, aliasIdx));
    if (!standingMatch) continue;
    if (!rowAppliesToAgent(row, agentName, registryNames)) continue;
    if (standingRowPauses(row)) { pausedBy = row; continue; }
    const parsed = parseCadence(row.cadence);
    if (parsed) { override = Object.assign({ taskId: row.taskId }, parsed); break; }
  }
  // Standing routine registry check, before the one_off rule: a Task Board
  // standing row that names this job (with or without a cadence), or a routine
  // listed on this agent's registry card. Registered standing jobs are never
  // collapsed into one_off, so a broken standing routine stays visible.
  let standingNamed = null;
  for (const row of standing) {
    if (!row || !row.heartbeatJob) continue;
    const namedMatch = jobNamesMatch(row.heartbeatJob, job)
      || (aliasIdx && routineConfig.jobOrAliasMatch(agentName, row.heartbeatJob, job, aliasIdx));
    if (!namedMatch) continue;
    if (!rowAppliesToAgent(row, agentName, registryNames)) continue;
    standingNamed = row;
    break;
  }
  const registryRoutine = standingNamed ? null : registryRoutineFor(job, registryRoutines);
  // A repo schedule covers a routine whose cadence changed before the heartbeat
  // history caught up. A standing cadence already set above still wins.
  if (!override) {
    for (const row of declaredSchedules || []) {
      if (!row || !jobNamesMatch(row.job, job)) continue;
      if (row.agent && String(row.agent).toLowerCase() !== String(agentName).toLowerCase()) continue;
      const parsed = parseCadence(row.cadence);
      if (String(row.cadence || '').trim().toLowerCase() === 'on_demand') { declaredOnDemand = true; break; }
      if (parsed) { override = Object.assign({ taskId: 'declared' }, parsed); break; }
    }
  }
  // A registry line that names weekdays, daily, or a cron is a declared schedule.
  if (!override && registryRoutine && registryRoutine.schedule) {
    const parsed = parseCadence(registryRoutine.schedule);
    if (parsed) override = Object.assign({ taskId: 'registry' }, parsed);
  }
  const registeredStanding = !!(override || standingNamed || registryRoutine);

  // Retired policy match.
  if (typeof matchRetired === 'function') {
    const m = matchRetired({ job }, { type: job, job, agent: agentName }, { jobs: policy.jobs || [], agents: [] });
    if (m && m.match) {
      out.state = 'retired';
      out.reason = m.reason || 'Retired job.';
      return out;
    }
  }
  // A current Paused row wins. A dated Resumed row lifts a standing pause so the
  // one-interval grace below can apply. Jobs that are not listed stay on the
  // normal rules.
  if (routine && routine.status === 'paused') {
    out.state = 'paused';
    out.pauseSource = 'routine-pauses';
    out.pauseSince = routine.atMs != null ? { ms: routine.atMs, iso: new Date(routine.atMs).toISOString(), et: labelET(routine.atMs) } : null;
    out.reason = 'Listed as paused in Routine Pauses.';
    return out;
  }
  if (routine && routine.status === 'ended') {
    out.state = 'ended';
    out.pauseSource = 'routine-pauses';
    out.pauseSince = routine.atMs != null ? { ms: routine.atMs, iso: new Date(routine.atMs).toISOString(), et: labelET(routine.atMs) } : null;
    out.reason = 'Listed as ended in Routine Pauses.';
    return out;
  }
  if (pausedBy && !(routine && routine.status === 'resumed')) {
    out.state = 'paused';
    out.pauseSource = 'standing';
    const st = String(pausedBy.standingStatus || pausedBy.standing_status || '').toLowerCase();
    const marked = !!(pausedBy.pauseMark || st === 'paused' || (/\bpaused\b/i.test(String(pausedBy.title || '')) && !/\bresumed\b/i.test(String(pausedBy.title || ''))));
    out.reason = 'Standing task ' + (pausedBy.taskId || '') + (marked ? ' is paused.' : ' is inactive.');
    return out;
  }
  // A latest heartbeat that names a hold or pause until a future time is paused
  // through that time plus the normal 30 minute grace. No end time, or an end
  // already past that grace, does not hide a late flag.
  const lastContent = contents && last.docPath ? (contents.get(last.docPath) || '') : '';
  const hold = activeHeartbeatHold(lastContent, now);
  if (hold) {
    out.state = 'paused';
    out.pauseSource = 'heartbeat-hold';
    out.pauseSince = { ms: last.ms, iso: new Date(last.ms).toISOString(), et: last.precision === 'day' ? dayLabelET(last.ms) : labelET(last.ms) };
    out.graceUntil = { ms: hold.graceUntilMs, iso: new Date(hold.graceUntilMs).toISOString(), et: labelET(hold.graceUntilMs) };
    out.reason = hold.reason;
    return out;
  }
  if (declaredOnDemand) {
    out.state = 'on_demand';
    out.cadenceSource = 'declared';
    out.reason = 'Declared on demand in config/routine-schedules.json; it runs only when asked, so it is never late, stuck or missing a heartbeat.';
    return out;
  }
  if (onDemand) {
    out.state = 'on_demand';
    out.reason = 'The registry lists no routines for this agent, so nothing is due on a schedule.';
    return out;
  }
  // One run in the window = one-off session/task heartbeat. Never flagged.
  // ponytail: Gunny's 265 "one-off session slugs" are this 1-run cohort; a second
  // run moves the job to learning, and 3 runs on 3 days graduates it.
  if (runs.length === 1 && !registeredStanding) {
    out.state = 'one_off';
    out.reason = 'One run in ' + WINDOW_DAYS + ' days; one-off session/task, never flagged.';
    return out;
  }
  if (runs.length < MIN_RUNS) {
    out.state = 'learning';
    out.reason = runs.length + ' run' + (runs.length === 1 ? '' : 's') + ' in ' + WINDOW_DAYS + ' days; needs ' + MIN_RUNS + '.';
    if (runs.length === 1 && registeredStanding) {
      out.registeredStanding = standingNamed || override
        ? 'standing task ' + ((standingNamed && standingNamed.taskId) || (override && override.taskId) || '')
        : 'registry routine "' + registryRoutine.name + '"';
      out.reason = 'Registered standing routine (' + out.registeredStanding + '); one run in ' + WINDOW_DAYS + ' days, kept out of one-off. ' + out.reason;
    }
    return out;
  }
  if (days.size < MIN_DAYS) {
    out.state = 'learning';
    out.reason = 'Runs fall on ' + days.size + ' day' + (days.size === 1 ? '' : 's') + '; needs ' + MIN_DAYS + ' different days.';
    return out;
  }

  // Weekday rhythm: no weekend runs, with a weekend between the first and last
  // lookback run. The 14-day interval window can be only Mon-Fri and would
  // otherwise treat a weekday job as daily, then call it late on Sunday.
  let weekdays = skippedWeekends(historyRuns);
  // Daily -> weekdays-only change: recent weekday-only runs after the last
  // weekend run, with a skipped weekend, model the job as weekday only.
  let scheduleChange = null;
  if (!weekdays) {
    scheduleChange = detectWeekdayChange(historyRuns, now);
    if (scheduleChange) weekdays = true;
  }
  let intervalRuns = runs;
  if (scheduleChange) {
    const recentInWindow = runs.filter(r => r.ms > scheduleChange.changeMs);
    intervalRuns = recentInWindow.length >= MIN_RUNS ? recentInWindow : scheduleChange.since;
  }
  let intervalMs;
  let source;
  // Daily active window, learned from the measured rhythm of jobs that repeat
  // within the day. Overnight quiet gaps are then left out of the rhythm check.
  const measuredGaps = [];
  for (let i = 1; i < runs.length; i++) {
    let g = runs[i].ms - runs[i - 1].ms;
    if (weekdays) g -= weekendOverlapMs(runs[i - 1].ms, runs[i].ms);
    if (g >= DEDUPE_MS) measuredGaps.push(g);
  }
  const activeWindow = inferActiveWindow(historyRuns, override ? override.intervalMs : median(measuredGaps));
  out.activeWindow = activeWindow ? activeWindow.label : null;
  const gapBetween = (a, b, g) => {
    if (!activeWindow) return g;
    // Active time between the two runs, plus the weekend part already removed.
    const act = activeMsBetween(a.ms, b.ms, activeWindow, weekdays);
    return Math.min(g, act);
  };
  if (override) {
    intervalMs = override.intervalMs;
    weekdays = override.weekdays;
    source = override.taskId === 'registry'
      ? 'registry schedule (' + override.label + ')'
      : override.taskId === 'declared'
        ? 'declared schedule (' + override.label + ')'
        : 'standing task ' + override.taskId + ' (' + override.label + ')';
  } else {
    const gaps = [];
    for (let i = 1; i < intervalRuns.length; i++) {
      let g = intervalRuns[i].ms - intervalRuns[i - 1].ms;
      if (dayPrecision) g = Math.round(g / DAY) * DAY;
      if (weekdays) g -= weekendOverlapMs(intervalRuns[i - 1].ms, intervalRuns[i].ms);
      g = gapBetween(intervalRuns[i - 1], intervalRuns[i], g);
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

  if (override) scheduleChange = null;
  out.weekdays = !!weekdays;
  out.scheduleChangedToWeekdays = !!scheduleChange;
  out.expectedIntervalMs = intervalMs;
  out.expectedCadence = (weekdays ? 'weekdays, ' : '') + humanInterval(intervalMs);
  out.learnedSchedule = learnedScheduleLabel(scheduleChange ? intervalRuns : runs, intervalMs, weekdays, dayPrecision);
  if (scheduleChange) out.learnedSchedule += ' (moved from daily to weekdays only after ' + dayLabelET(scheduleChange.changeMs) + ')';
  out.cadenceSource = override ? (override.taskId === 'registry' ? 'registry' : override.taskId === 'declared' ? 'declared' : 'standing') : 'heartbeats';
  const advance = (from, d) => activeWindow
    ? addActiveMs(from, d, activeWindow, weekdays)
    : (weekdays ? addBusinessMs(from, d) : from + d);
  const nextDue = advance(last.precision === 'day' ? last.ms : last.ms, intervalMs);
  // The 30 minute grace is added in active time too, so a deadline never lands
  // inside the quiet stretch.
  const normalDeadline = activeWindow
    ? addActiveMs(lastEnd, FACTOR * intervalMs + GRACE_MS, activeWindow, weekdays)
    : advance(lastEnd, FACTOR * intervalMs) + GRACE_MS;
  // One full cadence interval after a dated resume, before the job can be late.
  // A resume with no time does not invent a grace window.
  let deadline = normalDeadline;
  let resumeDeadline = null;
  if (routine && routine.status === 'resumed' && routine.atMs != null && routine.atMs <= now) {
    resumeDeadline = advance(routine.atMs, intervalMs);
    if (resumeDeadline > deadline) deadline = resumeDeadline;
  }
  out.nextDue = { ms: nextDue, iso: new Date(nextDue).toISOString(), et: labelET(nextDue) };
  out.lateAfter = { ms: deadline, iso: new Date(deadline).toISOString(), et: labelET(deadline) };
  const recent = runs.slice(-6).map(r => ({ et: r.precision === 'day' ? dayLabelET(r.ms) + ' (date only)' : labelET(r.ms), iso: new Date(r.ms).toISOString(), file: r.file }));
  out.evidence = {
    method: source,
    runsInWindow: runs.length,
    runDays: days.size,
    lastRuns: recent,
    lateAfterRule: FACTOR + ' x ' + humanDuration(intervalMs) + (weekdays ? ' of weekday time' : '') + ' + ' + (GRACE_MS / MIN) + ' min after the last run'
      + (activeWindow ? ', counting only its daily active window (' + activeWindow.label + ')' : ''),
    checkedAtET: labelET(now),
  };
  const quiet = routineConfig.quietStopFor(agentName, job, quietStops, aliasIdx);
  if (quiet && quiet.boundMs) {
    const quietDeadline = lastEnd + quiet.boundMs;
    if (quietDeadline > deadline) {
      deadline = quietDeadline;
      out.lateAfter = { ms: deadline, iso: new Date(deadline).toISOString(), et: labelET(deadline) };
      out.quietStopBoundMs = quiet.boundMs;
    }
  }
  if (now > deadline) {
    out.state = 'late';
    out.lateByMs = now - deadline;
    out.reason = 'No heartbeat since ' + labelET(last.ms) + '. Expected ' + out.expectedCadence + '; late after ' + out.lateAfter.et + '.';
    if (quiet && quiet.boundMs && out.quietStopBoundMs) {
      out.reason = 'No heartbeat since ' + labelET(last.ms) + '. Quiet-stop silence bound ended ' + out.lateAfter.et + '.';
    }
    if (resumeDeadline != null && deadline === resumeDeadline) {
      out.reason += ' Resume grace ended ' + labelET(resumeDeadline) + '.';
    }
  } else if (quiet && quiet.boundMs && now > normalDeadline && now <= deadline) {
    out.state = 'on_time';
    out.reason = 'Quiet-stop routine: silent since ' + labelET(last.ms) + ', still inside its declared bound (until ' + labelET(deadline) + ').';
  } else if (resumeDeadline != null && now <= resumeDeadline && (now > normalDeadline || last.ms < routine.atMs)) {
    // Still inside the one-interval resume grace. A run after the resume time
    // ends grace and falls through to the normal on_time / late rules above.
    out.state = 'resumed';
    out.pauseSource = 'routine-pauses';
    out.pauseSince = { ms: routine.atMs, iso: new Date(routine.atMs).toISOString(), et: labelET(routine.atMs) };
    out.graceUntil = { ms: resumeDeadline, iso: new Date(resumeDeadline).toISOString(), et: labelET(resumeDeadline) };
    // Show when grace ends, not the stale next-due from the pre-pause last run.
    out.nextDue = out.graceUntil;
    out.reason = 'Resumed ' + labelET(routine.atMs) + '. One ' + humanDuration(intervalMs) + ' grace runs until ' + labelET(resumeDeadline) + '.';
  } else {
    out.state = 'on_time';
    out.reason = now > nextDue ? 'Due ' + labelET(nextDue) + ', inside the grace window.' : 'Next run due ' + labelET(nextDue) + '.';
  }
  return out;
}

/** Keep only the .et label from a timestamp object. */
function slimWhen(w) {
  if (!w || typeof w !== 'object') return w == null ? null : w;
  return w.et != null ? { et: w.et } : null;
}

/**
 * Slim default /api/swarm/cadence payload: summary, flags, paused, and a thin
 * per-job row. Evidence and bulky timestamp fields stay on the full build for
 * ?detail=1 (and per-agent detail fetches used by the agent page).
 */
function slimEt(w) {
  if (!w) return null;
  if (typeof w === 'string') return w;
  return w.et != null ? w.et : null;
}

function slimCadencePayload(data) {
  if (!data || typeof data !== 'object') return data;
  const put = (obj, key, value) => {
    if (value == null || value === '') return;
    obj[key] = value;
  };
  const REASON_STATES = new Set(['late', 'irregular', 'superseded', 'paused', 'resumed', 'learning', 'one_off']);
  // Compact default keys. The Swarm panel expands them before drawing.
  // detail=1 keeps the long names, evidence and timestamp objects.
  const slimJob = (j) => {
    if (!j) return j;
    // Array rows keep every field the panel draws and drop repeated key names.
    // [job, state, expectedCadence, learnedSchedule, lastRunET, nextDueET, lateByMs, reason, standing]
    if (j.state === 'one_off') return [j.job, 'one_off'];
    const learned = (j.learnedSchedule && j.learnedSchedule !== j.expectedCadence) ? j.learnedSchedule : '';
    const reason = REASON_STATES.has(j.state) ? (j.reason || '') : '';
    const row = [
      j.job,
      j.state,
      j.expectedCadence || '',
      learned,
      slimEt(j.lastRun) || '',
      slimEt(j.nextDue) || '',
      j.lateByMs == null ? '' : j.lateByMs,
      reason,
      j.cadenceSource === 'standing' ? 'standing' : '',
    ];
    while (row.length > 2 && row[row.length - 1] === '') row.pop();
    return row;
  };
  const slimFlag = (f) => {
    const row = { a: f.agent, j: f.job };
    put(row, 'b', f.lateByMs);
    put(row, 'r', f.reason);
    return row;
  };
  const slimPaused = (p) => {
    const row = { a: p.agent, j: p.job, s: p.state };
    put(row, 'r', p.reason);
    put(row, 'since', slimEt(p.since));
    put(row, 'grace', slimEt(p.graceUntil));
    return row;
  };
  const out = {
    generatedAtET: data.generatedAtET,
    timezone: data.timezone,
    rules: data.rules,
    summary: data.summary,
    detail: false,
    flags: (data.flags || []).map(slimFlag),
    paused: (data.paused || []).map(slimPaused),
    agents: (data.agents || []).map(a => {
      const row = {
        name: a.name,
        registryStatus: a.registryStatus,
        state: a.state,
        jobs: (a.jobs || []).map(slimJob),
      };
      put(row, 'note', a.note);
      return row;
    }),
  };
  put(out, 'filteredTo', data.filteredTo);
  return out;
}

function expandCadenceJob(j) {
  if (!j || j.job) return j;
  if (Array.isArray(j)) {
    return {
      job: j[0],
      state: j[1],
      expectedCadence: j[2] || null,
      learnedSchedule: j[3] || null,
      lastRun: j[4] ? { et: j[4] } : null,
      nextDue: j[5] ? { et: j[5] } : null,
      lateByMs: j[6] === '' || j[6] == null ? null : j[6],
      reason: j[7] || '',
      cadenceSource: j[8] || null,
    };
  }
  return {
    job: j.j,
    state: j.s,
    expectedCadence: j.c,
    learnedSchedule: j.g,
    lastRun: j.l ? { et: j.l } : null,
    nextDue: j.n ? { et: j.n } : null,
    lateByMs: j.b,
    reason: j.r || '',
    cadenceSource: j.src,
  };
}

function expandCadencePayload(data) {
  if (!data || data.detail) return data;
  return Object.assign({}, data, {
    flags: (data.flags || []).map(f => f.job ? f : { agent: f.a, job: f.j, lateByMs: f.b, reason: f.r }),
    paused: (data.paused || []).map(p => p.job ? p : {
      agent: p.a, job: p.j, state: p.s, reason: p.r || '',
      since: p.since ? { et: p.since } : null,
      graceUntil: p.grace ? { et: p.grace } : null,
    }),
    agents: (data.agents || []).map(a => Object.assign({}, a, {
      jobs: (a.jobs || []).map(expandCadenceJob),
    })),
  });
}

module.exports = {
  TZ, WINDOW_DAYS, WEEKDAY_LOOKBACK_DAYS, MIN_RUNS, MIN_DAYS, FACTOR, GRACE_MS,
  buildCadence, slimCadencePayload, expandCadencePayload, expandCadenceJob, parseCadence, cronInterval, parseAgentRoutines, agentRegistryState, loadDeclaredSchedules,
  parseRoutinePauses, parsePauseWhen, parseHeartbeatHold, activeHeartbeatHold, parseHoldWhen, registryRoutineFor,
  parseHeartbeatDate, resolveHeartbeatWhen, inferActiveWindow, activeMsBetween, addActiveMs, etWallToMs, etDayKey, labelET, weekendOverlapMs, addBusinessMs, detectWeekdayChange, learnedScheduleLabel, isRenameOf, jobNamesMatch, median,
};
