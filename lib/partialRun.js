'use strict';
/**
 * Day 22 (TASK-20261230-013): partial runs after a failure.
 *
 * A heartbeat whose status is "partial" is not a clean run. When it follows an
 * unresolved failed run of the same job, it supersedes that failure as the
 * current state, but the problem stays open: the newer state is partial, with
 * the failing items the partial run names. Heartbeat alerts and routine health
 * both use these helpers, so the two monitors give the same verdict.
 */

const PARTIAL_STATUS_RE = /^partial(?:ly)?(?:\s+(?:ok|success|complete|completed|done))?\b/i;

function clean(v) {
  return String(v == null ? '' : v).replace(/^["']+|["']+$/g, '').trim();
}

function statusOf(fm, content) {
  const s = clean(fm && fm.status);
  if (s) return s;
  const m = String(content || '').match(/^\s*(?:[-*]\s*)?\**\s*(?:run\s+)?status\s*\**\s*:\s*\**\s*([^\n*]{1,80})/im);
  return m ? clean(m[1]) : '';
}

/** True when the run's status is partial. */
function isPartialRun(fm, content) {
  const s = statusOf(fm, content);
  return PARTIAL_STATUS_RE.test(s.split(/[.;(]/)[0].trim());
}

let redact = (s) => s;
try { const { redactText } = require('./redact'); redact = (s) => { const r = redactText(s); return String(r && typeof r === 'object' ? r.text : r); }; } catch {}

function splitNames(s) {
  return String(s || '')
    .split(/,|;/)
    .map(x => x.replace(/[*_\x60]/g, '').trim())
    .filter(x => x && !/^(none|n\/a|-|\u2014)$/i.test(x))
    .map(x => redact(x).slice(0, 80));
}

/**
 * Failing items named by a partial run.
 * Reads "FAIL names: A, B, C", "Totals: ... FAIL 3 ...", or "- Name (adapter):" lines under a "FAIL:" heading.
 * @returns {{ failCount: number|null, failNames: string[] }}
 */
function parsePartialFailures(content, fm) {
  const text = String(content || '');
  let failNames = [];
  let failCount = null;
  const named = text.match(/^\s*(?:[-*]\s*)?\**\s*FAIL(?:ED)?\s+names\s*\**\s*:\s*\**\s*([^\n]*)/im);
  if (named) failNames = splitNames(named[1]);
  const totals = text.match(/\bFAIL(?:ED)?\s+(\d+)\b/i);
  if (totals) failCount = Number(totals[1]);
  if (!failNames.length) {
    const lines = text.split('\n');
    const start = lines.findIndex(l => /^\s*\**\s*FAIL(?:ED|URES)?\s*:?\s*\**\s*$/i.test(l));
    if (start !== -1) {
      for (let i = start + 1; i < lines.length; i++) {
        const l = lines[i];
        if (!l.trim()) { if (failNames.length) break; else continue; }
        const m = l.match(/^\s*[-*]\s+(.+?)\s+\(/) || l.match(/^\s*[-*]\s+([^:]{1,80}):/);
        if (!m) break;
        failNames.push(...splitNames(m[1]));
      }
    }
  }
  if (fm && fm.fail_names && !failNames.length) failNames = splitNames(fm.fail_names);
  if (failCount == null && failNames.length) failCount = failNames.length;
  return { failCount, failNames: failNames.slice(0, 20) };
}

/** "partial, 3 FAIL: Crew & Co, Freedom Boat Club, Maersk" */
function partialStateText(info) {
  const n = info && info.failCount;
  const names = (info && info.failNames) || [];
  let s = 'partial';
  if (n != null) s += ', ' + n + ' FAIL';
  if (names.length) s += ': ' + names.join(', ');
  return s;
}

/**
 * Walk runs of one job (oldest first). Returns, for the latest run, whether it
 * is a partial run that follows an unresolved failure with no clean run between.
 * runs: [{ partial, outcome, cleared, ok }] where ok means a clean run.
 */
function partialFollowsFailure(runs) {
  if (!Array.isArray(runs) || !runs.length) return null;
  const last = runs[runs.length - 1];
  if (!last || !last.partial) return null;
  for (let i = runs.length - 2; i >= 0; i--) {
    const r = runs[i];
    if (!r) continue;
    if (r.partial) continue;
    // A skipped run is neither a failure nor a clean recovery.
    if (r.outcome === 'skipped') continue;
    if (r.outcome === 'failed' && !r.cleared) return { failedRun: r, partialRun: last };
    return null;
  }
  return null;
}

module.exports = { PARTIAL_STATUS_RE, isPartialRun, parsePartialFailures, partialStateText, partialFollowsFailure, statusOf };
