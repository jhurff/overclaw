'use strict';

/**
 * Heartbeat-error alert triage: owner, age, supersede, needs-owner-check.
 * Pure helpers used by VaultReader.getAlerts and the /swarm UI.
 */

const {
  parseResolution,
  statusIsSuccess,
  deliveryIsBenign,
  isHandoffOnlyIssue,
} = require('./alertPolicy');

const { formatAlertET } = require('../public/et-format');

const OWNER_CHECK_HOURS = 72;

function cleanFmVal(v) {
  return String(v == null ? '' : v).replace(/^["']+|["']+$/g, '').trim();
}

/** Owner agent for display: frontmatter agent, else path subAgent, else machine. */
function deriveAlertOwner(entry, fm) {
  const fromFm = cleanFmVal(fm && fm.agent);
  if (fromFm) return fromFm;
  if (entry && entry.subAgent) {
    const first = String(entry.subAgent).split('/')[0].trim();
    if (first) return first;
  }
  if (entry && entry.machine && entry.machine !== 'unknown') return entry.machine;
  return null;
}

const ALERT_TZ = 'America/New_York';

function tzOffsetMs(utcMs, tz) {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const p = {};
  for (const part of dtf.formatToParts(new Date(utcMs))) p[part.type] = part.value;
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

/** Wall-clock time in America/New_York to epoch ms (two-pass for DST). */
function nyWallToMs(y, mo, d, h, mi, s) {
  const guess = Date.UTC(y, mo - 1, d, h, mi, s);
  let ms = guess - tzOffsetMs(guess, ALERT_TZ);
  ms = guess - tzOffsetMs(ms, ALERT_TZ);
  return ms;
}

/**
 * Parse a heartbeat time. Returns { ms, precision } where precision is
 * 'time' or 'day' (date only), or null when unparseable.
 * Date-only and zone-less times are read as America/New_York wall time,
 * never UTC or server local time. Times with Z or an offset are exact.
 */
function parseHeartbeatTime(value) {
  if (!value) return null;
  const raw = String(value).trim().replace(/^["']+|["']+$/g, '');
  if (!raw) return null;
  let m = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return { ms: nyWallToMs(+m[1], +m[2], +m[3], 0, 0, 0), precision: 'day' };
  m = raw.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/i);
  if (m) {
    const y = m[1], mo = m[2], d = m[3], h = m[4], mi = m[5], sec = m[6], zone = m[7];
    if (!zone) return { ms: nyWallToMs(+y, +mo, +d, +h, +mi, +(sec || 0)), precision: 'time' };
    let iso = y + '-' + mo + '-' + d + 'T' + h + ':' + mi + ':' + (sec || '00');
    if (/^z$/i.test(zone)) iso += 'Z';
    else iso += zone.includes(':') ? zone : zone.slice(0, 3) + ':' + zone.slice(3);
    const ms = Date.parse(iso);
    return Number.isNaN(ms) ? null : { ms, precision: 'time' };
  }
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? null : { ms, precision: 'time' };
}

function parseAlertTimestamp(value) {
  const t = parseHeartbeatTime(value);
  return t ? t.ms : null;
}

/**
 * Best time for a heartbeat: frontmatter timestamp, written_at, created,
 * then the filename date. Returns { ms, precision } or null.
 */
function heartbeatTime(fm, filenameDate) {
  for (const k of ['timestamp', 'written_at', 'created']) {
    const t = fm && parseHeartbeatTime(fm[k]);
    if (t) return t;
  }
  return parseHeartbeatTime(filenameDate);
}

function nyDayStart(ms) {
  const dtf = new Intl.DateTimeFormat('en-CA', { timeZone: ALERT_TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
  const parts = dtf.format(new Date(ms)).split('-').map(Number);
  return nyWallToMs(parts[0], parts[1], parts[2], 0, 0, 0);
}

/**
 * True only when other is provably later than run. A date-only value covers
 * its whole New York day, so a same-day comparison with a date-only value on
 * either side is not provable and returns false.
 */
function provablyLater(other, run) {
  if (!other || !run) return false;
  if (other.precision === 'day' || run.precision === 'day') {
    const dayStart = (t) => t.precision === 'day' ? t.ms : nyDayStart(t.ms);
    return dayStart(other) > dayStart(run);
  }
  return other.ms > run.ms;
}

/** Whole hours since the heartbeat; null when the date cannot be parsed. */
function computeAgeHours(dateValue, nowMs = Date.now()) {
  const ms = parseAlertTimestamp(dateValue);
  if (ms == null) return null;
  return Math.max(0, Math.floor((nowMs - ms) / (60 * 60 * 1000)));
}

function formatAgeLabel(ageHours) {
  if (ageHours == null) return null;
  if (ageHours < 24) return ageHours + 'h';
  const days = Math.floor(ageHours / 24);
  return days + 'd';
}

/** True when this heartbeat is a clean/OK run for the job (can supersede an older error). */
function isOkHeartbeat(fm) {
  if (!fm) return false;
  const resolution = parseResolution(fm);
  if (resolution.resolvedFlag) return false; // explicit resolve is not an OK supersede
  const success = statusIsSuccess(fm.status);
  if (!success) return false;
  return deliveryIsBenign(fm.delivery_status) || isHandoffOnlyIssue(fm);
}

/**
 * Compare two heartbeat date strings (YYYY-MM-DD or YYYY-MM-DDTHH:MM).
 * Returns true when `a` is strictly newer than `b`.
 */
function isNewerDate(a, b) {
  const as = String(a || '');
  const bs = String(b || '');
  if (!as || !bs) return false;
  return as.localeCompare(bs) > 0;
}

/**
 * Enrich a classified heartbeat-error (or needs-attention) alert row.
 *
 * @param {object} opts
 * @param {boolean} [opts.hasNewerOk] newer OK heartbeat for the same job
 * @param {boolean} [opts.hasNewerHeartbeat] any newer heartbeat for the same job
 */
function enrichAlertRow(base, opts = {}) {
  const nowMs = opts.nowMs != null ? opts.nowMs : Date.now();
  // Frontmatter time first, then the filename date; NY zone for zone-less values.
  const t = heartbeatTime(opts.fm || {}, base.date);
  const ageHours = t ? Math.max(0, Math.floor((nowMs - t.ms) / (60 * 60 * 1000))) : null;
  const owner = base.owner || deriveAlertOwner(base, opts.fm || {});

  let isResolved = !!base.isResolved;
  let resolutionStatus = base.resolutionStatus || null;
  let resolvedBy = base.resolvedBy || null;
  let resolutionNote = base.resolutionNote || null;

  if (!isResolved && opts.hasNewerOk) {
    isResolved = true;
    resolutionStatus = 'superseded';
    resolvedBy = resolvedBy || 'newer-ok-heartbeat';
    resolutionNote = resolutionNote
      || 'Superseded by a newer OK heartbeat for the same job or routine.';
  }

  const needsOwnerCheck = !isResolved
    && ageHours != null
    && ageHours >= OWNER_CHECK_HOURS
    && !opts.hasNewerHeartbeat;

  return {
    ...base,
    owner,
    ageHours,
    ageLabel: formatAgeLabel(ageHours),
    needsOwnerCheck,
    isResolved,
    resolutionStatus,
    resolvedBy,
    resolutionNote,
    // Display labels from the shared ET formatter (public/et-format.js), also
    // loaded by the /swarm UI, so API and UI show the same ET text.
    dateET: formatAlertET(base.date, ''),
    resolvedAtET: base.resolvedAt ? formatAlertET(base.resolvedAt, '') : null,
  };
}

function summarizeAlertCounts(alerts) {
  const counts = { open: 0, superseded: 0, resolved: 0 };
  for (const a of alerts || []) {
    if (!a.isResolved) counts.open += 1;
    else if (a.resolutionStatus === 'superseded') counts.superseded += 1;
    else counts.resolved += 1;
  }
  return counts;
}

module.exports = {
  OWNER_CHECK_HOURS,
  deriveAlertOwner,
  computeAgeHours,
  formatAgeLabel,
  isOkHeartbeat,
  isNewerDate,
  enrichAlertRow,
  summarizeAlertCounts,
  parseAlertTimestamp,
  parseHeartbeatTime,
  heartbeatTime,
  formatAlertET,
  provablyLater,
};
