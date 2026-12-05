'use strict';

/**
 * Alert policy for OverClaw Needs Attention / HB-ERROR.
 *
 * Jimmy's standing rule (My Brains EGO/My Brain's ID.md, "No False Alarms"):
 * an alarm must be verified with fresh evidence, current, unresolved, and
 * actionable. Stale, superseded, retired, already-handled, or "could not
 * message another agent" items are not alarms.
 */

const fs = require('fs');
const path = require('path');

const DEFAULT_POLICY_PATH = path.join(__dirname, '..', 'config', 'retired-jobs.json');
const RESOLVED_MAX_AGE_MS = 48 * 60 * 60 * 1000;

const HANDOFF_RE = /sendtoagent|send[\s-]?to[\s-]?agent|could not message(?: another agent)?|agent handoff|handoff (?:to|for) \w+[^\n]{0,80}?(?:unavailable|failed|skipped)/i;
const BRAIN_OK_RE = /brain entry written|brain write (?:succeeded|ok|worked)|nothing lost/i;
const SUCCESS_STATUS_RE = /^(success|ok)$/i;
const BENIGN_DELIVERY_RE = /^(success|ok|n\/a|na|skipped)$/i;
const FAIL_RE = /fail|error/i;
const RETIRED_STATUS_RE = /^(retired|superseded|decommissioned|inactive|removed|archived)$/i;

