'use strict';

const { agentKey, isSystemSource } = require('./agents');
const { isNoErrorValue } = require('./alertPolicy');
const { stamp: stampConcept } = require('./concepts');

/**
 * Swarm feed: turns BrainStore rows into one readable, de-duplicated event
 * stream for the dashboard and the full activity log.
 *
 * Event shape (all fields always present):
 *   id       stable string, safe to de-duplicate on across polls
 *   ts       epoch ms
 *   type     brain_write | brain_read | brain_search | brain_list
 *            | task_update | heartbeat | alert
 *   agent    lowercase agent key
 *   verb     short badge label (write, read, search, list, task, check-in, alert)
 *   action   finer detail for task_update / alert (claimed, completed, ...), else null
 *   target   short uppercase-friendly label (task id, note title, job name)
 *   summary  one-line description
 *   detail   document path or null (tooltip)
 *   ok       false when the underlying operation failed
 *   version  document version after the write, or null
 *   concept / conceptLabel  byte-sized work bucket (lib/concepts.js)
 */

const { parseHeartbeatFilename, splitDocument } = require('./taskClassification');
const { safePreview, isSensitivePath } = require('./redact');

const TASK_DIR = '03 - Agents/Coordination/Tasks/';
const TASK_BOARD = '03 - Agents/Coordination/Task Board.md';
const HB_ROOT = '08 - QA-and-Monitoring/Heartbeats/';

const MERGE_WINDOW_MS = 2000;   // activity row and version row of one write
const BOARD_FOLD_MS = 5000;     // Task Board write that belongs to a task note write
const TASK_DETAIL_LIMIT = 80;   // newest task writes that get their note inspected
const HB_DETAIL_LIMIT = 300;

const ACTIVE_WINDOW_MS = 15 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const SPARK_MINUTES = 30;

const NOISE_TYPES = ['brain_read', 'brain_list', 'brain_search'];

function baseName(p) {
  const last = String(p || '').split('/').pop() || '';
  return last.replace(/\.md$/i, '');
}

function shortPath(p, keep = 2) {
  const parts = String(p || '').split('/').filter(Boolean);
  if (parts.length <= keep) return parts.join('/');
  return '\u2026/' + parts.slice(-keep).join('/');
}

function clip(text, max = 140) {
  const s = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max - 1).trimEnd() + '\u2026' : s;
}

