'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const BrainStore = require('../lib/BrainStore');
const feed = require('../lib/feed');

function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-feed-'));
  return { dir, store: new BrainStore(path.join(dir, 'brain.db')) };
}

// Mirror what the REST route does: write the doc, then log the activity.
function restWrite(store, agent, docPath, content, changeNote) {
  store.putDoc(docPath, content, { updatedBy: agent, changeNote });
  store.logActivity(agent, 'write', docPath);
}

test('one write shows once and carries its version', () => {
  const { dir, store } = tmpStore();
  try {
    restWrite(store, 'agent-a', '05 - Research/Example Note.md', '# One\n', 'first');
    restWrite(store, 'agent-a', '05 - Research/Example Note.md', '# One\n\nmore\n', 'second');
    const writes = feed.collectEvents(store).filter(e => e.type === 'brain_write');
    assert.equal(writes.length, 2);
    assert.deepEqual(writes.map(e => e.version).sort(), [1, 3]); // matches the version putDoc returns
    assert.ok(writes.every(e => e.agent === 'agent-a' && e.verb === 'write'));
    assert.equal(writes[0].target, 'Example Note');
    assert.equal(new Set(writes.map(e => e.id)).size, 2);
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('writes without an activity row still appear (internal task and heartbeat writes)', () => {
  const { dir, store } = tmpStore();
  try {
    store.putDoc('05 - Research/Quiet Note.md', '# Quiet\n', { updatedBy: 'agent-b' });
    const evs = feed.collectEvents(store);
    assert.equal(evs.length, 1);
    assert.equal(evs[0].type, 'brain_write');
    assert.equal(evs[0].agent, 'agent-b');
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('task note appends become task_update events with the right action', () => {
  const { dir, store } = tmpStore();
  try {
    const doc = '03 - Agents/Coordination/Tasks/TASK-EXAMPLE-1.md';
    store.putDoc(doc, '---\ntitle: Example task\n---\n# TASK-EXAMPLE-1\n', { updatedBy: 'agent-a' });
    let c = store.getDoc(doc).content;
    store.putDoc(doc, c.trimEnd() + '\n\n## \ud83d\ude80 Claimed\n\n**Agent:** agent-a  \n**Date:** 2026-01-01\n', { updatedBy: 'agent-a' });
    c = store.getDoc(doc).content;
    store.putDoc(doc, c.trimEnd() + '\n\n## \u2705 Completed\n\n**Agent:** agent-a  \n\n**Output:** shipped the example\n', { updatedBy: 'agent-a' });
    // The board rewrite that comes with a completion folds into the task event.
    store.putDoc(feed.TASK_BOARD, '# Board\n', { updatedBy: 'agent-a' });
    store.putDoc(feed.TASK_BOARD, '# Board\n\nmoved\n', { updatedBy: 'agent-a' });

    const tasks = feed.collectEvents(store).filter(e => e.type === 'task_update');
    const actions = tasks.map(e => e.action).sort();
    assert.deepEqual(actions, ['claimed', 'completed', 'created']);
    const done = tasks.find(e => e.action === 'completed');
    assert.equal(done.verb, 'task');
    assert.equal(done.target, 'TASK-EXAMPLE-1');
    assert.match(done.summary, /Example task/);
    assert.match(done.summary, /shipped the example/);
    assert.equal(tasks.some(e => e.target === 'TASK BOARD'), false);
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('plain appends and rewrites of a task note still say what changed', () => {
  const { dir, store } = tmpStore();
  try {
    const doc = '03 - Agents/Coordination/Tasks/TASK-EXAMPLE-2.md';
    store.putDoc(doc, '---\ntitle: Second task\nstatus: in_progress\n---\n# TASK-EXAMPLE-2\n\nintro\n', { updatedBy: 'agent-a' });
    let c = store.getDoc(doc).content;
    store.putDoc(doc, c.trimEnd() + '\n\n- 2026-01-02 09:00: drafted the outline\n', { updatedBy: 'agent-a' });
    c = store.getDoc(doc).content;
    store.putDoc(doc, c.replace('intro', 'new intro').replace('status: in_progress', 'status: in_progress\nupdated: 2026-01-03'), { updatedBy: 'agent-b' });
    const tasks = feed.collectEvents(store).filter(e => e.type === 'task_update');
    const noted = tasks.find(e => e.agent === 'agent-a' && e.action === 'noted');
    assert.match(noted.summary, /^Note on Second task: 2026-01-02 09:00: drafted the outline/);
    const rewrite = tasks.find(e => e.agent === 'agent-b');
    assert.equal(rewrite.action, 'updated');
    assert.match(rewrite.summary, /^Updated Second task: new intro/);
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a Task Board write with no task note stays visible as a move', () => {
  const { dir, store } = tmpStore();
  try {
    store.putDoc(feed.TASK_BOARD, '# Board\n', { updatedBy: 'agent-a' });
    store.putDoc(feed.TASK_BOARD, '# Board\n\nrow\n', { updatedBy: 'agent-a' });
    const tasks = feed.collectEvents(store).filter(e => e.type === 'task_update');
    assert.ok(tasks.length >= 1);
    assert.ok(tasks.every(e => e.action === 'moved' || e.action === 'created'));
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('heartbeats are check-ins, attention files are alerts, and neither doubles as a write', () => {
  const { dir, store } = tmpStore();
  try {
    const hb = '08 - QA-and-Monitoring/Heartbeats/Machine-1/Sub-A/2026-01-01-09-00-nightly-check.md';
    store.putDoc(hb, '---\nstatus: success\nerrors: none\n---\nok\n', { updatedBy: 'agent-a' });
    store.putDoc('08 - QA-and-Monitoring/Heartbeats/Machine-1/Sub-A/NEEDS-ATTENTION-2026-01-01-09-05-nightly-check.md',
      '---\nstatus: fail\n---\nbroken\n', { updatedBy: 'agent-a' });
    const evs = feed.collectEvents(store);
    assert.equal(evs.filter(e => e.type === 'brain_write').length, 0);
    const beat = evs.find(e => e.type === 'heartbeat');
    assert.equal(beat.verb, 'check-in');
    assert.equal(beat.agent, 'sub-a');
    assert.equal(beat.ok, true);
    assert.match(beat.summary, /success/);
    const alert = evs.find(e => e.type === 'alert');
    assert.equal(alert.action, 'raised');
    assert.equal(alert.verb, 'alert');
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a failed heartbeat status is flagged not ok', () => {
  const { dir, store } = tmpStore();
  try {
    store.putDoc('08 - QA-and-Monitoring/Heartbeats/Machine-2/2026-01-01-10-00-sync.md',
      '---\nstatus: failed\n---\nx\n', { updatedBy: 'agent-b' });
    const beat = feed.collectEvents(store).find(e => e.type === 'heartbeat');
    assert.equal(beat.ok, false);
    assert.equal(beat.agent, 'agent-b'); // machine-level folder: the writer owns the check-in
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('reads stay in the stream and count toward active agents', () => {
  const { dir, store } = tmpStore();
  try {
    store.logActivity('agent-a', 'read', '05 - Research/Example.md');
    store.logActivity('agent-b', 'search', null);
    store.logActivity('agent-c', 'list', '05 - Research');
    const res = feed.buildFeed(store, { limit: 50 });
    assert.deepEqual(res.events.map(e => e.type).sort(), ['brain_list', 'brain_read', 'brain_search']);
    assert.equal(res.stats.agentsActive, 3);
    assert.equal(res.stats.events15m, 3);
    assert.equal(res.stats.events60m, 3);
    assert.equal(res.stats.sparkline.length, 30);
    assert.equal(res.stats.sparkline[29], 3);
    assert.equal(res.stats.agents['agent-a'].lastWork.verb, 'read');
    assert.ok(feed.NOISE_TYPES.includes('brain_read'));
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('heartbeats do not make an agent active', () => {
  const { stats } = (() => {
    const events = [{ id: 'x', ts: Date.now() - 1000, type: 'heartbeat', agent: 'agent-a', verb: 'check-in', action: null, target: 'T', summary: 's' }];
    return { stats: feed.computeStats(events) };
  })();
  assert.equal(stats.agentsActive, 0);
  assert.equal(stats.events15m, 1);
  assert.equal(stats.agents['agent-a'].lastWork, null);
  assert.equal(stats.agents['agent-a'].last.verb, 'check-in');
});

test('since returns only newer events, newest first, and filters apply', () => {
  const { dir, store } = tmpStore();
  try {
    store.logActivity('agent-a', 'read', 'a.md');
    const cutoff = Date.now() + 5;
    const wait = Date.now() + 15;
    while (Date.now() < wait) { /* spin so the next row has a later timestamp */ }
    store.logActivity('agent-b', 'read', 'b.md');
    store.logActivity('agent-b', 'search', null);
    const incr = feed.buildFeed(store, { since: cutoff });
    assert.equal(incr.events.length, 2);
    assert.ok(incr.events[0].ts >= incr.events[1].ts);
    assert.ok(incr.events.every(e => e.agent === 'agent-b'));
    const byAgent = feed.buildFeed(store, { agent: 'agent-a' });
    assert.equal(byAgent.events.length, 1);
    const byType = feed.buildFeed(store, { type: 'search' });
    assert.equal(byType.events.length, 1);
    // Stats still describe the whole last hour on an incremental poll.
    assert.equal(incr.stats.events60m, 3);
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('noteGist skips boilerplate lines', () => {
  assert.equal(feed.noteGist('\n**Agent:** agent-a  \n**Date:** 2026-01-01\n\n**Output:** all done\n'), 'all done');
  assert.equal(feed.taskActionFromHeading('## \ud83d\udd34 Blocked'), 'blocked');
  assert.equal(feed.taskActionFromHeading('## \ud83d\udcdd Progress Note \u2014 now'), 'noted');
});

test('range query buckets by type and agent, with filters', () => {
  const { dir, store } = tmpStore();
  try {
    const now = Date.now();
    const T = now + 1000;
    restWrite(store, 'agent-a', '05 - Research/Range Note.md', '# Range\n', 'r');
    store.logActivity('agent-b', 'read', '05 - Research/Range Note.md');
    store.logActivity('agent-b', 'search', null);
    // Push one read back 40 minutes so it lands in an earlier bucket.
    store.logActivity('agent-c', 'read', '05 - Research/Old Note.md');
    store.db.prepare("UPDATE brain_activity SET ts = ? WHERE agent = 'agent-c'").run(now - 40 * 60e3);

    const r = feed.rangeQuery(store, { from: T - 3600e3, to: T }, now + 1000);
    assert.equal(r.bucketMs, 30e3); // 1h / 30s = 120 buckets
    assert.equal(r.buckets.length, 120);
    const sum = r.buckets.reduce((n, b) => n + b.total, 0);
    assert.equal(sum, 4);
    assert.equal(r.total, 4);
    const old = r.buckets.find(b => b.agents['agent-c']);
    assert.ok(old && old.t <= now - 39 * 60e3);
    assert.equal(old.types.brain_read, 1);
    const last = r.buckets.filter(b => b.total).pop();
    assert.equal(last.types.brain_write, 1);
    assert.ok(r.events.every((e, i, a) => i === 0 || a[i - 1].ts >= e.ts), 'newest first');

    const b = feed.rangeQuery(store, { from: T - 3600e3, to: T, agent: 'agent-b' }, now + 1000);
    assert.equal(b.filtered, true);
    assert.equal(b.total, 2);
    assert.ok(b.events.every(e => e.agent === 'agent-b'));
    assert.equal(b.buckets.reduce((n, x) => n + x.total, 0), 2);

    const t = feed.rangeQuery(store, { from: T - 3600e3, to: T, type: 'brain_write,alert' }, now + 1000);
    assert.deepEqual(t.events.map(e => e.type), ['brain_write']);
    const q = feed.rangeQuery(store, { from: T - 3600e3, to: T, q: 'old note' }, now + 1000);
    assert.deepEqual(q.events.map(e => e.agent), ['agent-c']);

    // until bound excludes later events; bad params fall back to the last hour
    const early = feed.rangeQuery(store, { from: now - 3600e3, to: now - 30 * 60e3 }, now + 1000);
    assert.equal(early.total, 1);
    const def = feed.rangeQuery(store, { from: 'x', to: 'y' }, now + 1000);
    assert.equal(def.to - def.from, 3600e3);
    assert.equal(feed.pickBucket(7 * 86400e3), 2 * 3600e3);
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('registry link markup becomes plain names', () => {
  const { unwikilink } = require('../lib/VaultReader');
  assert.equal(unwikilink('[[#agent-a]]'), 'agent-a');
  assert.equal(unwikilink('[[Some Page|agent-b]]'), 'agent-b');
  assert.equal(unwikilink('[[Page#agent-c]] and text'), 'agent-c and text');
  assert.equal(unwikilink('plain'), 'plain');
});

test('a machine-level health check-in posted as mbp-health stays a system source', () => {
  const { dir, store } = tmpStore();
  try {
    const path = '08 - QA-and-Monitoring/Heartbeats/BrightMove-MBP/2026-12-05-10-00-brain-api-health.md';
    const body = '---\njob: brain-api-health\nagent: mbp-health\nmachine: BrightMove-MBP\nstatus: success\nerrors: ""\n---\nok\n';
    restWrite(store, 'mbp-health', path, body);
    // A folder alias that used to point at a retired agent must not win.
    const evs = feed.collectEvents(store, { aliases: { 'BrightMove-MBP': 'steve', 'h2fclanker2': 'spike' } });
    const beat = evs.find(e => e.type === 'heartbeat');
    assert.ok(beat, 'expected a heartbeat event');
    assert.equal(beat.agent, 'mbp-health');
    assert.equal(beat.system, true);
    assert.equal(beat.ok, true);
    assert.equal(evs.some(e => e.agent === 'steve'), false);
    const stats = feed.computeStats(evs);
    assert.equal(stats.agentsActive, 0);
    assert.ok(!stats.activeAgents.includes('mbp-health'));
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('heartbeatAgent: system writers beat folder aliases; regular writers still own a machine folder', () => {
  assert.equal(feed.heartbeatAgent('BrightMove-MBP/2026-12-05-10-00-brain-api-health.md', 'mbp-health', { 'BrightMove-MBP': 'steve' }), 'mbp-health');
  assert.equal(feed.heartbeatAgent('BrightMove-MBP/2026-12-05-10-00-brain-api-health.md', 'steve', {}), 'steve');
  assert.equal(feed.heartbeatAgent('Grok-Bot/Luther/2026-12-05-10-00-session.md', 'luther', {}), 'luther');
});

test('a system source doing non-heartbeat work still does not count as an active agent', () => {
  const events = [{
    id: 'x', ts: Date.now() - 1000, type: 'brain_write', agent: 'mbp-health',
    verb: 'write', action: null, target: 'T', summary: 's', system: true,
  }];
  const stats = feed.computeStats(events);
  assert.equal(stats.agentsActive, 0);
  assert.deepEqual(stats.activeAgents, []);
});
