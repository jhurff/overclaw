'use strict';

/**
 * Routine run health (TASK-20261221-006, OverClaw Day 13).
 *
 * Cadence answers "did the routine run on time?". This module answers "how did
 * the latest run go?": ok, failed, skipped, no heartbeat, stuck or paused, plus how many
 * failed or skipped runs happened in a row.
 *
 * It reuses the cadence build for the job list, the job state (late, paused,
 * superseded, retired, one_off ...) and the pause lists, and reads the content
 * of each heartbeat in the 14 day window to classify the run.
 *
 * No-false-alarm rules (Jimmy):
 *  - A run is failed only when the heartbeat itself says the run failed:
 *    status fail/failed/failure/error/errored/timeout/crashed/aborted/blocked*,
 *    or an unhandled NEEDS-ATTENTION file. Findings a healthy check reports
 *    ("Verdict: needs attention", "3 feeds FAILED") are not run failures, and
 *    status partial is not a failure.
 *  - A run is skipped only when the run itself was skipped: status skipped,
 *    output_summary starting with "Skipped", or a heading ending "(Skipped)".
 *    delivery_status skipped (a Slack post or ping not sent) is not a skipped run.
 *    status noop is a normal quiet run (ok).
 *  - Handled/resolved markers clear a failure or skip: a HANDLED- file name,
 *    resolved: true, resolution_status closed/dispatched/resolved/handled,
 *    or a status starting with handled/resolved.
 *  - Paused or Ended routines (Routine Pauses.md or a paused standing row) are
 *    never flagged, including a failed or blocked last run from before the stop.
 *    A latest heartbeat that says the routine is on hold or paused until a
 *    date or time is paused until that time plus the normal grace. A hold with
 *    no end time, or an end time already past, does not hide a flag.
 *    Retired, superseded (renamed), one-off, on-demand and not-active agents
 *    are never flagged.
 *  - Explicit aliases in Routine Aliases.md merge heartbeat slugs of one
 *    routine. One silent alias never flags that routine by itself. Distinct
 *    routines of the same agent stay separate. Names are never auto-merged.
 *  - A quiet-stop routine declared in Routine Quiet Stops.md may skip a
 *    heartbeat when nothing changed, up to a finite silence bound. Past that
 *    bound it still flags. Malformed declarations are ignored (fail toward
 *    flagging).
 *  - A failed or skipped latest run is cleared when the same routine ran again
 *    later under a new file-name slug (a renamed heartbeat series).
 *  - Stuck is the cadence "late" state: no run well past the routine's own rhythm.
 *  - Only routines with a recurring rhythm are judged: on_time, late, irregular,
 *    learning, paused and ended jobs. Session one-offs are not routines.
 */

const cadenceLib = require('./cadence');
const routineConfig = require('./routineConfig');
const { parseResolution, isNoErrorValue } = require('./alertPolicy');
const { redactText } = require('./redact');
const partialRun = require('./partialRun');

const OUTCOMES = ['ok', 'failed', 'partial', 'skipped', 'no_heartbeat', 'stuck', 'paused', 'ended'];
const JUDGED_STATES = new Set(['on_time', 'late', 'irregular', 'learning', 'paused', 'resumed', 'ended']);
const FAIL_STATUS_RE = /^(fail|failed|failure|error|errored|timeout|timed[ _-]?out|crash(?:ed)?|aborted|blocked(?:[-_ ].*)?)$/i;
const SKIP_STATUS_RE = /^(skipped|skip)$/i;
const HANDLED_STATUS_RE = /^(handled|resolved)\b/i;
const RESOLVED_RES_STATUS = new Set(['closed', 'dispatched', 'resolved', 'handled']);
const GENERIC_JOBS = new Set(['', 'heartbeat', 'heartbeats', 'session', 'check in', 'checkin', 'run']);
const SCHEDULED_SKIP_RE = /\bnot the (?:first|second|third|fourth|last)\b|\bruns? only on\b|\bonly runs? on\b|\bnot scheduled (?:today|for today|this week|to run)\b|\bnothing (?:was )?due\b|\bnot due (?:today|this week)\b|\bno run (?:was )?due\b|\boutside (?:its|the) (?:schedule|window)\b/i;
const WINDOW_MS = cadenceLib.WINDOW_DAYS * 24 * 60 * 60 * 1000;