function stripMd(text) {
  return String(text || '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[`*_]/g, '')
    .trim();
}

/** First readable line of an appended task note, skipping the Agent/Date/From boilerplate. */
function noteGist(chunk) {
  const lines = String(chunk || '').split('\n');
  for (const raw of lines) {
    const line = stripMd(raw).replace(/^#+\s*/, '').trim();
    if (!line || line === '---') continue;
    if (/^(agent|date|from)\s*:/i.test(line)) continue;
    if (/^[a-z_][a-z0-9_]*\s*:\s/.test(line)) continue; // frontmatter-style key: value
    return line.replace(/^[-*\u2022]\s+/, '').replace(/^(output|reason)\s*:\s*/i, '');
  }
  return '';
}

/** Classify an appended task-note heading into a task action. */
function taskActionFromHeading(heading) {
  const h = String(heading || '').toLowerCase();
  if (/claimed/.test(h)) return 'claimed';
  if (/checked in/.test(h)) return 'checked in';
  if (/complete/.test(h)) return 'completed';
  if (/blocked/.test(h)) return 'blocked';
  if (/reassign/.test(h)) return 'reassigned';
  if (/progress note|note/.test(h)) return 'noted';
  return 'updated';
}

function prepared(db, cache, sql) {
  if (!cache.has(sql)) cache.set(sql, db.prepare(sql));
  return cache.get(sql);
}

/** Current content of a document right after the write that created `row`. */
function contentAfterWrite(db, cache, row) {
  if (row.created) {
    const r = prepared(db, cache, 'SELECT content FROM document_versions WHERE id = ?').get(row.id);
    return r ? r.content : '';
  }
  // putDoc snapshots the OLD content as version N, so the new content is version N+1 or the live row.
  const next = prepared(db, cache,
    'SELECT content FROM document_versions WHERE path = ? AND version = ?').get(row.path, row.version + 1);
  if (next) return next.content;
  const live = prepared(db, cache, 'SELECT content FROM documents WHERE path = ?').get(row.path);
  return live ? live.content : '';
}

function contentBeforeWrite(db, cache, row) {
  if (row.created) return '';
  const r = prepared(db, cache, 'SELECT content FROM document_versions WHERE id = ?').get(row.id);
  return r ? r.content : '';
}

const GENERIC_WRITERS = new Set(['unknown', 'mcp', 'agent', 'overclaw']);

/**
 * Who a check-in belongs to. A per-agent folder names the agent. For a machine-level
 * folder, an operator alias wins, then the agent that wrote the file, then the folder.
 */
function heartbeatAgent(rel, savedBy, aliases) {
  const writer = agentKey(savedBy);
  // A system writer (host health, and the like) keeps its own name, even when
  // the file sits in a machine folder that once belonged to a retired agent.
  if (isSystemSource(writer)) return writer;
  const parts = rel.split('/').filter(Boolean);
  const dirs = parts.slice(0, -1);
  if (dirs.length > 1) return agentKey(dirs[dirs.length - 1]);
  if (dirs.length === 1) {
    const key = dirs[0].toLowerCase().replace(/[^a-z0-9]/g, '');
    for (const [from, to] of Object.entries(aliases || {})) {
      const needle = String(from).toLowerCase().replace(/[^a-z0-9]/g, '');
      if (needle && key.includes(needle)) return String(to).toLowerCase();
    }
    return GENERIC_WRITERS.has(writer) ? (key || writer) : writer;
  }
  return writer;
}

function frontmatterField(content, name) {
  const m = String(content || '').slice(0, 2000).match(new RegExp('^' + name + '\\s*:\\s*(.+)$', 'mi'));
  return m ? m[1].replace(/^["']|["']$/g, '').trim() : '';
}

/**
 * Build the unified event list from BrainStore.
 * @param {object} brainStore  BrainStore instance (needs .db)
 * @param {{ sinceMs?: number|null, limit?: number, aliases?: object }} opts
 */
function collectEvents(brainStore, opts = {}) {
  if (!brainStore || !brainStore.db) return [];
  const db = brainStore.db;
  const since = Number.isFinite(opts.sinceMs) ? opts.sinceMs : 0;
  const until = Number.isFinite(opts.untilMs) ? opts.untilMs : Number.MAX_SAFE_INTEGER;
  const limit = Math.min(Math.max(parseInt(opts.limit, 10) || 2000, 1), 5000);
  const aliases = opts.aliases || {};
  const cache = new Map();

  const acts = prepared(db, cache,
    'SELECT id, agent, op, path, ok, ts FROM brain_activity WHERE ts >= ? AND ts <= ? ORDER BY ts DESC LIMIT ?'
  ).all(since, until, limit);
  const vers = prepared(db, cache,
    `SELECT v.id, v.path, v.version, v.saved_at AS ts, v.saved_by AS saved_by, v.change_note AS change_note,
            CASE WHEN v.version = 1 AND d.created_at = v.saved_at THEN 1 ELSE 0 END AS created
       FROM document_versions v LEFT JOIN documents d ON d.path = v.path
      WHERE v.saved_at >= ? AND v.saved_at <= ? ORDER BY v.saved_at DESC LIMIT ?`
  ).all(since, until, limit);

  const events = [];

  // Reads, searches and lists come straight from the activity log.
  const writeActs = new Map(); // agent|path -> [row]
  for (const a of acts) {
    const agent = agentKey(a.agent);
    if (a.op === 'write') {
      const k = agent + '|' + a.path;
      if (!writeActs.has(k)) writeActs.set(k, []);
      writeActs.get(k).push({ row: a, used: false });
      continue;
    }
    const path = a.path || null;
    let type = 'brain_' + a.op;
    let verb = a.op;
    let summary;
    let target;
    if (a.op === 'read') { summary = 'Read ' + shortPath(path); target = baseName(path); }
    else if (a.op === 'search') { summary = path ? 'Searched in ' + shortPath(path) : 'Searched the Brain'; target = path ? baseName(path) : 'BRAIN'; }
    else if (a.op === 'list') { summary = 'Listed ' + (path ? shortPath(path) : 'the Brain root'); target = path ? baseName(path) : 'BRAIN'; }
    else { summary = a.op + (path ? ' ' + shortPath(path) : ''); target = baseName(path) || a.op; }
    events.push({
      id: 'a' + a.id, ts: a.ts, type, agent, verb, action: null,
      target: target || 'BRAIN', summary, detail: path, ok: a.ok !== 0, version: null,
    });
  }

  // Writes: merge the activity row with its version row so one write shows once.
  const writes = [];
  for (const v of vers) {
    const agent = agentKey(v.saved_by);
    let ok = true;
    const list = writeActs.get(agent + '|' + v.path);
    if (list) {
      const hit = list.find(x => !x.used && Math.abs(x.row.ts - v.ts) <= MERGE_WINDOW_MS);
      if (hit) { hit.used = true; ok = hit.row.ok !== 0; }
    }
    writes.push({
      id: 'v' + v.id, rowId: v.id, ts: v.ts, agent, path: v.path, version: v.version,
      created: !!v.created, note: v.change_note, ok, hasVersion: true,
    });
  }
  for (const list of writeActs.values()) {
    for (const x of list) {
      if (x.used) continue;
      writes.push({
        id: 'a' + x.row.id, rowId: null, ts: x.row.ts, agent: agentKey(x.row.agent), path: x.row.path,
        version: null, created: false, note: null, ok: x.row.ok !== 0, hasVersion: false,
      });
    }
  }

  writes.sort((a, b) => b.ts - a.ts);
  let taskDetail = 0;
  let hbDetail = 0;
  const taskEvents = [];
  const boardEvents = [];

  for (const w of writes) {
    const p = String(w.path || '');
    const shown = w.hasVersion ? (w.created ? 1 : w.version + 1) : null;
    const base = {
      id: w.id, ts: w.ts, agent: w.agent, detail: p || null, ok: w.ok, version: shown, action: null,
    };

    if (p.startsWith(HB_ROOT)) {
      const rel = p.slice(HB_ROOT.length);
      const filename = rel.split('/').pop();
      const parsed = parseHeartbeatFilename(filename, rel.split('/').slice(0, -1).join('/'));
      const job = clip(parsed.type || 'heartbeat', 60);
      if (parsed.isAlert || parsed.isHandled) {
        events.push({
          ...base, type: 'alert', verb: 'alert', action: parsed.isHandled ? 'resolved' : 'raised',
          target: job, version: null,
          summary: (parsed.isHandled ? 'Resolved: ' : 'Needs attention: ') + job,
        });
        continue;
      }
      let status = '';
      let errors = '';
      if (w.hasVersion && w.created && hbDetail < HB_DETAIL_LIMIT) {
        hbDetail += 1;
        const content = contentAfterWrite(db, cache, { id: w.rowId, path: p, version: w.version, created: true });
        status = frontmatterField(content, 'status');
        errors = frontmatterField(content, 'errors');
      }
      const failed = /fail|error/i.test(status);
      let summary = 'Check-in from ' + (rel.split('/').slice(0, -1).join('/') || 'unknown source');
      if (status) summary += ' \u00b7 ' + clip(status, 40);
      if (errors && !isNoErrorValue(errors)) summary += ' \u00b7 ' + clip(errors, 80);
      const hbAgent = heartbeatAgent(rel, w.agent, aliases);
      events.push({
        ...base, type: 'heartbeat', verb: 'check-in', target: job, version: null, summary,
        agent: hbAgent, ok: w.ok && !failed, system: isSystemSource(hbAgent),
      });
      continue;
    }

    if (p.startsWith(TASK_DIR)) {
      const taskId = baseName(p).toUpperCase();
      let action = 'updated';
      let title = '';
      let gist = '';
      if (w.hasVersion && taskDetail < TASK_DETAIL_LIMIT) {
        taskDetail += 1;
        const row = { id: w.rowId, path: p, version: w.version, created: w.created };
        const after = contentAfterWrite(db, cache, row);
        const before = contentBeforeWrite(db, cache, row);
        const { meta } = splitDocument(after);
        title = stripMd(String(meta.title || '').replace(/^["']|["']$/g, ''));
        if (!title) {
          const h1 = after.match(/^#\s+(.+)$/m);
          if (h1) title = stripMd(h1[1]);
        }
        const trimmedBefore = before.trimEnd();
        let chunk = '';
        let isAppend = false;
        if (w.created) {
          action = 'created';
        } else if (trimmedBefore && after.startsWith(trimmedBefore) && after.length > trimmedBefore.length) {
          chunk = after.slice(trimmedBefore.length);
          isAppend = true;
        } else if (trimmedBefore) {
          // A rewrite: use the lines that are new to the document.
          const had = new Set(before.split('\n').map(l => l.trim()));
          chunk = after.split('\n').filter(l => l.trim() && !had.has(l.trim())).slice(0, 12).join('\n');
        }
        if (chunk) {
          const headings = chunk.match(/^#{2,4}\s+.*$/gm);
          if (headings) {
            const last = headings[headings.length - 1];
            action = taskActionFromHeading(last);
            gist = noteGist(chunk.slice(chunk.lastIndexOf(last) + last.length)) || noteGist(last);
          } else {
            gist = noteGist(chunk);
          }
          if (isAppend && action === 'updated') action = 'noted';
        }
      }
      const label = title || taskId;
      const lead = {
        claimed: 'Claimed', completed: 'Completed', blocked: 'Blocked', created: 'Created',
        reassigned: 'Reassigned', noted: 'Note on', 'checked in': 'Checked in on', updated: 'Updated',
      }[action] || 'Updated';
      let summary = lead + ' ' + label;
      if (gist && action !== 'created') summary += ': ' + gist;
      const ev = { ...base, type: 'task_update', verb: 'task', action, target: taskId, summary: clip(summary, 160) };
      taskEvents.push(ev);
      events.push(ev);
      continue;
    }

    if (p === TASK_BOARD) {
      const ev = {
        ...base, type: 'task_update', verb: 'task', action: 'moved', target: 'TASK BOARD',
        summary: 'Task Board updated',
      };
      boardEvents.push(ev);
      events.push(ev);
      continue;
    }

    const noteText = w.note && !/^initial version$/i.test(w.note) ? w.note : '';
    events.push({
      ...base, type: 'brain_write', verb: 'write', target: baseName(p) || 'DOC',
      summary: clip((w.created ? 'Created ' : 'Updated ') + shortPath(p) + (noteText ? ' \u00b7 ' + noteText : ''), 160),
    });
  }

  // A claim, completion or block also rewrites the Task Board. Fold that row into the task event.
  const dropped = new Set();
  for (const b of boardEvents) {
    if (taskEvents.some(t => t.agent === b.agent && Math.abs(t.ts - b.ts) <= BOARD_FOLD_MS)) dropped.add(b.id);
  }
  const out = dropped.size ? events.filter(e => !dropped.has(e.id)) : events;

  out.sort((a, b) => b.ts - a.ts || (a.id < b.id ? 1 : -1));
  for (const e of out) {
    if (e && (e.system || isSystemSource(e.agent))) e.system = true;
    stampConcept(e);
  }
  return out;
}

/**
 * Payload details for one feed event, for the reactor's detail modal: what was
 * headed to the Brain. Event ids are 'v<n>' (a document version, i.e. a write)
 * or 'a<n>' (a logged API call). Content is redacted and clipped here, so a
 * secret never reaches the browser. Returns null for an unknown or bad id.
 */
function payloadFor(brainStore, id) {
  if (!brainStore || !brainStore.db) return null;
  const m = /^([av])(\d{1,12})$/.exec(String(id || ''));
  if (!m) return null;
  const db = brainStore.db;
  const cache = new Map();
  const rowId = Number(m[2]);
  const base = {
    id: m[0], kind: null, op: null, path: null, exists: false, size: null, version: null,
    ts: null, ok: true, preview: null, delta: null, withheld: null, note: null,
  };

  const liveDoc = (p) => {
    const r = p ? prepared(db, cache, 'SELECT content FROM documents WHERE path = ?').get(p) : null;
    return r ? String(r.content || '') : null;
  };
  const guard = (p, text, opts) => {
    if (isSensitivePath(p)) return { withheld: 'The path looks sensitive, so no preview is shown.', preview: null };
    return { withheld: null, preview: safePreview(text, opts) };
  };

  if (m[1] === 'v') {
    const v = prepared(db, cache,
      `SELECT v.id, v.path, v.version, v.saved_at AS ts, v.saved_by AS saved_by, v.change_note AS change_note,
              CASE WHEN v.version = 1 AND d.created_at = v.saved_at THEN 1 ELSE 0 END AS created
         FROM document_versions v LEFT JOIN documents d ON d.path = v.path WHERE v.id = ?`).get(rowId);
    if (!v) return null;
    const row = { id: v.id, path: v.path, version: v.version, created: !!v.created };
    const after = contentAfterWrite(db, cache, row);
    const before = contentBeforeWrite(db, cache, row);
    let kind = 'rewrite';
    let delta = '';
    const trimmedBefore = before.trimEnd();
    if (row.created || !trimmedBefore) { kind = 'created'; delta = after; }
    else if (after.startsWith(trimmedBefore) && after.length > trimmedBefore.length) { kind = 'append'; delta = after.slice(trimmedBefore.length); }
    else {
      const had = new Set(before.split('\n').map(l => l.trim()));
      delta = after.split('\n').filter(l => l.trim() && !had.has(l.trim())).slice(0, 40).join('\n');
    }
    const g = guard(v.path, after);
    const dg = g.withheld ? null : safePreview(delta, { maxChars: 2500, maxLines: 40 });
    return {
      ...base, kind, op: 'write', path: v.path, exists: true, size: Buffer.byteLength(after, 'utf8'),
      version: row.created ? 1 : v.version + 1, ts: v.ts, note: v.change_note && !/^initial version$/i.test(v.change_note) ? clip(v.change_note, 200) : null,
      preview: g.preview, delta: dg, withheld: g.withheld,
    };
  }

  const a = prepared(db, cache, 'SELECT id, agent, op, path, ok, ts FROM brain_activity WHERE id = ?').get(rowId);
  if (!a) return null;
  const out = { ...base, kind: a.op, op: a.op, path: a.path || null, ts: a.ts, ok: a.ok !== 0 };
  if (a.path && (a.op === 'read' || a.op === 'write')) {
    const content = liveDoc(a.path);
    if (content != null) {
      out.exists = true;
      out.size = Buffer.byteLength(content, 'utf8');
      const g = guard(a.path, content);
      out.preview = g.preview;
      out.withheld = g.withheld;
      out.note = 'Shows the document as it is now.';
    } else {
      out.note = 'The document no longer exists.';
    }
  } else if (a.op === 'search') {
    out.note = a.path ? 'Search scoped to ' + a.path : 'A search across the Brain. The query text is not stored.';
  } else if (a.op === 'list') {
    out.note = 'A directory listing. No document content moves.';
  }
  return out;
}

/** Most recent Brain call or write by an agent, for agents with no recent feed events. */
function lastSeen(brainStore, key) {
  if (!brainStore || !brainStore.db || !key) return null;
  try {
    const k = String(key).toLowerCase().replace(/[^a-z0-9]/g, '');
    if (!k) return null;
    const norm = "REPLACE(REPLACE(REPLACE(LOWER(%s), '-', ''), '_', ''), ' ', '')";
    const a = brainStore.db.prepare(
      'SELECT ts, op, path FROM brain_activity WHERE ' + norm.replace('%s', 'agent') + ' = ? ORDER BY ts DESC LIMIT 1').get(k);
    const v = brainStore.db.prepare(
      'SELECT saved_at AS ts, path FROM document_versions WHERE ' + norm.replace('%s', 'saved_by') + ' = ? ORDER BY saved_at DESC LIMIT 1').get(k);
    const best = [a && { ts: a.ts, op: a.op, path: a.path }, v && { ts: v.ts, op: 'write', path: v.path }]
      .filter(Boolean).sort((x, y) => y.ts - x.ts)[0];
    return best || null;
  } catch {
    return null;
  }
}

/** Counters, throughput and per-agent last action for the live panel. */
function computeStats(events, nowMs = Date.now()) {
  const m15 = nowMs - ACTIVE_WINDOW_MS;
  const m60 = nowMs - HOUR_MS;
  let events15m = 0;
  let events60m = 0;
  const active = new Set();
  const sparkline = new Array(SPARK_MINUTES).fill(0);
  const agents = {};
  const brief = e => ({ ts: e.ts, type: e.type, verb: e.verb, action: e.action, target: e.target, summary: e.summary });

  for (const e of events) {
    if (e.ts < m60) continue;
    const ts = Math.min(e.ts, nowMs);
    events60m += 1;
    if (ts >= m15) {
      events15m += 1;
      if (e.type !== 'heartbeat' && !e.system && !isSystemSource(e.agent)) active.add(e.agent);
    }
    const minute = Math.floor((nowMs - ts) / 60000);
    if (minute < SPARK_MINUTES) sparkline[SPARK_MINUTES - 1 - minute] += 1;
    const slot = agents[e.agent] || (agents[e.agent] = { last: null, lastWork: null });
    if (!slot.last || e.ts > slot.last.ts) slot.last = brief(e);
    if (e.type !== 'heartbeat' && (!slot.lastWork || e.ts > slot.lastWork.ts)) slot.lastWork = brief(e);
  }
  return {
    events15m, events60m, agentsActive: active.size,
    activeAgents: Array.from(active).sort(), sparkline, agents,
  };
}

/** Local midnight (server time zone) for the given instant. */
function startOfDay(nowMs) {
  const d = new Date(nowMs);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/**
 * Operations the swarm ran today: every logged Brain API call, plus document
 * versions that have no matching logged write (writes made outside the REST
 * API). Approximate by design; it drives the reactor counter.
 */
function opsSince(brainStore, sinceMs) {
  if (!brainStore || !brainStore.db) return 0;
  try {
    const db = brainStore.db;
    const acts = db.prepare('SELECT COUNT(*) AS c FROM brain_activity WHERE ts >= ?').get(sinceMs).c;
    const writes = db.prepare("SELECT COUNT(*) AS c FROM brain_activity WHERE ts >= ? AND op = 'write'").get(sinceMs).c;
    const vers = db.prepare('SELECT COUNT(*) AS c FROM document_versions WHERE saved_at >= ?').get(sinceMs).c;
    return acts + Math.max(0, vers - writes);
  } catch {
    return 0;
  }
}

const statsCache = new WeakMap(); // brainStore -> { at, stats }
const STATS_TTL_MS = 3000;

function hourStats(brainStore, aliases, now, covered) {
  const hit = statsCache.get(brainStore);
  if (!covered && hit && now - hit.at < STATS_TTL_MS && now >= hit.at) return hit.stats;
  const stats = computeStats(covered || collectEvents(brainStore, { sinceMs: now - HOUR_MS, limit: 5000, aliases }), now);
  stats.opsToday = opsSince(brainStore, startOfDay(now));
  statsCache.set(brainStore, { at: now, stats });
  return stats;
}

function buildFeed(brainStore, params = {}, now = Date.now()) {
  const limit = Math.min(Math.max(parseInt(params.limit, 10) || 200, 1), 1000);
  const sinceRaw = parseInt(params.since, 10);
  const since = Number.isFinite(sinceRaw) && sinceRaw > 0 ? sinceRaw : null;
  const agentFilter = String(params.agent || '').toLowerCase().trim();
  const typeFilter = String(params.type || '').toLowerCase().trim();
  const aliases = params.aliases || {};

  let events = collectEvents(brainStore, { sinceMs: since, aliases });
  // An unfiltered fetch that already reaches back an hour doubles as the stats source.
  const covered = since !== null && since <= now - HOUR_MS ? events : null;
  const stats = hourStats(brainStore, aliases, now, covered);

  if (agentFilter) events = events.filter(e => e.agent.includes(agentFilter));
  if (typeFilter) events = events.filter(e => e.type.includes(typeFilter));
  const total = events.length;
  events = events.slice(0, limit);
  return { total, events, serverTime: now, stats };
}

// ---------------------------------------------------------------------------
// Time-range query for the timeline and replay: buckets plus events.
// ---------------------------------------------------------------------------
const BUCKET_STEPS = [10e3, 30e3, 60e3, 120e3, 300e3, 600e3, 900e3, 1800e3, 3600e3, 7200e3, 10800e3, 21600e3, 43200e3, 86400e3];
const MAX_RANGE_MS = 31 * 24 * HOUR_MS;
const EVENT_TYPES = ['task_update', 'brain_write', 'heartbeat', 'alert', 'brain_read', 'brain_search', 'brain_list'];

function pickBucket(spanMs, target = 120) {
  for (const s of BUCKET_STEPS) if (spanMs / s <= target) return s;
  return BUCKET_STEPS[BUCKET_STEPS.length - 1];
}

/** Classify a document version path the same way collectEvents does (cheap, path only). */
function versionType(p) {
  const s = String(p || '');
  if (s.startsWith(HB_ROOT)) {
    const f = s.split('/').pop() || '';
    return /^(NEEDS-ATTENTION-|HANDLED-)/i.test(f) ? 'alert' : 'heartbeat';
  }
  if (s.startsWith(TASK_DIR) || s === TASK_BOARD) return 'task_update';
  return 'brain_write';
}

function emptyBuckets(from, n, bucketMs) {
  const out = [];
  for (let i = 0; i < n; i++) out.push({ t: from + i * bucketMs, total: 0, types: {}, agents: {} });
  return out;
}

function addTo(b, type, agent, c) {
  b.total += c;
  b.types[type] = (b.types[type] || 0) + c;
  b.agents[agent] = (b.agents[agent] || 0) + c;
}

/** Exact per-bucket counts straight from SQL (no row limit). */
function sqlBuckets(brainStore, from, to, bucketMs) {
  const n = Math.max(1, Math.ceil((to - from) / bucketMs));
  const buckets = emptyBuckets(from, n, bucketMs);
  const db = brainStore.db;
  const acts = db.prepare(
    `SELECT CAST((ts - ?) / ? AS INTEGER) AS b, op, agent, COUNT(*) AS c
       FROM brain_activity WHERE ts >= ? AND ts < ? AND op != 'write'
      GROUP BY b, op, agent`).all(from, bucketMs, from, to);
  for (const r of acts) {
    const b = buckets[r.b];
    if (b) addTo(b, 'brain_' + r.op, agentKey(r.agent), r.c);
  }
  const vers = db.prepare(
    `SELECT CAST((saved_at - ?) / ? AS INTEGER) AS b, path, saved_by, COUNT(*) AS c
       FROM document_versions WHERE saved_at >= ? AND saved_at < ?
      GROUP BY b, path, saved_by`).all(from, bucketMs, from, to);
  for (const r of vers) {
    const b = buckets[r.b];
    if (b) addTo(b, versionType(r.path), agentKey(r.saved_by), r.c);
  }
  return buckets;
}

function eventBuckets(events, from, to, bucketMs) {
  const n = Math.max(1, Math.ceil((to - from) / bucketMs));
  const buckets = emptyBuckets(from, n, bucketMs);
  for (const e of events) {
    const b = buckets[Math.floor((e.ts - from) / bucketMs)];
    if (b) addTo(b, e.type, e.agent, 1);
  }
  return buckets;
}

function matchesText(e, q) {
  if (!q) return true;
  const hay = (e.agent + ' ' + e.verb + ' ' + e.target + ' ' + e.summary + ' ' + (e.detail || '')).toLowerCase();
  return q.split(/\s+/).filter(Boolean).every(w => hay.includes(w));
}

/**
 * from/to (epoch ms, default the last hour), bucket (ms or 'auto'), agent, type
 * (comma list), q (text over agent, target, summary and doc path), limit.
 * Buckets are exact SQL counts when unfiltered, otherwise counts of the
 * matching events. Events are newest first.
 */
function rangeQuery(brainStore, params = {}, now = Date.now()) {
  let to = parseInt(params.to, 10);
  if (!Number.isFinite(to) || to <= 0 || to > now) to = now;
  let from = parseInt(params.from, 10);
  if (!Number.isFinite(from) || from <= 0 || from >= to) from = to - HOUR_MS;
  if (to - from > MAX_RANGE_MS) from = to - MAX_RANGE_MS;
  let bucketMs = parseInt(params.bucket, 10);
  if (!Number.isFinite(bucketMs) || bucketMs < 1000) bucketMs = pickBucket(to - from);
  if ((to - from) / bucketMs > 2000) bucketMs = pickBucket(to - from);
  const limit = Math.min(Math.max(parseInt(params.limit, 10) || 1000, 1), 5000);
  const agentFilter = String(params.agent || '').toLowerCase().trim();
  const types = String(params.type || '').toLowerCase().split(',').map(t => t.trim()).filter(t => EVENT_TYPES.includes(t));
  const q = String(params.q || '').toLowerCase().trim().slice(0, 200);
  const aliases = params.aliases || {};
  const empty = { from, to, bucketMs, buckets: [], events: [], total: 0, truncated: false, serverTime: now };
  if (!brainStore || !brainStore.db) return empty;

  const raw = collectEvents(brainStore, { sinceMs: from, untilMs: to, limit: 5000, aliases });
  const rawTruncated = raw.length >= 5000 || (raw.length && raw[raw.length - 1].ts > from + bucketMs);
  let events = raw;
  if (agentFilter) events = events.filter(e => e.agent === agentFilter || e.agent.includes(agentFilter));
  if (types.length) events = events.filter(e => types.includes(e.type));
  if (q) events = events.filter(e => matchesText(e, q));
  const filtered = !!(agentFilter || types.length || q);
  const buckets = filtered ? eventBuckets(events, from, to, bucketMs) : sqlBuckets(brainStore, from, to, bucketMs);
  const total = events.length;
  return {
    from, to, bucketMs, buckets, total,
    events: events.slice(0, limit),
    truncated: total > limit || (rawTruncated && raw.length >= 5000),
    oldestEventTs: raw.length ? raw[raw.length - 1].ts : null,
    filtered, serverTime: now,
  };
}

module.exports = {
  TASK_DIR, TASK_BOARD, HB_ROOT, NOISE_TYPES, ACTIVE_WINDOW_MS,
  agentKey, heartbeatAgent, collectEvents, computeStats, buildFeed, taskActionFromHeading, noteGist, opsSince, startOfDay,
  rangeQuery, pickBucket, versionType, EVENT_TYPES, payloadFor, lastSeen,
};
