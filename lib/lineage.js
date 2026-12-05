'use strict';

/**
 * Instruction lineage, friction log and agency scale.
 *
 * Three record types live in brain.db next to the documents:
 *   - instructions: what an agent was told, on which channel, by whom. A relay
 *     hop is its own instruction with parent_id pointing upstream, so every
 *     hop traces back to root_id (the original words).
 *   - executions: one unit of agent work against an instruction. Carries
 *     root_instruction_id, parent_id (parent execution or the instruction),
 *     the 0-5 agency score with a one-line reason, and the inference count.
 *   - friction: conflict / contradiction / confusion entries on an execution.
 *     Friction is display-only. Nothing here raises alerts, heartbeat
 *     warnings or notifications, and this module must not import any of them.
 *
 * Backfilled rows are marked origin='backfill' and list every derived field
 * in inferred_fields. Values that cannot be derived stay null.
 */

const crypto = require('crypto');
const { canonicalAgent } = require('./agents');

// Historical assignee strings that should fold into a registry name.
const AGENT_ALIASES = Object.freeze({
  'grok-bot-peter': 'peter',
});

const CHANNELS = ['typed', 'voice', 'relayed', 'routine', 'unknown'];
const WRITE_CHANNELS = ['typed', 'voice', 'relayed', 'routine'];
const FRICTION_KINDS = ['conflict', 'contradiction', 'confusion'];
const RESOLVERS = ['agent_guess', 'asked_jimmy', 'rule_applied', 'unresolved'];
const STATUSES = ['running', 'done', 'blocked', 'cancelled'];

