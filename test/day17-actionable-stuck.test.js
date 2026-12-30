'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  flagStuckTask,
  flagTaskBoardStuck,
  STUCK_CLASSES,
} = require('../lib/taskFlags');
const { buildRoutineHealth } = require('../lib/routineHealth');

const ROOT = path.join(__dirname, '..');
const NOW_DEC25 = Date.parse('2026-12-25T15:30:00Z'); // 10:30 AM ET on 2026-12-25

describe('Day 17 actionable stuck classification (TASK-20261225-008)', () => {
  it('assigns reason class overdue and clear nextActor to a real overdue task', () => {
    const board = {
      inProgress: [
        {
          taskId: 'TASK-20261218-008',
          title: 'Scrubs: review and approve the 4 pending employer signups',
          agent: 'luther',
          created: '2026-12-19',
          deadline: '2026-12-19',
        },
      ],
      parked: [],
      stats: {},
    };
    flagTaskBoardStuck(board, NOW_DEC25, 5);
    const t = board.inProgress[0];
    assert.equal(t.isStuck, true);
    assert.equal(t.isOverdue, true);
    assert.equal(t.stuckClass, 'overdue');
    // Day 22: the owner is not substituted when the row names no next actor.
    assert.equal(t.nextActor, null);
    assert.equal(t.nextActorParsed, false);
    assert.match(t.stuckReason, /Next actor not stated/);
    assert.equal(board.stats.stuck, 1);
    assert.equal(board.stats.stuckByClass.overdue, 1);
  });

  it('assigns reason class idle and clear nextActor to a stale non-waiting task', () => {
    const board = {
      inProgress: [
        {
          taskId: 'TASK-20261204-002',
          title: 'Fix the Siggy measurement run timeout (queue D3) PR not open yet.',
          agent: 'luther',
          created: '2026-12-04',
          deadline: '',
        },
      ],
      parked: [],
      stats: {},
    };
    flagTaskBoardStuck(board, NOW_DEC25, 5);
    const t = board.inProgress[0];
    assert.equal(t.isStuck, true);
    assert.equal(t.stuckClass, 'idle');
    // Day 22: the owner is not substituted when the row names no next actor.
    assert.equal(t.nextActor, null);
    assert.match(t.stuckReason, /Next actor not stated/);
    assert.equal(board.stats.stuck, 1);
    assert.equal(board.stats.stuckByClass.idle, 1);
  });

  it('separates waiting rows with a future follow-up date and does NOT count them as stuck', () => {
    const board = {
      inProgress: [
        {
          taskId: 'TASK-20261202-003',
          title: 'Accupac BrightMove deal + careers-page reply Waiting on Accupac (not Jimmy).',
          agent: 'alec',
          created: '2026-12-02',
          deadline: '2027-01-08',
        },
      ],
      parked: [],
      stats: {},
    };
    flagTaskBoardStuck(board, NOW_DEC25, 5);
    const t = board.inProgress[0];
    assert.equal(t.isStuck, false);
    assert.equal(t.isWaiting, true);
    assert.equal(t.waitingUntil, '2027-01-08');
    assert.equal(t.stuckClass, 'waiting');
    assert.ok(t.nextActor && t.nextActor.toLowerCase().includes('accupac'));
    assert.equal(board.stats.stuck, 0);
    assert.equal(board.stats.waiting, 1);
  });

  it('still counts a waiting row with NO future follow-up date under class waiting with nextActor', () => {
    const board = {
      inProgress: [
        {
          taskId: 'TASK-20261218-001',
          title: 'Secure Wiz 360: deployed, alerts closed. Awaiting Peter live check and Brad closure confirmation.',
          agent: 'luther',
          created: '2026-12-18 5:47 AM ET',
          deadline: 'none',
        },
      ],
      parked: [],
      stats: {},
    };
    flagTaskBoardStuck(board, NOW_DEC25, 5);
    const t = board.inProgress[0];
    assert.equal(t.isStuck, true);
    assert.equal(t.stuckClass, 'waiting');
    assert.equal(t.nextActor, 'peter, brad');
    assert.equal(board.stats.stuck, 1);
    assert.equal(board.stats.stuckByClass.waiting, 1);
  });

  it('does not count an in-progress epic; its idle children each flag (Day 22)', () => {
    const board = {
      inProgress: [
        {
          taskId: 'TASK-20261206-001',
          title: 'Here2Fish Hyper-Local Fishing Forecast & Catch-Driven Matchmaking (epic)',
          agent: 'gunny',
          created: '2026-12-06',
          deadline: '',
        },
        {
          taskId: 'TASK-20261206-002',
          title: 'Phase 1: ingestion pipeline and catch schema Child of TASK-20261206-001.',
          agent: 'luther',
          created: '2026-12-06',
          deadline: '',
        },
        {
          taskId: 'TASK-20261206-004',
          title: 'Phase 1: test plan for ingestion Child of TASK-20261206-001.',
          agent: 'peter',
          created: '2026-12-06',
          deadline: '',
        },
        {
          taskId: 'TASK-20261206-005',
          title: 'Phase 1: US-wide public-report crawl research and cold-start seeding plan',
          parentTaskId: 'TASK-20261206-001',
          agent: 'gunny',
          created: '2026-12-06',
          deadline: '',
        },
      ],
      parked: [],
      stats: {},
    };
    flagTaskBoardStuck(board, NOW_DEC25, 5);
    // Day 22: an epic is a roll-up and never counts as stuck; each idle child
    // is judged on its own and still flags.
    assert.equal(board.stats.stuck, 3);
    assert.equal(board.stats.stuckByClass.epic, 0);
    assert.equal(board.inProgress[0].isStuck, false);
    assert.equal(board.inProgress[0].isEpicRollup, true);
    assert.equal(board.inProgress[0].epicChildrenCount, 3);
    for (const child of board.inProgress.slice(1)) {
      assert.equal(child.isStuck, true);
      assert.equal(child.stuckClass, 'idle');
      assert.equal(child.childOfEpic, 'TASK-20261206-001');
    }
  });

  it('judges in-progress children of a parked epic on their own (Day 22)', () => {
    const board = {
      inProgress: [
        {
          taskId: 'TASK-20261210-002',
          title: 'Phase 1 build Child of TASK-20261210-001',
          agent: 'luther',
          created: '2026-12-10',
          deadline: '',
        },
        {
          taskId: 'TASK-20261210-003',
          title: 'Phase 1 QA Child of TASK-20261210-001',
          agent: 'peter',
          created: '2026-12-10',
          deadline: '',
        },
      ],
      parked: [
        {
          taskId: 'TASK-20261210-001',
          title: 'Parked Mega Feature (epic)',
          agent: 'gunny',
          created: '2026-12-10',
        },
      ],
      stats: {},
    };
    flagTaskBoardStuck(board, NOW_DEC25, 5);
    // Day 22: children of a parked epic are each judged on their own.
    assert.equal(board.stats.stuck, 2);
    const counted = board.inProgress.filter(t => t.isStuck === true);
    assert.equal(counted.length, 2);
    for (const c of counted) assert.equal(c.stuckClass, 'idle');
  });

  it('ensures headline count matches listed rows 1-to-1 and every counted row has a nextActor', () => {
    const board = {
      inProgress: [
        { taskId: 'TASK-20261218-008', title: 'Overdue task', agent: 'luther', created: '2026-12-19', deadline: '2026-12-19' },
        { taskId: 'TASK-20261204-002', title: 'Idle task', agent: '', created: '2026-12-04', deadline: '' },
        { taskId: 'TASK-20261202-003', title: 'Waiting on Accupac', agent: 'alec', created: '2026-12-02', deadline: '2027-01-08' },
        { taskId: 'TASK-20261225-008', title: 'Fresh task started today', agent: 'luther', created: '2026-12-25', deadline: '2026-12-25' },
      ],
      parked: [],
      stats: {},
    };
    flagTaskBoardStuck(board, NOW_DEC25, 5);
    const listed = board.inProgress.filter(t => t.isStuck === true);
    assert.equal(board.stats.stuck, listed.length);
    const classSum = Object.values(board.stats.stuckByClass).reduce((a, b) => a + b, 0);
    assert.equal(classSum, board.stats.stuck);
    for (const row of listed) {
      assert.ok(STUCK_CLASSES.includes(row.stuckClass), 'valid stuckClass: ' + row.stuckClass);
      // Day 22: nextActor is a parsed name, or null when the row states none (shown as "not stated").
      assert.ok(row.nextActor === null || (typeof row.nextActor === 'string' && row.nextActor.trim().length > 0), 'nextActor parsed or null');
      assert.equal(typeof row.nextActorParsed, 'boolean');
    }
  });

  it('declares Lex morning queue as on_demand in routine-schedules.json so routine-health does not false-flag it', () => {
    const cadence = require('../lib/cadence');
    const alertPolicy = require('../lib/alertPolicy');
    const { deriveHeartbeatKeys } = require('../lib/agents');
    const { parseHeartbeatFilename } = require('../lib/taskClassification');

    const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'routine-schedules.json'), 'utf8'));
    const entry = (cfg.schedules || []).find(s => s.agent === 'lex' && s.job === 'morning queue');
    assert.ok(entry, 'Lex morning queue schedule entry exists');
    assert.equal(entry.cadence, 'on_demand');

    const registry = [{ nickname: 'Lex', status: 'Active', heartbeats: '`Heartbeats/Lex/`' }];
    const heartbeats = [
      '2026-12-21-1133-morning-queue.md',
      '2026-12-22-0557-morning-queue.md',
      '2026-12-23-0540-morning-queue.md',
    ].map(filename => Object.assign(parseHeartbeatFilename(filename, 'Lex'), { filename, docPath: 'Heartbeats/Lex/' + filename }));

    const cad = cadence.buildCadence({
      registry,
      registryText: '',
      heartbeats,
      standing: [],
      declaredSchedules: cadence.loadDeclaredSchedules(),
      retiredPolicy: { jobs: [], agents: [] },
      deriveKeys: r => deriveHeartbeatKeys(r, []),
      matchRetired: alertPolicy.matchRetired,
      now: NOW_DEC25,
    });
    const lexAgent = cad.agents.find(a => a.name === 'Lex');
    const mqJob = lexAgent && lexAgent.jobs.find(j => j.job === 'morning queue');
    assert.ok(mqJob, 'Lex morning queue job present in cadence');
    assert.equal(mqJob.state, 'on_demand');

    const health = buildRoutineHealth({
      cadence: cad,
      heartbeats,
      contents: new Map(),
      registry,
      deriveKeys: r => deriveHeartbeatKeys(r, []),
      now: NOW_DEC25,
    });
    const lexFlagged = (health.flagged || []).filter(f => String(f.agent || '').toLowerCase() === 'lex' && f.job === 'morning queue');
    assert.equal(lexFlagged.length, 0, 'Lex morning queue must not be flagged');
  });

  it('renders actionable stuck & waiting panels in views/task-board.ejs with theme tokens', () => {
    const html = fs.readFileSync(path.join(ROOT, 'views', 'task-board.ejs'), 'utf8');
    assert.match(html, /id="stuck-summary-bar"/);
    assert.match(html, /id="waiting-apart-bar"/);
    assert.match(html, /renderStuckAndWaiting/);
    assert.match(html, /Next:/);
  });
});