function normName(s) {
  return String(s == null ? '' : s).toLowerCase().replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function clean(v) {
  return String(v == null ? '' : v).replace(/^["'\s]+|["'\s]+$/g, '');
}

/** Frontmatter as a flat map (same simple parser the vault reader uses). */
function parseFrontmatter(content) {
  const text = String(content || '');
  if (!text.startsWith('---')) return {};
  const end = text.indexOf('\n---', 3);
  if (end === -1) return {};
  const out = {};
  for (const line of text.slice(3, end).trim().split('\n')) {
    const m = line.match(/^([\w-]+)\s*:\s*(.*)$/);
    if (m) out[m[1].toLowerCase()] = clean(m[2]);
  }
  return out;
}

/** Status written in the body when there is no frontmatter: "- **Status:** OK", "status: partial". */
function bodyStatus(content) {
  const m = String(content || '').match(/^\s*(?:[-*]\s*)?\**\s*(?:run\s+)?status\s*\**\s*:\s*\**\s*([^\n*]{1,80})/im);
  return m ? clean(m[1]) : '';
}

function firstHeading(content) {
  const m = String(content || '').match(/^#\s+(.+)$/m);
  return m ? m[1].trim() : '';
}

function safeNote(text) {
  const t = clean(text).replace(/\s+/g, ' ');
  if (!t) return '';
  const r = redactText(t.length > 180 ? t.slice(0, 177) + '...' : t);
  return typeof r === 'string' ? r : (r && r.text) || '';
}

/**
 * Classify one heartbeat run.
 * @returns {{ outcome: 'ok'|'failed'|'skipped', cleared: boolean, status: string, note: string }}
 */
function isPartialStatus(status) {
  return partialRun.PARTIAL_STATUS_RE.test(String(status || '').split(/[.;(]/)[0].trim());
}

function classifyRun(entry, content) {
  const fm = parseFrontmatter(content);
  const status = fm.status || bodyStatus(content);
  const statusHead = status.split(/[.;(]/)[0].trim();
  const name = String(entry.filename || '');
  const handledName = /^HANDLED[-_]/i.test(name);
  const needsAttention = /^NEEDS-ATTENTION[-_]/i.test(name);
  const resolution = parseResolution(fm);
  const resStatus = clean(fm.resolution_status).toLowerCase();
  const cleared = handledName || resolution.resolvedFlag || RESOLVED_RES_STATUS.has(resStatus)
    || HANDLED_STATUS_RE.test(status) || /^(handled|resolved)$/i.test(clean(fm.resolution));

  const summary = clean(fm.output_summary);
  const heading = firstHeading(content);
  const skipped = SKIP_STATUS_RE.test(statusHead) || /^skipped\b/i.test(summary) || /\(skipped\)\s*$/i.test(heading);
  const failed = FAIL_STATUS_RE.test(statusHead) || (needsAttention && !handledName);

  let outcome = 'ok';
  if (failed) outcome = 'failed';
  else if (skipped) outcome = 'skipped';

  let note = '';
  if (outcome !== 'ok') {
    const err = clean(fm.errors);
    note = safeNote((!isNoErrorValue(err) && err) || summary || status || heading);
  }
  // A skip the routine itself explains as "not scheduled today" (a monthly job
  // that wakes weekly, a calendar gate) is intentional and never an alarm.
  const scheduledSkip = outcome === 'skipped' && SCHEDULED_SKIP_RE.test(String(content || ''));
  // Day 22: a partial run is not clean. It is recorded so a partial run after
  // an unresolved failure keeps that failure open.
  const partial = !failed && isPartialStatus(status);
  const fails = partial ? partialRun.parsePartialFailures(content, fm) : null;
  return {
    outcome, cleared: !!cleared && outcome !== 'ok', scheduledSkip, status: safeNote(status), note,
    partial, failCount: fails ? fails.failCount : null, failNames: fails ? fails.failNames : [],
    waitingReason: outcome === 'failed' && !cleared ? waitingReason(status, content, fm) : '',
  };
}

/** What a blocked or failed heartbeat says it was waiting on; never store the whole heartbeat. */
function waitingReason(status, content, fm) {
  if (!FAIL_STATUS_RE.test(String(status || '').split(/[.;(]/)[0].trim())) return '';
  for (const key of ['waiting_on', 'blocked_on', 'awaiting']) {
    const v = clean(fm && fm[key]);
    if (v && !/^(none|no|null|false|n\/a|-|\u2014)$/i.test(v)) return safeNote(key.replace('_', ' ') + ': ' + redactText(v).text);
  }
  const re = /\b(?:waiting\s+(?:on|for)|wait(?:ing)?\s+until|awaiting|blocked\s+(?:on|by|until)|pending\s+(?:approval|sign[- ]?off|review)|(?:needs?|requires?)\s+(?:[A-Za-z]+\s+){0,2}(?:approval|sign[- ]?off))\b([^\n.;]*)/gi;
  let m;
  while ((m = re.exec(String(content || ''))) !== null) {
    const detail = clean(m[1]).replace(/^[:\s-]+/, '');
    const lineStart = String(content || '').lastIndexOf('\n', m.index) + 1;
    const before = String(content || '').slice(lineStart, m.index).split(/[.;!?]/).pop();
    if (/\b(?:not|no longer|never|without)\s*$/i.test(before)) continue;
    if (/^(none|nothing|no one|nobody|n\/a)\b/i.test(detail)) continue;
    return safeNote(redactText(m[0]).text);
  }
  return '';
}

/** Same job naming as cadence: filename slug, with a clock prefix folded into the date. */
function jobOf(hb) {
  const job = normName(hb.type);
  const date = String(hb.date || '');
  const m = job.match(/^(\d{2})(\d{2}) (.+)$/);
  if (m && /^\d{4}-\d{2}-\d{2}$/.test(date) && +m[1] < 24 && +m[2] < 60) {
    return { job: m[3], date: date + 'T' + m[1] + ':' + m[2] };
  }
  return { job, date };
}

function meaningful(s) {
  return normName(s).split(' ').filter(t => t.length > 1 && !['daily', 'weekly', 'monthly'].includes(t));
}

/** Minute of day (ET) for a minute-precision heartbeat, else null. */
function minuteOfDay(ms, precision) {
  if (precision === 'day') return null;
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: cadenceLib.TZ, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(ms));
  const h = +parts.find(p => p.type === 'hour').value;
  const mi = +parts.find(p => p.type === 'minute').value;
  return h * 60 + mi;
}

function median(arr) {
  if (!arr.length) return null;
  const s = arr.slice().sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/**
 * Build routine health from the cadence result plus heartbeat contents.
 *
 * @param {object} input
 * @param {object} input.cadence     result of cadenceLib.buildCadence (full, not slim)
 * @param {object[]} input.heartbeats heartbeat entries ({ machine, subAgent, date, type, filename, docPath, isAlert, isHandled })
 * @param {Map<string,string>|object} input.contents docPath -> markdown content
 * @param {object[]} input.registry
 * @param {function} input.deriveKeys (registryRow) => heartbeat folder keys
 * @param {number} input.now
 */
function buildRoutineHealth(input) {
  const now = input.now != null ? input.now : Date.now();
  const cadence = input.cadence;
  const contents = input.contents instanceof Map ? input.contents : new Map(Object.entries(input.contents || {}));
  const registry = input.registry || [];
  const windowStart = now - WINDOW_MS;
  const aliasRows = Array.isArray(input.routineAliases)
    ? input.routineAliases
    : routineConfig.parseRoutineAliases(input.routineAliasesText || '');
  const aliasIdx = routineConfig.aliasIndex(aliasRows);

  const byFolder = new Map();
  for (const hb of input.heartbeats || []) {
    const key = hb.subAgent ? hb.machine + '/' + hb.subAgent : hb.machine;
    if (!byFolder.has(key)) byFolder.set(key, []);
    byFolder.get(key).push(hb);
  }
  const regByName = new Map(registry.map(r => [String(r.nickname || r.agent || '').trim().toLowerCase(), r]));

  const agents = [];
  const flagged = [];
  const totals = { routines: 0, ok: 0, failed: 0, partial: 0, skipped: 0, no_heartbeat: 0, stuck: 0, paused: 0, ended: 0, flagged: 0, cleared: 0 };

  for (const a of cadence.agents || []) {
    const reg = regByName.get(String(a.name).toLowerCase());
    const folders = (reg && input.deriveKeys ? input.deriveKeys(reg) : []) || [];
    const series = new Map();
    for (const f of folders) {
      for (const hb of byFolder.get(f) || []) {
        const named = jobOf(hb);
        named.job = routineConfig.canonicalJob(a.name, named.job, aliasIdx);
        if (GENERIC_JOBS.has(named.job)) continue;
        if (hb.savedAt != null && Number(hb.savedAt) > now + 5 * 60 * 1000) continue;
        const content = contents.get(hb.docPath) || '';
        const when = cadenceLib.resolveHeartbeatWhen(named.date, hb, content, now);
        if (!when || when.ms > now + 5 * 60 * 1000 || when.ms < windowStart) continue;
        const run = Object.assign({ ms: when.ms, precision: when.precision, file: hb.filename || '', docPath: hb.docPath || '' }, classifyRun(hb, content));
        if (!series.has(named.job)) series.set(named.job, []);
        series.get(named.job).push(run);
      }
    }
    for (const runs of series.values()) runs.sort((x, y) => x.ms - y.ms);

    const agentOut = { name: a.name, state: a.state, routines: [] };
    agents.push(agentOut);
    if (a.state !== 'active') continue;

    const jobsByName = new Map((a.jobs || []).map(j => [j.job, j]));
    for (const j of a.jobs || []) {
      if (!JUDGED_STATES.has(j.state)) continue;
      const runs = (series.get(j.job) || []).slice();
      if (!runs.length) continue;
      const last = runs[runs.length - 1];

      const row = {
        agent: a.name,
        job: j.job,
        outcome: 'ok',
        cadenceState: j.state,
        flagged: false,
        consecutiveFailures: 0,
        consecutiveSkips: 0,
        cleared: false,
        lastRunET: last.precision === 'day' ? (j.lastRun && j.lastRun.et) || null : cadenceLib.labelET(last.ms),
        heartbeat: last.docPath || null,
        status: last.status || null,
        note: '',
        continuedAs: null,
        learnedSchedule: j.learnedSchedule || j.expectedCadence || null,
      };

      const group = routineConfig.aliasGroup(a.name, j.job, aliasIdx);
      if (group) row.aliases = group.names.filter(n => n !== group.canonical);

      if (j.state === 'paused' || j.state === 'ended') {
        row.outcome = j.state;
        row.note = j.reason || (j.state === 'ended' ? 'Ended on purpose.' : 'Paused on purpose.');
        agentOut.routines.push(row);
        continue;
      }

      // Cadence may have been built without heartbeat bodies. Still honor a
      // dated hold on the latest heartbeat so a deliberate pause is not late.
      const hold = cadenceLib.activeHeartbeatHold(contents.get(last.docPath) || '', now);
      if (hold) {
        row.outcome = 'paused';
        row.cadenceState = 'paused';
        row.flagged = false;
        row.note = hold.reason;
        agentOut.routines.push(row);
        continue;
      }

      // Consecutive counts from the latest run backwards, ignoring cleared runs.
      for (let i = runs.length - 1; i >= 0; i--) {
        const r = runs[i];
        if (r.outcome === 'failed' && !r.cleared) row.consecutiveFailures++;
        else if (r.outcome === 'failed' && r.cleared) continue;
        else break;
      }
      for (let i = runs.length - 1; i >= 0; i--) {
        const r = runs[i];
        if (r.outcome === 'skipped' && !r.cleared && !r.scheduledSkip) row.consecutiveSkips++;
        else if (r.outcome === 'skipped' && r.cleared) continue;
        else break;
      }

      if ((last.outcome === 'failed' || last.outcome === 'skipped') && !last.cleared) {
        // Renamed series: the same routine may have run later under a new slug.
        const later = findLaterContinuation(j, last, series, jobsByName);
        if (later) {
          row.continuedAs = later.job;
          row.note = 'Latest run under this name was ' + last.outcome + ', but the routine ran later as "' + later.job + '" (' + cadenceLib.labelET(later.run.ms) + ').';
          row.heartbeat = later.run.docPath || row.heartbeat;
          row.consecutiveFailures = 0;
          row.consecutiveSkips = 0;
        } else {
          row.outcome = last.outcome;
          row.scheduledSkip = !!last.scheduledSkip;
          // An intentional, schedule-explained skip is shown but not flagged.
          row.flagged = !(last.outcome === 'skipped' && last.scheduledSkip);
          row.note = (last.note || ('Latest run reported ' + last.outcome + '.'))
            + (row.scheduledSkip ? ' Not scheduled for this run, so not flagged.' : '');
        }
      } else if (last.cleared) {
        row.cleared = true;
        row.note = 'Latest ' + last.outcome + ' run is marked handled/resolved.';
      }

      // If the latest run recovered, remember whether the preceding unresolved
      // failure or block was waiting on someone. The ledger must not call it false.
      if (last.outcome === 'ok' && !last.partial) {
        let foundFailure = false;
        for (let i = runs.length - 2; i >= 0; i--) {
          const r = runs[i];
          if (r.outcome === 'skipped' || r.partial) continue;
          // Several healthy runs may pass before the ledger observes recovery.
          if (r.outcome === 'ok' && !foundFailure) continue;
          if (r.outcome !== 'failed') break;
          foundFailure = true;
          if (!r.cleared && r.waitingReason && !row.recoveredWaiting) {
            row.recoveredWaiting = {
              status: r.status,
              reason: r.waitingReason,
              heartbeat: r.docPath || null,
              at: r.ms,
            };
          }
        }
      }

      // Day 22: a newer partial run supersedes an older unresolved failure as the
      // current state, but the routine stays flagged and shows the partial state.
      const partialAfterFail = partialRun.partialFollowsFailure(runs);
      if (partialAfterFail && !last.cleared) {
        const state = partialRun.partialStateText(last);
        row.outcome = 'partial';
        row.flagged = true;
        row.partialAfterFailure = true;
        row.failCount = last.failCount;
        row.failNames = last.failNames || [];
        row.note = 'Latest run is ' + state + '. It follows an unresolved failed run ('
          + (partialAfterFail.failedRun.status || 'failed') + '), so the failure stays open.';
      }

      if (row.outcome === 'ok' && j.state === 'late') {
        // A successful last run with no later heartbeat is missing evidence, not a stuck failure.
        row.outcome = 'no_heartbeat';
        row.flagged = true;
        row.note = j.reason || ('No heartbeat since ' + (row.lastRunET || 'the last run') + '.');
      }
      agentOut.routines.push(row);
    }
  }

  // Paused routines that cadence lists but that have no judged runs in the window
  // still show as paused, so an intentional pause is visible and never an alarm.
  for (const p of cadence.paused || []) {
    if (p.state !== 'paused' && p.state !== 'ended') continue;
    let agentOut = agents.find(a => a.name === p.agent);
    if (!agentOut) { agentOut = { name: p.agent, state: 'active', routines: [] }; agents.push(agentOut); }
    const job = routineConfig.canonicalJob(p.agent, p.job, aliasIdx);
    if (agentOut.routines.some(r => r.job === job || r.job === p.job)) continue;
    agentOut.routines.push({
      agent: p.agent, job, outcome: p.state, cadenceState: p.state, flagged: false,
      consecutiveFailures: 0, consecutiveSkips: 0, cleared: false,
      lastRunET: p.lastRun && p.lastRun.et ? p.lastRun.et : null, heartbeat: null, status: null,
      note: p.reason || (p.state === 'ended' ? 'Ended on purpose.' : 'Paused on purpose.'), continuedAs: null,
    });
  }

  const rank = { failed: 0, partial: 0, no_heartbeat: 1, stuck: 1, skipped: 2, paused: 3, ended: 3, ok: 4 };
  for (const a of agents) {
    a.routines.sort((x, y) => rank[x.outcome] - rank[y.outcome] || x.job.localeCompare(y.job));
    a.counts = { ok: 0, failed: 0, partial: 0, skipped: 0, no_heartbeat: 0, stuck: 0, paused: 0, ended: 0 };
    for (const r of a.routines) {
      totals.routines++;
      totals[r.outcome]++;
      a.counts[r.outcome]++;
      if (r.cleared) totals.cleared++;
      if (r.flagged) {
        if (!r.note) r.note = 'Flagged as ' + String(r.outcome || '').replace(/_/g, ' ') + '.';
        totals.flagged++;
        flagged.push(r);
      }
    }
  }
  flagged.sort((x, y) => rank[x.outcome] - rank[y.outcome] || x.agent.localeCompare(y.agent));

  return {
    generatedAt: new Date(now).toISOString(),
    generatedAtET: cadenceLib.labelET(now),
    timezone: cadenceLib.TZ,
    summary: totals,
    flagged,
    agents: agents.filter(a => a.routines.length),
    rules: {
      windowDays: cadenceLib.WINDOW_DAYS,
      outcomes: OUTCOMES,
      method: [
        'Each routine is a cadence job with a recurring rhythm. Its latest heartbeat in the last ' + cadenceLib.WINDOW_DAYS + ' days decides the outcome.',
        'failed: the heartbeat says the run failed (status fail, failure, error, timeout, blocked, or an unhandled NEEDS-ATTENTION file). Issues a healthy check reports are not run failures.',
        'skipped: the run itself was skipped (status skipped, summary starting "Skipped", or a heading ending "(Skipped)"). A skipped Slack post is not a skipped run.',
        'no heartbeat: cadence marks the routine late and the last heartbeat did not report a failure. The note says no heartbeat since the last run. A weekday-only routine is not late for a weekend gap.',
        'paused or ended: listed as Paused or Ended in Routine Pauses, or a paused standing row. Never flagged, including a failed last run from before the stop.',
        'heartbeat hold: a latest heartbeat that says the routine is on hold or paused until a date or time is paused until that time plus the normal grace. A hold with no end time, or an end already past, does not hide a flag.',
        'aliases: slugs listed together in 03 - Agents/Coordination/Routine Aliases.md are one routine. A silent alias alone never flags it. Distinct routines stay separate. Names are never merged by similarity.',
        'quiet stop: a routine listed in 03 - Agents/Coordination/Routine Quiet Stops.md may skip a heartbeat when nothing changed, up to its finite silence bound (at most 14 days). Past that bound it still flags. A malformed bound is ignored, so the usual late rule applies.',
        'Handled or resolved markers (HANDLED- file, resolved: true, resolution closed) clear a failed or skipped run, and a later run under a renamed slug clears it too.',
        'Missing or malformed alias, pause, or quiet-stop config fails toward flagging. Every remaining flag shows its reason.',
      ],
    },
  };
}

/**
 * A later run of the same routine under a different slug: same agent, shares the
 * first meaningful name word, runs in the same daily slot (within 60 minutes),
 * and its own cadence job is not itself late, retired or superseded.
 */
function findLaterContinuation(job, last, series, jobsByName) {
  const tokens = meaningful(job.job);
  if (!tokens.length) return null;
  const slot = minuteOfDay(last.ms, last.precision);
  if (slot == null) return null;
  for (const [name, runs] of series) {
    if (name === job.job) continue;
    const other = jobsByName.get(name);
    if (other && ['late', 'retired', 'superseded', 'paused'].includes(other.state)) continue;
    const ot = meaningful(name);
    if (!ot.length || ot[0] !== tokens[0]) continue;
    const laterRuns = runs.filter(r => r.ms > last.ms + 60 * 1000);
    if (!laterRuns.length) continue;
    const slots = laterRuns.map(r => minuteOfDay(r.ms, r.precision)).filter(v => v != null);
    const med = median(slots);
    if (med == null || Math.abs(med - slot) > 60) continue;
    const newest = laterRuns[laterRuns.length - 1];
    if (newest.outcome !== 'ok' && !newest.cleared) continue;
    return { job: name, run: newest };
  }
  return null;
}

/** Summary counts for a set of agent rows (used for ?agent= filters). */
function summarize(agents, flagged) {
  const t = { routines: 0, ok: 0, failed: 0, partial: 0, skipped: 0, no_heartbeat: 0, stuck: 0, paused: 0, ended: 0, flagged: (flagged || []).length, cleared: 0 };
  for (const a of agents || []) for (const r of a.routines || []) {
    t.routines++;
    t[r.outcome]++;
    if (r.cleared) t.cleared++;
  }
  return t;
}

module.exports = { waitingReason, summarize, OUTCOMES, buildRoutineHealth, classifyRun, parseFrontmatter, bodyStatus };
