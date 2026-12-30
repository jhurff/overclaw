/**
 * Slim /api/swarm/summary payloads for the Reactor and /swarm screens.
 * Full board / heartbeats stay available via paginated read-only endpoints.
 * Pass detail=1 on summary or taskboard to keep extra task and registry fields.
 */

const DONE_CAP = 20;
const NOTES_CAP = 20;
const PREVIEW_CAP = 5;
const SUMMARY_TASK_KEYS = ['taskId', 'title', 'agent', 'reason', 'isStuck', 'stuckClass', 'shortName'];
const NOTE_MAX = 240;
const TEXT_MAX = 200;
const AGENT_MAX = 120;

/** Fields the swarm UI and OCFeed roster actually read. */
const TASK_KEYS = [
  'taskId', 'title', 'agent', 'priority', 'deadline', 'created', 'reason',
  'output', 'status', 'link', 'type', 'isStuck', 'stuckClass', 'nextActor',
  'isWaiting', 'waitingUntil', 'groupedUnderEpic', 'epicChildrenCount',
  'stuckReason', 'shortName',
  'stuckBasis', 'remainingGate', 'remainingGateParsed', 'nextActorParsed', 'nextActorDiffersFromOwner',
  'openUntil', 'notStuckReason', 'isEpicRollup', 'epicNextStep', 'epicNextActor', 'childOfEpic', 'standingExcluded',
];

const OPEN_COLUMNS = ['inbox', 'inProgress', 'blocked', 'parked'];

const ALERT_KEYS = [
  'relPath', 'filename', 'type', 'machine', 'subAgent', 'date', 'dateET',
  'alertSource', 'alertDetail', 'isResolved', 'resolutionStatus', 'resolvedAt',
  'resolvedAtET', 'resolvedBy', 'resolutionNote', 'owner', 'ageHours', 'ageLabel',
  'needsOwnerCheck',
  'supersededByPartial', 'currentState', 'currentStateText', 'partialHeartbeat', 'partialDate', 'partialDateET',
  'failCount', 'failNames',
];

const REGISTRY_KEYS = [
  'nickname', 'agent', 'status', 'heartbeats', 'heartbeat', 'machine', 'platform',
  'host', 'type', 'official_title', 'primary_role', 'role',
];

const BRAIN_ACTIVITY_KEYS = ['agent', 'last_ts', 'last_op', 'last_path', 'recent_error'];

function trimText(value, max) {
  const s = value == null ? '' : String(value);
  if (s.length <= max) return s;
  return s.slice(0, Math.max(0, max - 1)) + '…';
}

function pick(src, keys) {
  const out = {};
  if (!src || typeof src !== 'object') return out;
  for (const key of keys) {
    const v = src[key];
    if (v == null || v === '') continue;
    out[key] = v;
  }
  return out;
}

/** Prefer a short display name when the agent cell is a long wiki/markdown link. */
function slimAgent(agent) {
  const a = String(agent || '');
  if (a.length <= AGENT_MAX) return a;
  const wiki = a.match(/\[\[([^\]|]+)\|([^\]]+)\]\]/);
  if (wiki) return trimText(wiki[2], AGENT_MAX);
  const md = a.match(/\[([^\]]+)\]\([^)]+\)/);
  if (md) return trimText(md[1], AGENT_MAX);
  return trimText(a, AGENT_MAX);
}

function slimTask(task, keys) {
  if (!task || typeof task !== 'object') return task;
  const use = Array.isArray(keys) ? keys : TASK_KEYS;
  const out = {};
  for (const key of use) {
    const v = task[key];
    if (v == null || v === '') continue;
    if (key === 'agent') out[key] = slimAgent(v);
    else if (key === 'output' || key === 'reason' || key === 'title') out[key] = trimText(v, TEXT_MAX);
    else out[key] = v;
  }
  return out;
}

function slimStanding(standing) {
  const src = standing && typeof standing === 'object' ? standing : {};
  return {
    scheduled: (src.scheduled || []).map(slimTask),
    active: (src.active || []).map(slimTask),
    inactive: (src.inactive || []).map(slimTask),
  };
}

/**
 * Keep open columns + capped Done (Recent) + capped notes; drop docPath and
 * classification noise the screens do not draw.
 */
function slimTaskBoard(board, opts = {}) {
  const src = board && typeof board === 'object' ? board : {};
  const slim = {
    inbox: [],
    inProgress: [],
    blocked: [],
    parked: [],
    done: [],
    notes: [],
    stats: src.stats || {},
    source: src.source,
  };
  for (const col of OPEN_COLUMNS) {
    slim[col] = (src[col] || []).map(slimTask);
  }
  slim.done = (src.done || []).slice(0, DONE_CAP).map(slimTask);
  slim.notes = (src.notes || []).slice(0, NOTES_CAP).map((n) => trimText(n, NOTE_MAX));
  if (src.standing) slim.standing = opts.keepStanding === false ? undefined : slimStanding(src.standing);
  if (slim.standing === undefined) delete slim.standing;
  return slim;
}

