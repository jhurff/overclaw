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

function parseAlertTimestamp(value) {
  if (!value) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  const normalized = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(raw) ? raw + ':00' : raw;
  const ms = Date.parse(normalized);
  return Number.isNaN(ms) ? null : ms;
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
  const dateValue = base.date || (opts.fm && (opts.fm.timestamp || opts.fm.written_at));
  const ageHours = computeAgeHours(dateValue, nowMs);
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
};
