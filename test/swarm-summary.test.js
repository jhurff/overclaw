/**
 * TASK-20261215-008: summary payload diet — size budget + consumer shape.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  SUMMARY_SIZE_BUDGET,
  DONE_CAP,
  NOTES_CAP,
  slimTaskBoard,
  buildSummaryPayload,
  paginate,
  slimTask,
} = require('../lib/swarmSummary');

function loadFixtureBoard() {
  // Prefer a captured live summary when present; else synthesize a fat board.
  const live = '/tmp/oc-summary.json';
  if (fs.existsSync(live) && fs.statSync(live).size > 1000) {
    return JSON.parse(fs.readFileSync(live, 'utf8'));
  }
  const fatTask = (i) => ({
    taskId: `TASK-20261215-${String(i).padStart(3, '0')}`,
    title: 'x'.repeat(180) + ` task ${i}`,
    agent: `[[03 - Agents/Coordination/Tasks/TASK-x|lex]] ${'y'.repeat(200)}`,
    priority: 'High',
    deadline: '2026-12-16',
    created: '2026-12-15',
    reason: 'r'.repeat(300),
    output: 'o'.repeat(300),
    status: 'done',
    link: null,
    docPath: '03 - Agents/Coordination/Tasks/TASK-x.md',
    type: 'project',
    typeSource: 'frontmatter',
    description: 'd'.repeat(500),
  });
  return {
    taskBoard: {
      inbox: Array.from({ length: 40 }, (_, i) => fatTask(i)),
      inProgress: Array.from({ length: 15 }, (_, i) => fatTask(100 + i)),
      blocked: Array.from({ length: 5 }, (_, i) => fatTask(200 + i)),
      parked: Array.from({ length: 8 }, (_, i) => fatTask(300 + i)),
      done: Array.from({ length: 250 }, (_, i) => fatTask(400 + i)),
      notes: Array.from({ length: 150 }, (_, i) => `- **Note ${i}:** ` + 'n'.repeat(400)),
      stats: { inbox: 40, inProgress: 15, blocked: 5, done: 250, stuck: 0 },
      source: 'brain',
      standing: { scheduled: [], active: [], inactive: [] },
    },
    agents: [{ nickname: 'lex', status: 'Active' }],
    heartbeats: Array.from({ length: 200 }, (_, i) => ({
      machine: 'MacBook', subAgent: 'lex', date: `2026-12-15T0${i % 9}:00`, body: 'z'.repeat(400),
    })),
    heatmap: { days: [], agents: [] },
    alerts: [],
    lastHeartbeat: { 'MacBook/lex': { machine: 'MacBook', subAgent: 'lex', date: '2026-12-15' } },
    brainStats: { documents: 3020 },
    brainActivity: [{ agent: 'lex', last_ts: Date.now() }],
  };
}

describe('swarm summary diet', () => {
  it('keeps Done (Recent) at the cap and trims notes', () => {
    const fat = loadFixtureBoard();
    const slim = slimTaskBoard(fat.taskBoard);
    assert.ok(slim.done.length <= DONE_CAP);
    assert.ok(slim.notes.length <= NOTES_CAP);
    assert.equal(slim.inbox.length, fat.taskBoard.inbox.length);
    assert.ok(!slim.done[0].docPath);
    assert.ok(!('description' in slim.done[0]));
  });

  it('summary payload omits the full heartbeats array and stays under 120 KB', () => {
    const fat = loadFixtureBoard();
    const lastHeartbeat = {};
    for (const hb of fat.heartbeats || []) {
      const key = hb.subAgent ? `${hb.machine}/${hb.subAgent}` : hb.machine;
      lastHeartbeat[key] = hb;
    }
    const payload = buildSummaryPayload({
      taskBoard: fat.taskBoard,
      agents: fat.agents,
      heatmap: fat.heatmap,
      alerts: fat.alerts,
      lastHeartbeat: fat.lastHeartbeat || lastHeartbeat,
      brainStats: fat.brainStats,
      brainActivity: fat.brainActivity,
    });
    assert.equal('heartbeats' in payload, false);
    assert.equal('brainStats' in payload, false);
    assert.equal('standing' in payload.taskBoard, false);
    const bytes = Buffer.byteLength(JSON.stringify(payload));
    assert.ok(bytes < SUMMARY_SIZE_BUDGET, `summary is ${bytes} bytes (budget ${SUMMARY_SIZE_BUDGET})`);
  });

  it('shape matches Reactor /swarm consumers', () => {
    const fat = loadFixtureBoard();
    const payload = buildSummaryPayload({
      taskBoard: fat.taskBoard,
      agents: fat.agents,
      heatmap: fat.heatmap,
      alerts: fat.alerts,
      lastHeartbeat: fat.lastHeartbeat || {},
      brainStats: fat.brainStats,
      brainActivity: fat.brainActivity,
    });
    // swarm.ejs + swarm-feed.js
    assert.ok(payload.taskBoard.stats);
    assert.ok(Array.isArray(payload.taskBoard.inbox));
    assert.ok(payload.taskBoard.inbox.length <= 5);
    assert.ok(Array.isArray(payload.taskBoard.inProgress));
    assert.equal(payload.taskBoard.inProgress.length, fat.taskBoard.inProgress.length);
    assert.ok(Array.isArray(payload.taskBoard.blocked));
    assert.ok(Array.isArray(payload.taskBoard.done));
    assert.ok(Array.isArray(payload.alerts));
    assert.ok(payload.alertCounts);
    assert.equal(typeof payload.alertCounts.open, 'number');
    assert.ok(payload.heatmap);
    assert.ok(payload.lastHeartbeat);
    assert.ok(Array.isArray(payload.agents));
    assert.ok(Array.isArray(payload.brainActivity));
    if (payload.taskBoard.inProgress[0]) {
      assert.ok('taskId' in payload.taskBoard.inProgress[0] || 'title' in payload.taskBoard.inProgress[0]);
    }
  });

  it('paginate returns cursor windows without secrets', () => {
    const items = Array.from({ length: 120 }, (_, i) => ({ id: i, token: 'should-not-appear-as-secret-key' }));
    const page = paginate(items, { cursor: 50, limit: 25 });
    assert.equal(page.items.length, 25);
    assert.equal(page.items[0].id, 50);
    assert.equal(page.nextCursor, 75);
    assert.equal(page.total, 120);
    const json = JSON.stringify(page);
    assert.equal(json.includes('AUTH_SECRET'), false);
    assert.equal(json.includes('Bearer '), false);
  });

  it('slimTask shortens oversized agent cells', () => {
    const t = slimTask({
      taskId: 'TASK-1',
      title: 'Hello',
      agent: '[[03 - Agents/Coordination/Tasks/TASK-1|lex]] ' + 'x'.repeat(200),
      status: 'inbox',
    });
    assert.ok(t.agent.length <= 120);
    assert.match(t.agent, /lex/);
  });
});