function slimAlert(alert) {
  return pick(alert, ALERT_KEYS);
}

function slimRegistryAgent(agent) {
  return pick(agent, REGISTRY_KEYS);
}

function slimLastHeartbeat(map) {
  const out = {};
  for (const [key, hb] of Object.entries(map || {})) {
    if (!hb || typeof hb !== 'object') continue;
    const row = {};
    if (hb.date) row.date = hb.date;
    if (hb.machine) row.machine = hb.machine;
    if (hb.subAgent) row.subAgent = hb.subAgent;
    out[key] = row;
  }
  return out;
}

function slimBrainActivity(rows) {
  return (rows || []).map((r) => pick(r, BRAIN_ACTIVITY_KEYS));
}

function slimHeatmap(heatmap) {
  const src = heatmap && typeof heatmap === 'object' ? heatmap : { days: [], agents: [] };
  return {
    days: src.days || [],
    agents: (src.agents || []).map((a) => ({
      name: a.name,
      color: a.color,
      counts: a.counts || [],
    })),
  };
}

/**
 * Summary heartbeats: latest per agent/job only (lastHeartbeat). The full
 * list stays on GET /api/swarm/heartbeats.
 */
function buildSummaryPayload(input, opts = {}) {
  const { summarizeAlertCounts } = require('./alertTriage');
  const detail = !!opts.detail;
  const taskBoard = slimTaskBoard(input.taskBoard, { keepStanding: detail });
  if (!detail) {
    // /swarm draws stats and the first open-column titles. The feed roster
    // reads inProgress agent + title. Standing and notes live elsewhere.
    delete taskBoard.standing;
    taskBoard.parked = [];
    taskBoard.notes = [];
    taskBoard.inbox = (taskBoard.inbox || []).slice(0, PREVIEW_CAP).map((t) => slimTask(t, SUMMARY_TASK_KEYS));
    taskBoard.blocked = (taskBoard.blocked || []).slice(0, PREVIEW_CAP).map((t) => slimTask(t, SUMMARY_TASK_KEYS));
    taskBoard.done = (taskBoard.done || []).slice(0, PREVIEW_CAP).map((t) => slimTask(t, SUMMARY_TASK_KEYS));
    taskBoard.inProgress = (taskBoard.inProgress || []).map((t) => slimTask(t, SUMMARY_TASK_KEYS));
  }
  const alerts = (input.alerts || []).map((a) => (detail ? a : slimAlert(a)));
  const payload = {
    taskBoard,
    agents: detail ? (input.agents || []) : (input.agents || []).map(slimRegistryAgent),
    heatmap: slimHeatmap(input.heatmap),
    alerts,
    alertCounts: input.alertCounts || summarizeAlertCounts(alerts),
    lastHeartbeat: detail ? (input.lastHeartbeat || {}) : slimLastHeartbeat(input.lastHeartbeat),
    brainActivity: detail ? (input.brainActivity || []) : slimBrainActivity(input.brainActivity),
  };
  if (detail) payload.brainStats = input.brainStats ?? null;
  if (detail) payload.detail = true;
  return payload;
}

function slimTaskBoardEndpoint(taskBoard, opts = {}) {
  const detail = !!opts.detail;
  if (detail) return taskBoard;
  const slim = {
    stats: taskBoard.stats || {},
    source: taskBoard.source,
    standing: slimStanding(taskBoard.standing),
    inbox: (taskBoard.inbox || []).map(slimTask),
    inProgress: (taskBoard.inProgress || []).map(slimTask),
    blocked: (taskBoard.blocked || []).map(slimTask),
    parked: (taskBoard.parked || []).map(slimTask),
    done: (taskBoard.done || []).map(slimTask),
    notes: (taskBoard.notes || []).map((n) => trimText(n, NOTE_MAX)),
  };
  return slim;
}

function paginate(items, { cursor = 0, limit = 50 } = {}) {
  const list = Array.isArray(items) ? items : [];
  const start = Math.max(0, Number(cursor) || 0);
  const size = Math.min(200, Math.max(1, Number(limit) || 50));
  const slice = list.slice(start, start + size);
  const next = start + size < list.length ? start + size : null;
  return { items: slice, cursor: start, limit: size, total: list.length, nextCursor: next };
}

const SUMMARY_SIZE_BUDGET = 120 * 1024;
const SUMMARY_LIVE_BUDGET = 30 * 1024;
const CADENCE_LIVE_BUDGET = 35 * 1024;
const TASKBOARD_LIVE_BUDGET = 50 * 1024;

module.exports = {
  DONE_CAP,
  NOTES_CAP,
  NOTE_MAX,
  PREVIEW_CAP,
  SUMMARY_SIZE_BUDGET,
  SUMMARY_LIVE_BUDGET,
  CADENCE_LIVE_BUDGET,
  TASKBOARD_LIVE_BUDGET,
  slimTask,
  slimTaskBoard,
  slimAgent,
  slimAlert,
  slimStanding,
  buildSummaryPayload,
  slimTaskBoardEndpoint,
  paginate,
};