const AGENCY_SCALE = [
  { score: 0, label: 'Verbatim', help: 'Exactly what was said, no interpretation.' },
  { score: 1, label: 'Clarified', help: 'Trivial interpretation such as format or obvious defaults.' },
  { score: 2, label: 'Inferred', help: 'Filled gaps from context or memory.' },
  { score: 3, label: 'Judgment', help: 'Chose between real options or tradeoffs without asking.' },
  { score: 4, label: 'Self-directed', help: 'Widened scope or spawned subtasks beyond the literal ask, within delegation.' },
  { score: 5, label: 'Autonomous', help: 'Acted with no direct instruction (own initiative or routine).' },
];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS lineage_instructions (
  id            TEXT PRIMARY KEY,
  root_id       TEXT NOT NULL,
  parent_id     TEXT,
  channel       TEXT NOT NULL,
  issued_by     TEXT,
  recipient     TEXT,
  raw_text      TEXT,
  summary       TEXT,
  source_ref    TEXT,
  task_id       TEXT,
  issued_at     INTEGER,
  recorded_by   TEXT NOT NULL,
  origin        TEXT NOT NULL DEFAULT 'api',
  inferred_fields TEXT NOT NULL DEFAULT '[]',
  meta          TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_li_root    ON lineage_instructions(root_id);
CREATE INDEX IF NOT EXISTS idx_li_channel ON lineage_instructions(channel);
CREATE INDEX IF NOT EXISTS idx_li_issued  ON lineage_instructions(issued_at DESC);

CREATE TABLE IF NOT EXISTS lineage_executions (
  id                  TEXT PRIMARY KEY,
  instruction_id      TEXT,
  root_instruction_id TEXT,
  parent_id           TEXT,
  agent               TEXT NOT NULL,
  title               TEXT,
  status              TEXT NOT NULL DEFAULT 'running',
  agency_score        INTEGER,
  agency_reason       TEXT,
  inference_count     INTEGER,
  assumptions         TEXT NOT NULL DEFAULT '[]',
  task_id             TEXT,
  refs                TEXT NOT NULL DEFAULT '[]',
  started_at          INTEGER,
  ended_at            INTEGER,
  recorded_by         TEXT NOT NULL,
  origin              TEXT NOT NULL DEFAULT 'api',
  inferred_fields     TEXT NOT NULL DEFAULT '[]',
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_le_root   ON lineage_executions(root_instruction_id);
CREATE INDEX IF NOT EXISTS idx_le_agent  ON lineage_executions(agent);
CREATE INDEX IF NOT EXISTS idx_le_parent ON lineage_executions(parent_id);

CREATE TABLE IF NOT EXISTS lineage_friction (
  id                  TEXT PRIMARY KEY,
  execution_id        TEXT NOT NULL,
  root_instruction_id TEXT,
  agent               TEXT NOT NULL,
  kind                TEXT NOT NULL,
  what                TEXT NOT NULL,
  resolution          TEXT,
  resolved_by         TEXT NOT NULL DEFAULT 'unresolved',
  rule_ref            TEXT,
  occurred_at         INTEGER NOT NULL,
  recorded_by         TEXT NOT NULL,
  origin              TEXT NOT NULL DEFAULT 'api',
  created_at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lf_exec ON lineage_friction(execution_id);
CREATE INDEX IF NOT EXISTS idx_lf_root ON lineage_friction(root_instruction_id);
`;

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,119}$/;

class LineageError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

function str(v, max) {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  if (!s) return null;
  return s.length > max ? s.slice(0, max) : s;
}

function toMs(v) {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v === 'number' && Number.isFinite(v)) return v < 1e12 ? Math.round(v * 1000) : Math.round(v);
  const t = Date.parse(String(v));
  if (Number.isNaN(t)) throw new LineageError('bad timestamp: ' + String(v).slice(0, 40));
  return t;
}

function newId(prefix) {
  const d = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  return `${prefix}-${d}-${crypto.randomBytes(4).toString('hex')}`;
}

function checkId(id, what) {
  if (!ID_RE.test(id)) throw new LineageError(`${what} must be 1-120 chars of letters, digits, colon, dot, dash or underscore`);
  return id;
}

function jsonList(v, maxItems, maxLen) {
  if (v === undefined || v === null) return [];
  const arr = Array.isArray(v) ? v : [v];
  return arr.slice(0, maxItems).map((x) => {
    if (x && typeof x === 'object') return JSON.stringify(x).slice(0, maxLen);
    return String(x).slice(0, maxLen);
  }).filter(Boolean);
}

function parseJson(s, fallback) {
  if (!s) return fallback;
  try { return JSON.parse(s); } catch { return fallback; }
}

function aliasAgent(raw) {
  const s = canonicalAgent(raw);
  if (s === 'unknown') return 'unknown';
  return AGENT_ALIASES[s] || s;
}

function agentName(raw) {
  const s = aliasAgent(raw);
  return s === 'unknown' ? null : s.slice(0, 60);
}

/** Reject unknown filter values instead of ignoring them. */
function parseListQuery(opts = {}) {
  const out = { ...opts };
  if (opts.channel) {
    const channel = String(opts.channel).toLowerCase();
    if (!CHANNELS.includes(channel)) throw new LineageError('channel must be one of ' + CHANNELS.join(', '));
    out.channel = channel;
  }
  if (opts.origin) {
    const origin = String(opts.origin).toLowerCase();
    if (origin !== 'api' && origin !== 'backfill') throw new LineageError('origin must be api or backfill');
    out.origin = origin;
  }
  if (opts.kind) {
    const kind = String(opts.kind).toLowerCase();
    if (!FRICTION_KINDS.includes(kind)) throw new LineageError('kind must be one of ' + FRICTION_KINDS.join(', '));
    out.kind = kind;
  }
  if (opts.resolved_by) {
    const rb = String(opts.resolved_by).toLowerCase();
    if (!RESOLVERS.includes(rb)) throw new LineageError('resolved_by must be one of ' + RESOLVERS.join(', '));
    out.resolved_by = rb;
  }
  if (opts.agent) out.agent = aliasAgent(opts.agent);
  return out;
}

function remapAgentAliases(db) {
  let changed = 0;
  const run = db.transaction(() => {
    for (const [from, to] of Object.entries(AGENT_ALIASES)) {
      changed += db.prepare('UPDATE lineage_executions SET agent = ? WHERE agent = ?').run(to, from).changes;
      changed += db.prepare('UPDATE lineage_friction SET agent = ? WHERE agent = ?').run(to, from).changes;
      changed += db.prepare('UPDATE lineage_instructions SET recipient = ? WHERE recipient = ?').run(to, from).changes;
      changed += db.prepare('UPDATE lineage_instructions SET issued_by = ? WHERE issued_by = ?').run(to, from).changes;
    }
  });
  run();
  return changed;
}

function scoreOf(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 5) throw new LineageError('agency_score must be an integer 0-5');
  return n;
}

function countOf(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 10000) throw new LineageError('inference_count must be a whole number');
  return n;
}

class LineageStore {
  /** @param {import('better-sqlite3').Database} db */
  constructor(db, { now = () => Date.now() } = {}) {
    if (!db) throw new Error('LineageStore: db required');
    this.db = db;
    this.now = now;
    this.db.exec(SCHEMA);
    remapAgentAliases(this.db);
  }

  // ── Writes ──────────────────────────────────────────────────────────────

  getInstruction(id) {
    const r = this.db.prepare('SELECT * FROM lineage_instructions WHERE id = ?').get(id);
    return r ? this._ins(r) : null;
  }

  getExecution(id) {
    const r = this.db.prepare('SELECT * FROM lineage_executions WHERE id = ?').get(id);
    return r ? this._exe(r) : null;
  }

  /**
   * Create or update an instruction. Updating keeps fields not sent.
   * root_id is never accepted from the caller: it is the parent's root, or
   * the record's own id when there is no parent.
   */
  upsertInstruction(body, { recordedBy, origin = 'api', inferred = [] } = {}) {
    const b = body || {};
    const id = b.id ? checkId(String(b.id).trim(), 'id') : newId('ins');
    const prev = this.getInstruction(id);
    const t = this.now();

    let channel = str(b.channel, 20);
    if (channel) channel = channel.toLowerCase();
    if (!channel && !prev) throw new LineageError('channel is required: ' + WRITE_CHANNELS.join(', '));
    const allowed = origin === 'backfill' ? CHANNELS : WRITE_CHANNELS;
    if (channel && !allowed.includes(channel)) throw new LineageError('channel must be one of ' + allowed.join(', '));

    const parentId = b.parent_id !== undefined ? str(b.parent_id, 120) : (prev ? prev.parent_id : null);
    if (prev && parentId !== prev.parent_id) {
      const kids = this.db.prepare('SELECT COUNT(*) AS n FROM lineage_instructions WHERE parent_id = ?').get(id).n
        + this.db.prepare('SELECT COUNT(*) AS n FROM lineage_executions WHERE instruction_id = ? OR parent_id = ?').get(id, id).n;
      if (kids > 0) throw new LineageError('parent_id cannot change once other records trace to this instruction', 409);
    }
    let rootId = id;
    if (parentId) {
      if (parentId === id) throw new LineageError('parent_id cannot be the record itself');
      const parent = this.getInstruction(parentId);
      if (!parent) throw new LineageError('parent_id not found: ' + parentId, 404);
      if (parent.root_id === id) throw new LineageError('parent_id would create a cycle');
      rootId = parent.root_id;
    }
    const rawText = b.raw_text !== undefined ? str(b.raw_text, 20000) : (prev ? prev.raw_text : null);
    const row = {
      id,
      root_id: rootId,
      parent_id: parentId,
      channel: channel || prev.channel,
      issued_by: b.issued_by !== undefined ? (agentName(b.issued_by) || str(b.issued_by, 60)) : (prev ? prev.issued_by : null),
      recipient: b.recipient !== undefined ? agentName(b.recipient) : (prev ? prev.recipient : null),
      raw_text: rawText,
      summary: b.summary !== undefined ? str(b.summary, 500) : (prev ? prev.summary : null),
      source_ref: b.source_ref !== undefined ? str(b.source_ref, 200) : (prev ? prev.source_ref : null),
      task_id: b.task_id !== undefined ? str(b.task_id, 80) : (prev ? prev.task_id : null),
      issued_at: b.issued_at !== undefined ? toMs(b.issued_at) : (prev ? prev.issued_at : t),
      recorded_by: prev ? prev.recorded_by : recordedBy,
      origin: prev ? prev.origin : origin,
      inferred_fields: JSON.stringify(jsonList(b.inferred_fields !== undefined ? b.inferred_fields : (prev ? prev.inferred_fields : inferred), 20, 40)),
      meta: b.meta !== undefined ? JSON.stringify(b.meta).slice(0, 4000) : (prev ? JSON.stringify(prev.meta || null) : null),
      created_at: prev ? prev.created_at : t,
      updated_at: t,
    };
    if (!row.raw_text && !row.summary) throw new LineageError('raw_text (the original words or transcript) or summary is required');
    this.db.prepare(`INSERT INTO lineage_instructions
      (id, root_id, parent_id, channel, issued_by, recipient, raw_text, summary, source_ref, task_id, issued_at,
       recorded_by, origin, inferred_fields, meta, created_at, updated_at)
      VALUES (@id, @root_id, @parent_id, @channel, @issued_by, @recipient, @raw_text, @summary, @source_ref, @task_id, @issued_at,
       @recorded_by, @origin, @inferred_fields, @meta, @created_at, @updated_at)
      ON CONFLICT(id) DO UPDATE SET root_id=excluded.root_id, parent_id=excluded.parent_id, channel=excluded.channel,
       issued_by=excluded.issued_by, recipient=excluded.recipient, raw_text=excluded.raw_text, summary=excluded.summary,
       source_ref=excluded.source_ref, task_id=excluded.task_id, issued_at=excluded.issued_at,
       inferred_fields=excluded.inferred_fields, meta=excluded.meta, updated_at=excluded.updated_at`).run(row);
    return this.getInstruction(id);
  }

  /**
   * Create or update an execution. instruction_id ties it to what the agent
   * was told; root_instruction_id is then taken from that instruction. A
   * sub-action passes parent_id = the parent execution and inherits its root.
   */
  upsertExecution(body, { recordedBy, origin = 'api', inferred = [] } = {}) {
    const b = body || {};
    const id = b.id ? checkId(String(b.id).trim(), 'id') : newId('exe');
    const prev = this.getExecution(id);
    const t = this.now();

    const instructionId = b.instruction_id !== undefined ? str(b.instruction_id, 120) : (prev ? prev.instruction_id : null);
    const parentIdIn = b.parent_id !== undefined ? str(b.parent_id, 120) : (prev ? prev.parent_id : null);
    let root = prev ? prev.root_instruction_id : null;
    let parentId = parentIdIn;
    if (instructionId) {
      const ins = this.getInstruction(instructionId);
      if (!ins) throw new LineageError('instruction_id not found: ' + instructionId, 404);
      root = ins.root_id;
    }
    if (parentIdIn && parentIdIn !== instructionId) {
      if (parentIdIn === id) throw new LineageError('parent_id cannot be the record itself');
      const pe = this.getExecution(parentIdIn);
      const pi = pe ? null : this.getInstruction(parentIdIn);
      if (!pe && !pi) throw new LineageError('parent_id not found: ' + parentIdIn, 404);
      const parentRoot = pe ? pe.root_instruction_id : pi.root_id;
      if (!instructionId) root = parentRoot;
    }
    if (!parentId && instructionId) parentId = instructionId;
    if (!root) throw new LineageError('instruction_id or parent_id is required so the execution traces to a root instruction');

    const agent = b.agent !== undefined ? agentName(b.agent) : (prev ? prev.agent : null);
    let status = b.status !== undefined ? str(b.status, 20) : (prev ? prev.status : 'running');
    status = String(status || 'running').toLowerCase();
    if (!STATUSES.includes(status)) throw new LineageError('status must be one of ' + STATUSES.join(', '));

    const score = b.agency_score !== undefined ? scoreOf(b.agency_score) : (prev ? prev.agency_score : null);
    const reason = b.agency_reason !== undefined ? str(b.agency_reason, 300) : (prev ? prev.agency_reason : null);
    if (score !== null && !reason) throw new LineageError('agency_reason (one line) is required with agency_score');
    const assumptions = b.assumptions !== undefined ? jsonList(b.assumptions, 50, 300) : (prev ? prev.assumptions : []);
    let inference = b.inference_count !== undefined ? countOf(b.inference_count) : (prev ? prev.inference_count : null);
    if (inference === null && b.assumptions !== undefined) inference = assumptions.length;

    const row = {
      id,
      instruction_id: instructionId,
      root_instruction_id: root,
      parent_id: parentId,
      agent: agent || recordedBy,
      title: b.title !== undefined ? str(b.title, 300) : (prev ? prev.title : null),
      status,
      agency_score: score,
      agency_reason: reason,
      inference_count: inference,
      assumptions: JSON.stringify(assumptions),
      task_id: b.task_id !== undefined ? str(b.task_id, 80) : (prev ? prev.task_id : null),
      refs: JSON.stringify(b.refs !== undefined ? jsonList(b.refs, 30, 300) : (prev ? prev.refs : [])),
      started_at: b.started_at !== undefined ? toMs(b.started_at) : (prev ? prev.started_at : t),
      ended_at: b.ended_at !== undefined ? toMs(b.ended_at)
        : (prev && prev.ended_at ? prev.ended_at : (status !== 'running' && origin === 'api' ? t : null)),
      recorded_by: prev ? prev.recorded_by : recordedBy,
      origin: prev ? prev.origin : origin,
      inferred_fields: JSON.stringify(jsonList(b.inferred_fields !== undefined ? b.inferred_fields : (prev ? prev.inferred_fields : inferred), 20, 40)),
      created_at: prev ? prev.created_at : t,
      updated_at: t,
    };
    this.db.prepare(`INSERT INTO lineage_executions
      (id, instruction_id, root_instruction_id, parent_id, agent, title, status, agency_score, agency_reason,
       inference_count, assumptions, task_id, refs, started_at, ended_at, recorded_by, origin, inferred_fields, created_at, updated_at)
      VALUES (@id, @instruction_id, @root_instruction_id, @parent_id, @agent, @title, @status, @agency_score, @agency_reason,
       @inference_count, @assumptions, @task_id, @refs, @started_at, @ended_at, @recorded_by, @origin, @inferred_fields, @created_at, @updated_at)
      ON CONFLICT(id) DO UPDATE SET instruction_id=excluded.instruction_id, root_instruction_id=excluded.root_instruction_id,
       parent_id=excluded.parent_id, agent=excluded.agent, title=excluded.title, status=excluded.status,
       agency_score=excluded.agency_score, agency_reason=excluded.agency_reason, inference_count=excluded.inference_count,
       assumptions=excluded.assumptions, task_id=excluded.task_id, refs=excluded.refs, started_at=excluded.started_at,
       ended_at=excluded.ended_at, inferred_fields=excluded.inferred_fields, updated_at=excluded.updated_at`).run(row);
    return this.getExecution(id);
  }

  /** Append a friction entry to an execution. Display only: never alerts. */
  addFriction(body, { recordedBy, origin = 'api' } = {}) {
    const b = body || {};
    const executionId = str(b.execution_id, 120);
    if (!executionId) throw new LineageError('execution_id is required');
    const exe = this.getExecution(executionId);
    if (!exe) throw new LineageError('execution_id not found: ' + executionId, 404);
    const kind = String(b.kind || '').toLowerCase();
    if (!FRICTION_KINDS.includes(kind)) throw new LineageError('kind must be one of ' + FRICTION_KINDS.join(', '));
    const what = str(b.what, 2000);
    if (!what) throw new LineageError('what (what happened) is required');
    const resolvedBy = String(b.resolved_by || 'unresolved').toLowerCase();
    if (!RESOLVERS.includes(resolvedBy)) throw new LineageError('resolved_by must be one of ' + RESOLVERS.join(', '));
    const resolution = str(b.resolution, 2000);
    if (resolvedBy !== 'unresolved' && !resolution) throw new LineageError('resolution is required when resolved_by is set');
    const id = b.id ? checkId(String(b.id).trim(), 'id') : newId('frc');
    const t = this.now();
    const row = {
      id,
      execution_id: executionId,
      root_instruction_id: exe.root_instruction_id,
      agent: exe.agent,
      kind,
      what,
      resolution,
      resolved_by: resolvedBy,
      rule_ref: str(b.rule_ref, 200),
      occurred_at: b.occurred_at !== undefined ? toMs(b.occurred_at) : t,
      recorded_by: recordedBy,
      origin,
      created_at: t,
    };
    this.db.prepare(`INSERT INTO lineage_friction
      (id, execution_id, root_instruction_id, agent, kind, what, resolution, resolved_by, rule_ref, occurred_at, recorded_by, origin, created_at)
      VALUES (@id, @execution_id, @root_instruction_id, @agent, @kind, @what, @resolution, @resolved_by, @rule_ref, @occurred_at, @recorded_by, @origin, @created_at)
      ON CONFLICT(id) DO UPDATE SET kind=excluded.kind, what=excluded.what, resolution=excluded.resolution,
       resolved_by=excluded.resolved_by, rule_ref=excluded.rule_ref`).run(row);
    return this._fr(this.db.prepare('SELECT * FROM lineage_friction WHERE id = ?').get(id));
  }

  /**
   * Delete exact record ids and their descendants (child hops, sub-actions
   * and friction). Parents are left alone. Ids must match exactly; wildcards
   * are rejected. This never raises alerts.
   */
  deleteRecords(ids) {
    if (!Array.isArray(ids) || !ids.length) throw new LineageError('ids must be a non-empty array of exact record ids');
    if (ids.length > 50) throw new LineageError('ids is limited to 50 exact ids');
    const unique = [];
    const seen = new Set();
    for (const raw of ids) {
      const id = str(raw, 120);
      if (!id || !ID_RE.test(id)) throw new LineageError('each id must be 1-120 chars of letters, digits, colon, dot, dash or underscore');
      if (!seen.has(id)) { seen.add(id); unique.push(id); }
    }

    const ins = new Set();
    const exe = new Set();
    const fr = new Set();
    const missing = [];

    const addExecutionTree = (id) => {
      const walk = [id];
      while (walk.length) {
        const cur = walk.pop();
        if (exe.has(cur)) continue;
        exe.add(cur);
        for (const r of this.db.prepare('SELECT id FROM lineage_executions WHERE parent_id = ?').all(cur)) walk.push(r.id);
        for (const r of this.db.prepare('SELECT id FROM lineage_friction WHERE execution_id = ?').all(cur)) fr.add(r.id);
      }
    };
    const addInstructionTree = (id) => {
      const walk = [id];
      while (walk.length) {
        const cur = walk.pop();
        if (ins.has(cur)) continue;
        ins.add(cur);
        for (const r of this.db.prepare('SELECT id FROM lineage_instructions WHERE parent_id = ?').all(cur)) walk.push(r.id);
        for (const r of this.db.prepare('SELECT id FROM lineage_executions WHERE instruction_id = ? OR parent_id = ?').all(cur, cur)) {
          addExecutionTree(r.id);
        }
        const rec = this.getInstruction(cur);
        if (rec && rec.root_id === cur) {
          for (const r of this.db.prepare('SELECT id FROM lineage_executions WHERE root_instruction_id = ?').all(cur)) {
            addExecutionTree(r.id);
          }
        }
      }
    };

    for (const id of unique) {
      if (this.getInstruction(id)) addInstructionTree(id);
      else if (this.getExecution(id)) addExecutionTree(id);
      else if (this.db.prepare('SELECT id FROM lineage_friction WHERE id = ?').get(id)) fr.add(id);
      else missing.push(id);
    }

    this.db.transaction(() => {
      for (const id of fr) this.db.prepare('DELETE FROM lineage_friction WHERE id = ?').run(id);
      for (const id of exe) this.db.prepare('DELETE FROM lineage_executions WHERE id = ?').run(id);
      for (const id of ins) this.db.prepare('DELETE FROM lineage_instructions WHERE id = ?').run(id);
    })();

    return {
      deleted: {
        instructions: [...ins].sort(),
        executions: [...exe].sort(),
        friction: [...fr].sort(),
      },
      missing,
    };
  }

  // ── Reads ───────────────────────────────────────────────────────────────

  _ins(r) {
    return { ...r, inferred_fields: parseJson(r.inferred_fields, []), meta: parseJson(r.meta, null) };
  }
  _exe(r) {
    return {
      ...r,
      assumptions: parseJson(r.assumptions, []),
      refs: parseJson(r.refs, []),
      inferred_fields: parseJson(r.inferred_fields, []),
      agency_label: r.agency_score === null || r.agency_score === undefined ? null : AGENCY_SCALE[r.agency_score].label,
    };
  }
  _fr(r) { return r ? { ...r } : null; }

  _filters(raw = {}) {
    const { channel, agent, days, origin } = parseListQuery(raw);
    const where = [];
    const args = {};
    if (channel) { where.push('r.channel = @channel'); args.channel = channel; }
    if (agent && agent !== 'unknown') { where.push('e.agent = @agent'); args.agent = agent; }
    if (origin) { where.push('e.origin = @origin'); args.origin = origin; }
    const d = Number(days);
    if (Number.isFinite(d) && d > 0) { where.push('COALESCE(e.started_at, e.created_at) >= @since'); args.since = this.now() - d * 86400000; }
    return { sql: where.length ? 'WHERE ' + where.join(' AND ') : '', args };
  }

  /** Executions joined to their root instruction's channel. */
  listExecutions(opts = {}) {
    const f = this._filters(opts);
    const limit = Math.min(Math.max(parseInt(opts.limit, 10) || 200, 1), 2000);
    const rows = this.db.prepare(`SELECT e.*, r.channel AS root_channel, i.channel AS direct_channel
      FROM lineage_executions e
      LEFT JOIN lineage_instructions r ON r.id = e.root_instruction_id
      LEFT JOIN lineage_instructions i ON i.id = e.instruction_id
      ${f.sql} ORDER BY COALESCE(e.started_at, e.created_at) DESC LIMIT ${limit}`).all(f.args);
    return rows.map((r) => this._exe(r));
  }

  listRoots(raw = {}) {
    const opts = parseListQuery(raw);
    const where = ['i.parent_id IS NULL'];
    const args = {};
    if (opts.channel) { where.push('i.channel = @channel'); args.channel = opts.channel; }
    if (opts.agent && opts.agent !== 'unknown') {
      where.push('EXISTS (SELECT 1 FROM lineage_executions x WHERE x.root_instruction_id = i.id AND x.agent = @agent)');
      args.agent = opts.agent;
    }
    if (opts.origin) { where.push('i.origin = @origin'); args.origin = opts.origin; }
    const d = Number(opts.days);
    if (Number.isFinite(d) && d > 0) { where.push('COALESCE(i.issued_at, i.created_at) >= @since'); args.since = this.now() - d * 86400000; }
    const limit = Math.min(Math.max(parseInt(opts.limit, 10) || 100, 1), 1000);
    const rows = this.db.prepare(`SELECT i.*,
        (SELECT COUNT(*) FROM lineage_instructions h WHERE h.root_id = i.id AND h.id <> i.id) AS hops,
        (SELECT COUNT(*) FROM lineage_executions x WHERE x.root_instruction_id = i.id) AS executions,
        (SELECT COUNT(*) FROM lineage_friction f WHERE f.root_instruction_id = i.id) AS friction,
        (SELECT MAX(agency_score) FROM lineage_executions x WHERE x.root_instruction_id = i.id) AS max_agency,
        (SELECT GROUP_CONCAT(DISTINCT agent) FROM lineage_executions x WHERE x.root_instruction_id = i.id) AS agents
      FROM lineage_instructions i WHERE ${where.join(' AND ')}
      ORDER BY COALESCE(i.issued_at, i.created_at) DESC LIMIT ${limit}`).all(args);
    return rows.map((r) => ({ ...this._ins(r), agents: r.agents ? r.agents.split(',') : [] }));
  }

  /** Full tree for one root: instruction hops, executions and friction, nested. */
  tree(rootId) {
    let root = this.getInstruction(rootId);
    if (!root) {
      const exe = this.getExecution(rootId);
      root = exe && exe.root_instruction_id ? this.getInstruction(exe.root_instruction_id) : null;
    }
    if (!root) return null;
    if (root.root_id !== root.id) return this.tree(root.root_id);
    const ins = this.db.prepare('SELECT * FROM lineage_instructions WHERE root_id = ? ORDER BY COALESCE(issued_at, created_at)').all(root.id).map((r) => this._ins(r));
    const exe = this.db.prepare('SELECT * FROM lineage_executions WHERE root_instruction_id = ? ORDER BY COALESCE(started_at, created_at)').all(root.id).map((r) => this._exe(r));
    const fr = this.db.prepare('SELECT * FROM lineage_friction WHERE root_instruction_id = ? ORDER BY occurred_at').all(root.id);
    const nodes = new Map();
    for (const i of ins) nodes.set(i.id, { type: 'instruction', record: i, children: [] });
    for (const e of exe) nodes.set(e.id, { type: 'execution', record: e, friction: fr.filter((f) => f.execution_id === e.id), children: [] });
    const top = nodes.get(root.id);
    for (const [id, n] of nodes) {
      if (id === root.id) continue;
      const pid = n.record.parent_id || (n.type === 'execution' ? n.record.instruction_id : null);
      const parent = (pid && nodes.get(pid)) || top;
      parent.children.push(n);
    }
    return { root, tree: top, counts: { hops: ins.length - 1, executions: exe.length, friction: fr.length } };
  }

  listFriction(raw = {}) {
    const opts = parseListQuery(raw);
    const where = [];
    const args = {};
    if (opts.kind) { where.push('f.kind = @kind'); args.kind = opts.kind; }
    if (opts.agent && opts.agent !== 'unknown') { where.push('f.agent = @agent'); args.agent = opts.agent; }
    if (opts.channel) { where.push('r.channel = @channel'); args.channel = opts.channel; }
    if (opts.resolved_by) { where.push('f.resolved_by = @rb'); args.rb = opts.resolved_by; }
    const d = Number(opts.days);
    if (Number.isFinite(d) && d > 0) { where.push('f.occurred_at >= @since'); args.since = this.now() - d * 86400000; }
    const limit = Math.min(Math.max(parseInt(opts.limit, 10) || 200, 1), 2000);
    return this.db.prepare(`SELECT f.*, e.title AS execution_title, r.channel AS root_channel,
        COALESCE(r.raw_text, r.summary) AS root_text
      FROM lineage_friction f
      LEFT JOIN lineage_executions e ON e.id = f.execution_id
      LEFT JOIN lineage_instructions r ON r.id = f.root_instruction_id
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY f.occurred_at DESC LIMIT ${limit}`).all(args);
  }

  /** Agency distribution by agent and by root channel, plus totals. */
  summary(opts = {}) {
    const f = this._filters(opts);
    const rows = this.db.prepare(`SELECT e.agent, COALESCE(r.channel, 'unknown') AS channel, e.agency_score AS score,
        e.inference_count AS inf, e.origin
      FROM lineage_executions e LEFT JOIN lineage_instructions r ON r.id = e.root_instruction_id ${f.sql}`).all(f.args);
    const blank = () => ({ total: 0, scored: 0, unscored: 0, dist: [0, 0, 0, 0, 0, 0], sum: 0, inferences: 0, inferenceKnown: 0 });
    const byAgent = {};
    const byChannel = {};
    const all = blank();
    const add = (b, r) => {
      b.total += 1;
      if (r.score === null || r.score === undefined) b.unscored += 1;
      else { b.scored += 1; b.dist[r.score] += 1; b.sum += r.score; }
      if (r.inf !== null && r.inf !== undefined) { b.inferences += r.inf; b.inferenceKnown += 1; }
    };
    for (const r of rows) {
      add(all, r);
      add(byAgent[r.agent] || (byAgent[r.agent] = blank()), r);
      add(byChannel[r.channel] || (byChannel[r.channel] = blank()), r);
    }
    const fin = (b) => ({
      total: b.total, scored: b.scored, unscored: b.unscored, distribution: b.dist,
      mean: b.scored ? Math.round((b.sum / b.scored) * 100) / 100 : null,
      inferences: b.inferences,
      meanInferences: b.inferenceKnown ? Math.round((b.inferences / b.inferenceKnown) * 100) / 100 : null,
    });
    const fr = this.db.prepare(`SELECT f.kind AS kind, COUNT(*) AS n
      FROM lineage_friction f
      LEFT JOIN lineage_executions e ON e.id = f.execution_id
      LEFT JOIN lineage_instructions r ON r.id = f.root_instruction_id
      ${f.sql} GROUP BY f.kind`).all(f.args);
    const iOpts = parseListQuery(opts);
    const iWhere = [];
    const iArgs = {};
    if (iOpts.channel) { iWhere.push('r.channel = @channel'); iArgs.channel = iOpts.channel; }
    if (iOpts.agent && iOpts.agent !== 'unknown') {
      iWhere.push('EXISTS (SELECT 1 FROM lineage_executions x WHERE x.root_instruction_id = i.root_id AND x.agent = @agent)');
      iArgs.agent = iOpts.agent;
    }
    if (iOpts.origin) { iWhere.push('i.origin = @origin'); iArgs.origin = iOpts.origin; }
    const iDays = Number(iOpts.days);
    if (Number.isFinite(iDays) && iDays > 0) {
      iWhere.push('COALESCE(i.issued_at, i.created_at) >= @since');
      iArgs.since = this.now() - iDays * 86400000;
    }
    const insCh = this.db.prepare(`SELECT i.channel AS channel, COUNT(*) AS n
      FROM lineage_instructions i
      JOIN lineage_instructions r ON r.id = i.root_id
      ${iWhere.length ? 'WHERE ' + iWhere.join(' AND ') : ''}
      GROUP BY i.channel`).all(iArgs);
    return {
      scale: AGENCY_SCALE,
      channels: CHANNELS,
      all: fin(all),
      byAgent: Object.fromEntries(Object.entries(byAgent).sort().map(([k, v]) => [k, fin(v)])),
      byChannel: Object.fromEntries(Object.entries(byChannel).sort().map(([k, v]) => [k, fin(v)])),
      friction: Object.fromEntries(FRICTION_KINDS.map((k) => [k, (fr.find((x) => x.kind === k) || { n: 0 }).n])),
      instructionsByChannel: Object.fromEntries(insCh.map((x) => [x.channel, x.n])),
    };
  }
}

// ── Backfill from Task files ─────────────────────────────────────────────

const TASKS_DIR = '03 - Agents/Coordination/Tasks';
const PEOPLE = new Set(['jimmy']);

function frontmatter(content) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(content || ''));
  if (!m) return null;
  const out = {};
  for (const line of m[1].split(/\r?\n/)) {
    const c = line.indexOf(':');
    if (c <= 0) continue;
    const k = line.slice(0, c).trim();
    let v = line.slice(c + 1).replace(/\s+#.*$/, '').trim().replace(/^["']|["']$/g, '');
    if (k && !(k in out)) out[k] = v;
  }
  return out;
}

/**
 * Channel for a backfilled task, from frontmatter only. Returns
 * { channel, basis }. Anything not clearly stated stays 'unknown'.
 */
function deriveChannel(fm) {
  const src = String(fm.source || '').toLowerCase();
  const req = String(fm.requested_by || '').toLowerCase();
  const tags = String(fm.tags || '').toLowerCase();
  if (/\bvoice\b/.test(src) || /\bvoice\b/.test(tags) || /\bcall\b/.test(src)) return { channel: 'voice', basis: 'source/tags say voice or call' };
  if (req.startsWith('routine') || /\broutine\b/.test(src) || src === 'standing-scorecard') return { channel: 'routine', basis: 'requested_by/source name a routine' };
  if (/-relay\b/.test(src)) return { channel: 'relayed', basis: 'source is an agent relay' };
  if (req && !PEOPLE.has(req) && /^[a-z][a-z0-9-]{1,30}$/.test(req)) return { channel: 'relayed', basis: 'requested by an agent' };
  if (/^t\d+u$/.test(src)) return { channel: 'typed', basis: 'source is a chat message id' };
  return { channel: 'unknown', basis: 'task file does not say how the ask arrived' };
}

function deriveStatus(raw) {
  const s = String(raw || '').toLowerCase().replace(/[\s_-]+/g, ' ').trim();
  if (s.startsWith('done') || s.startsWith('complete')) return 'done';
  if (s.startsWith('blocked')) return 'blocked';
  if (s.startsWith('cancel') || s.startsWith('deleted')) return 'cancelled';
  return 'running';
}

function dateMs(v) {
  if (!v) return null;
  const s = String(v).trim();
  const m = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{1,2}:\d{2}))?/.exec(s);
  if (!m) return null;
  const iso = m[1] + 'T' + (m[2] ? m[2].padStart(5, '0') : '12:00') + ':00-05:00';
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
}

/**
 * Import Task files as root instructions plus one execution each. Idempotent
 * (ids are task:<TASK-ID> and exec:task:<TASK-ID>). Never invents raw text,
 * agency scores or inference counts: those stay null and the view shows
 * them as unscored. Skips rows an agent already wrote through the API.
 */
function backfillFromTasks(store, brainStore, { days = 60 } = {}) {
  if (!brainStore) throw new LineageError('brain store unavailable', 503);
  const since = store.now() - days * 86400000;
  const docs = brainStore.listDir(TASKS_DIR).filter((d) => d.type === 'file' && /^TASK-\d{8}-\d{3}\.md$/.test(d.name));
  remapAgentAliases(store.db);
  const out = { scanned: 0, imported: 0, rewritten: 0, skipped: 0, channels: {} };
  const tx = store.db.transaction(() => {
    for (const d of docs) {
      out.scanned += 1;
      const doc = brainStore.getDoc(d.path);
      const fm = doc && frontmatter(doc.content);
      if (!fm) { out.skipped += 1; continue; }
      const taskId = d.name.replace(/\.md$/, '');
      const created = dateMs(fm.created) || dateMs(taskId.slice(5, 9) + '-' + taskId.slice(9, 11) + '-' + taskId.slice(11, 13));
      if (!created || created < since) { out.skipped += 1; continue; }
      const insId = 'task:' + taskId;
      const exeId = 'exec:task:' + taskId;
      const existing = store.getInstruction(insId);
      if (existing && existing.origin !== 'backfill') { out.skipped += 1; continue; }
      const existedBackfill = !!(existing && existing.origin === 'backfill');
      // An agent already logged this task through the API: drop any earlier
      // backfill rows for it instead of showing the task twice.
      const logged = store.db.prepare("SELECT 1 FROM lineage_instructions WHERE task_id = ? AND origin = 'api' LIMIT 1").get(taskId);
      if (logged) {
        store.db.prepare("DELETE FROM lineage_executions WHERE id = ? AND origin = 'backfill'").run(exeId);
        store.db.prepare("DELETE FROM lineage_instructions WHERE id = ? AND origin = 'backfill'").run(insId);
        out.skipped += 1;
        continue;
      }
      const { channel, basis } = deriveChannel(fm);
      const title = String(fm.title || '').slice(0, 300) || taskId;
      store.upsertInstruction({
        id: insId,
        channel,
        issued_by: fm.requested_by || null,
        recipient: fm.assigned_to || null,
        raw_text: null,
        summary: title,
        source_ref: fm.source || null,
        task_id: taskId,
        issued_at: created,
        inferred_fields: ['channel', 'issued_at'],
        meta: { backfill: 'task-file', channel_basis: basis, minted_by: fm.minted_by || null, note: 'Original words not in the task file; summary is the task title.' },
      }, { recordedBy: 'overclaw', origin: 'backfill' });
      const status = deriveStatus(fm.status);
      const assignee = agentName(fm.assigned_to);
      if (assignee && !PEOPLE.has(assignee)) {
        const existingExe = store.getExecution(exeId);
        if (!existingExe || existingExe.origin === 'backfill') {
          store.upsertExecution({
            id: exeId,
            instruction_id: insId,
            agent: assignee,
            title,
            status,
            task_id: taskId,
            started_at: dateMs(fm.started) || created,
            ended_at: status === 'running' ? null : (dateMs(fm.completed) || null),
            inferred_fields: ['started_at', 'ended_at', 'status'],
          }, { recordedBy: 'overclaw', origin: 'backfill' });
        }
      }
      if (existedBackfill) out.rewritten += 1;
      else out.imported += 1;
      out.channels[channel] = (out.channels[channel] || 0) + 1;
    }
  });
  tx();
  return out;
}

module.exports = {
  LineageStore, LineageError, backfillFromTasks, deriveChannel, frontmatter,
  parseListQuery, aliasAgent, remapAgentAliases, AGENT_ALIASES,
  CHANNELS, WRITE_CHANNELS, FRICTION_KINDS, RESOLVERS, STATUSES, AGENCY_SCALE,
};
