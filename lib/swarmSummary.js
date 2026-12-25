/**
 * Slim /api/swarm/summary payloads for the Reactor and /swarm screens.
 * Full board + heartbeats stay available via paginated read-only endpoints.
 */

const DONE_CAP = 20;
const NOTES_CAP = 20;
const NOTE_MAX = 240;
const TEXT_MAX = 200;
const AGENT_MAX = 120;

/** Fields the swarm UI and OCFeed roster actually read. */
const TASK_KEYS = [
  'taskId', 'title', 'agent', 'priority', 'deadline', 'created', 'reason',
  'output', 'status', 'link', 'type', 'isStuck', 'stuckClass', 'nextActor',
  'isWaiting', 'waitingUntil', 'groupedUnderEpic', 'epicChildrenCount',
  'stuckReason', 'shortName',
];

const OPEN_COLUMNS = ['inbox', 'inProgress', 'blocked', 'parked'];

function trimText(value, max) {
  const s = value == null ? '' : String(value);
  if (s.length <= max) return s;
  return s.slice(0, Math.max(0, max - 1)) + '…';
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

function slimTask(task) {
  if (!task || typeof task !== 'object') return task;
  const out = {};
  for (const key of TASK_KEYS) {
    const v = task[key];
    if (v == null || v === '') continue;
    if (key === 'agent') out[key] = slimAgent(v);
    else if (key === 'output' || key === 'reason' || key === 'title') out[key] = trimText(v, TEXT_MAX);
    else out[key] = v;
  }
  return out;
}

/**
 * Keep open columns + capped Done (Recent) + capped notes; drop docPath and
 * classification noise the screens do not draw.
 */
function slimTaskBoard(board) {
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
  if (src.standing) slim.standing = src.standing;
  return slim;
}

/**
 * Summary heartbeats: latest per agent/job only (lastHeartbeat). The full
 * list stays on GET /api/swarm/heartbeats.
 */
function buildSummaryPayload(input) {
  const { summarizeAlertCounts } = require('./alertTriage');
  const taskBoard = slimTaskBoard(input.taskBoard);
  const alerts = input.alerts || [];
  return {
    taskBoard,
    agents: input.agents || [],
    heatmap: input.heatmap || { days: [], agents: [] },
    alerts,
    alertCounts: input.alertCounts || summarizeAlertCounts(alerts),
    lastHeartbeat: input.lastHeartbeat || {},
    brainStats: input.brainStats ?? null,
    brainActivity: input.brainActivity || [],
  };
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

module.exports = {
  DONE_CAP,
  NOTES_CAP,
  NOTE_MAX,
  SUMMARY_SIZE_BUDGET,
  slimTask,
  slimTaskBoard,
  slimAgent,
  buildSummaryPayload,
  paginate,
};