function normalizeJob(s) {
  return String(s || '').toLowerCase().replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function stripJobPrefix(s) {
  return normalizeJob(s).replace(/^(daily|bill|codex|weekly|monthly) /, '');
}

function jobsMatch(a, b) {
  const na = normalizeJob(a);
  const nb = normalizeJob(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  if (stripJobPrefix(na) === stripJobPrefix(nb)) return true;
  return false;
}

function agentMatch(value, name) {
  const a = normalizeJob(value);
  const b = normalizeJob(name);
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.split(' ')[0] === b || b.split(' ')[0] === a) return true;
  return a.includes(b) || b.includes(a);
}

function cleanFmVal(v) {
  return String(v == null ? '' : v).replace(/^["']+|["']+$/g, '').trim();
}

// "No error" spellings an agent may write in an `errors` field: empty, [],
// {}, none, n/a, null, nil, "no errors", or a lone dash, in any case. A
// trailing note after the token is fine ("none (known gap)", "[] reviewed
// 12/4", "n/a: nothing to report"), but a word that merely starts a longer
// sentence ("none of the sources responded") is real text.
const NO_ERROR_RE = /^(?:(?:\[\s*\]|\{\s*\})(?:\s.*)?|(?:none|n\/a|na|null|nil|no errors?|-+|\u2014|\u2013)(?:\s*(?:[(\[,;:.\-\u2013\u2014].*)?)?)$/is;

function isNoErrorValue(v) {
  const t = String(v == null ? '' : v).replace(/^["'\s]+|["'\s]+$/g, '');
  return t === '' || NO_ERROR_RE.test(t);
}

function isHandoffOnlyIssue(fm) {
  const err = cleanFmVal(fm && fm.errors);
  const delivery = cleanFmVal(fm && fm.delivery_status);
  const summary = cleanFmVal(fm && fm.output_summary);
  const blob = [err, delivery, summary].join('\n');
  if (!HANDOFF_RE.test(blob)) return false;
  if (isNoErrorValue(err)) return true;
  // Split on common heartbeat clause separators so a real second issue
  // still counts, while "SendToAgent ... unavailable; Brain entry written"
  // stays handoff-only.
  const clauses = err.split(/[;|/]+/).map(s => s.trim()).filter(Boolean);
  return clauses.every(clause => HANDOFF_RE.test(clause) || BRAIN_OK_RE.test(clause));
}

function statusIsSuccess(statVal) {
  return SUCCESS_STATUS_RE.test(cleanFmVal(statVal));
}

function deliveryIsBenign(dlStatVal) {
  const v = cleanFmVal(dlStatVal);
  return !v || BENIGN_DELIVERY_RE.test(v);
}

function parseResolution(fm) {
  const resStatus = cleanFmVal(fm && fm.resolution_status).toLowerCase();
  const resolvedFlag = cleanFmVal(fm && fm.resolved).toLowerCase() === 'true'
    || resStatus === 'dispatched'
    || resStatus === 'closed';
  return {
    resolvedFlag,
    closed: resStatus === 'closed',
    resStatus: resStatus || null,
    resolvedAt: cleanFmVal(fm && (fm.resolved_at || fm.resolution_closed_at || fm.resolution_dispatched_at)) || null,
    resolvedBy: cleanFmVal(fm && (fm.resolved_by || fm.resolution_closed_by || (
      resStatus === 'dispatched' && fm.resolution_agent
        ? `Dispatched to ${fm.resolution_agent}` : ''
    ))) || null,
    resolutionNote: cleanFmVal(fm && fm.resolution_note) || null,
  };
}

function parseTimestamp(value) {
  if (!value) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  // Heartbeat entry.date is often YYYY-MM-DDTHH:MM (no zone). Treat as local.
  const normalized = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(raw) ? raw + ':00' : raw;
  const ms = Date.parse(normalized);
  return Number.isNaN(ms) ? null : ms;
}

function isResolvedAgedOut(resolution, nowMs, maxAgeMs = RESOLVED_MAX_AGE_MS) {
  if (!resolution || !resolution.resolvedFlag) return false;
  const ts = parseTimestamp(resolution.resolvedAt);
  if (ts == null) return false;
  return (nowMs - ts) > maxAgeMs;
}

function loadRetiredPolicy(policyPath) {
  const file = policyPath || DEFAULT_POLICY_PATH;
  const empty = { jobs: [], agents: [], keepAlerting: [], path: file };
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      jobs: Array.isArray(parsed.jobs) ? parsed.jobs : [],
      agents: Array.isArray(parsed.agents) ? parsed.agents : [],
      keepAlerting: Array.isArray(parsed.keepAlerting) ? parsed.keepAlerting : [],
      path: file,
    };
  } catch {
    return empty;
  }
}

function parseDecommissionedAgents(registryText) {
  const text = String(registryText || '');
  const start = text.search(/^## Decommissioned Agents\s*$/m);
  if (start < 0) return [];
  const rest = text.slice(start);
  const endMatch = rest.slice(3).search(/\n## /);
  const section = endMatch >= 0 ? rest.slice(0, endMatch + 3) : rest;
  const agents = [];
  for (const line of section.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('|')) continue;
    if (/^\|[\s\-:|]+\|/.test(trimmed)) continue;
    const cells = trimmed.replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
    const name = (cells[0] || '').replace(/\*\*/g, '').trim();
    if (!name || /^(agent)$/i.test(name)) continue;
    agents.push({
      agent: name,
      status: 'retired',
      reason: (cells[3] || cells[2] || 'Decommissioned in Agent Registry').trim(),
    });
  }
  return agents;
}

/**
 * Retired agents named in the registry's swarm directory table: rows whose
 * Status cell reads retired or decommissioned. The Decommissioned Agents
 * section is read separately by parseDecommissionedAgents.
 */
function parseRetiredDirectoryAgents(registryText) {
  const text = String(registryText || '');
  const agents = [];
  const seen = new Set();
  let nickCol = -1;
  let statusCol = -1;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('|')) { nickCol = -1; statusCol = -1; continue; }
    if (/^\|[\s\-:|]+\|/.test(trimmed)) continue;
    const cells = trimmed.replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
    if (nickCol < 0) {
      const lower = cells.map(c => c.toLowerCase());
      nickCol = lower.indexOf('nickname');
      statusCol = lower.indexOf('status');
      continue;
    }
    if (statusCol < 0 || statusCol >= cells.length) continue;
    const status = cells[statusCol];
    if (!/retired|decommission/i.test(status)) continue;
    const name = (cells[nickCol] || '').replace(/\[\[#?([^\]|]+)(?:\|([^\]]+))?\]\]/, (m, a, b) => b || a)
      .replace(/\*\*/g, '').trim();
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    agents.push({ agent: name, status: 'retired', reason: `Agent ${name} is retired in the Agent Registry.` });
  }
  return agents;
}

function matchRetired(fm, ctx, policy) {
  const job = (fm && fm.job) || (ctx && ctx.type) || (ctx && ctx.job) || '';
  const machine = (fm && fm.machine) || (ctx && ctx.machine) || '';
  const agent = (fm && fm.agent) || (ctx && ctx.agent) || '';
  const jobStatus = cleanFmVal(fm && (fm.job_status || fm.jobStatus)).toLowerCase();
  if (RETIRED_STATUS_RE.test(jobStatus)) {
    return {
      match: true,
      status: jobStatus,
      reason: cleanFmVal(fm && (fm.job_status_reason || fm.resolution_note)) || `Job marked ${jobStatus} in heartbeat frontmatter.`,
    };
  }

  const jobs = (policy && policy.jobs) || [];
  for (const row of jobs) {
    if (!jobsMatch(job, row.job) && !jobsMatch(ctx && ctx.type, row.job)) continue;
    if (row.machine && !agentMatch(machine, row.machine) && !agentMatch(ctx && ctx.machine, row.machine)) continue;
    if (row.agent && !agentMatch(agent, row.agent) && !agentMatch(ctx && ctx.agent, row.agent)) continue;
    return {
      match: true,
      status: row.status || 'retired',
      reason: row.reason || `Job ${row.job} is ${row.status || 'retired'}.`,
    };
  }

  const agents = (policy && policy.agents) || [];
  // Jobs on keepAlerting belong to a host service, not the retired agent that
  // shares its name, so a failure there still alarms.
  const keep = (policy && policy.keepAlerting) || [];
  const keepsAlerting = keep.some(j => jobsMatch(job, j) || jobsMatch(ctx && ctx.type, j));
  for (const row of keepsAlerting ? [] : agents) {
    if (agentMatch(agent, row.agent) || agentMatch(machine, row.agent) || agentMatch(ctx && ctx.machine, row.agent)) {
      return {
        match: true,
        status: row.status || 'retired',
        reason: row.reason || `Agent ${row.agent} is ${row.status || 'retired'}.`,
      };
    }
  }

  const standing = (ctx && ctx.standingJobs) || [];
  for (const row of standing) {
    if (!jobsMatch(job, row.job) && !jobsMatch(ctx && ctx.type, row.job)) continue;
    const st = cleanFmVal(row.standing_status || row.status).toLowerCase();
    if (RETIRED_STATUS_RE.test(st)) {
      return {
        match: true,
        status: st,
        reason: row.reason || `Standing task for ${row.job} is ${st}.`,
      };
    }
  }

  return { match: false };
}

/**
 * Classify one heartbeat's frontmatter.
 *
 * @returns {{
 *   actionable: boolean,
 *   isResolved: boolean,
 *   suppress: boolean,
 *   reason: string,
 *   alertDetail: string,
 *   resolution: object,
 * }}
 */
function classifyHeartbeatAlert(fm, ctx = {}) {
  const nowMs = ctx.nowMs != null ? ctx.nowMs : Date.now();
  const raw = fm || {};
  const errVal = cleanFmVal(raw.errors);
  const statVal = cleanFmVal(raw.status);
  const dlStatVal = cleanFmVal(raw.delivery_status);
  const resolution = parseResolution(raw);
  const detail = (isNoErrorValue(errVal) ? '' : errVal)
    || (statVal ? `status: ${raw.status}` : '')
    || (dlStatVal ? `delivery: ${raw.delivery_status}` : '');

  if (ctx.laterSuccess) {
    return {
      actionable: false,
      isResolved: true,
      suppress: true,
      reason: 'later-success',
      alertDetail: detail,
      resolution,
    };
  }

  if (resolution.resolvedFlag) {
    const aged = isResolvedAgedOut(resolution, nowMs, ctx.resolvedMaxAgeMs);
    return {
      actionable: false,
      isResolved: true,
      suppress: aged,
      reason: aged ? 'resolved-aged-out' : 'explicitly-resolved',
      alertDetail: detail,
      resolution,
    };
  }

  const success = statusIsSuccess(statVal);
  const benignDelivery = deliveryIsBenign(dlStatVal);
  const handoffOnly = isHandoffOnlyIssue(raw);
  if (success && (benignDelivery || handoffOnly)) {
    return {
      actionable: false,
      isResolved: false,
      suppress: true,
      reason: handoffOnly ? 'handoff-only' : 'successful-run',
      alertDetail: detail,
      resolution,
    };
  }

  const hasError = (!success && !isNoErrorValue(errVal))
    || FAIL_RE.test(statVal)
    || FAIL_RE.test(dlStatVal);

  if (!hasError) {
    return {
      actionable: false,
      isResolved: false,
      suppress: true,
      reason: 'clean',
      alertDetail: detail,
      resolution,
    };
  }

  // Retired/superseded only applies to would-be errors, and only when the
  // heartbeat is from the retired host/agent. Replacement jobs that reused
  // the same job name still alarm if they fail.
  const retired = matchRetired(raw, ctx, ctx.policy);
  if (retired.match) {
    // Age out unstamped retired alerts by the heartbeat date after 48h.
    const entryMs = parseTimestamp(ctx.date || raw.timestamp || raw.written_at);
    const aged = entryMs != null && (nowMs - entryMs) > (ctx.resolvedMaxAgeMs || RESOLVED_MAX_AGE_MS);
    return {
      actionable: false,
      isResolved: true,
      suppress: aged,
      reason: aged ? 'retired-aged-out' : 'retired-or-superseded',
      alertDetail: detail,
      resolution: {
        ...resolution,
        resolvedFlag: true,
        resolvedBy: resolution.resolvedBy || 'alert-policy',
        resolutionNote: resolution.resolutionNote || retired.reason,
      },
      retired,
    };
  }

  return {
    actionable: true,
    isResolved: false,
    suppress: false,
    reason: 'actionable-failure',
    alertDetail: detail,
    resolution,
  };
}

module.exports = {
  isNoErrorValue,
  RESOLVED_MAX_AGE_MS,
  DEFAULT_POLICY_PATH,
  normalizeJob,
  jobsMatch,
  isHandoffOnlyIssue,
  statusIsSuccess,
  deliveryIsBenign,
  parseResolution,
  isResolvedAgedOut,
  loadRetiredPolicy,
  parseDecommissionedAgents,
  parseRetiredDirectoryAgents,
  matchRetired,
  classifyHeartbeatAlert,
};
