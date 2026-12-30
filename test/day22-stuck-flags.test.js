'use strict';
// OverClaw Day 22: every Task Board stuck flag is real and names its next actor (TASK-20261230-013).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const {
  flagStuckTask, flagTaskBoardStuck, stuckHintsFromText, firstActor,
} = require('../lib/taskFlags');
const { classifyTask } = require('../lib/taskClassification');
const VaultReader = require('../lib/VaultReader');
const cadence = require('../lib/cadence');
const rh = require('../lib/routineHealth');
const L = require('../lib/flagLedger');
const partialRun = require('../lib/partialRun');
const { deriveHeartbeatKeys } = require('../lib/agents');
const alertPolicy = require('../lib/alertPolicy');
const { parseHeartbeatFilename } = require('../lib/taskClassification');

const NOW = Date.parse('2026-12-30T15:40:00Z'); // 10:40 AM ET, 2026-12-30
const BT = String.fromCharCode(96);

function board(inProgress, extra = {}) {
  const b = Object.assign({ inProgress, parked: [], stats: {} }, extra);
  flagTaskBoardStuck(b, NOW, 5);
  return b;
}

// ---------------------------------------------------------------------------
// Brad (1): tasks wrongly marked stuck
// ---------------------------------------------------------------------------

test('Brad (1) a task wrongly marked stuck: standing order with task file status standing is never stuck', () => {
  const info = classifyTask({
    taskId: 'TASK-20261203-012',
    title: 'Swarm BrainStore write consistency',
    frontmatter: { status: 'standing', created: '2026-12-03' },
    body: 'Jimmy 12/3 standing order.',
    heartbeats: [],
    section: 'inProgress',
  });
  assert.equal(info.type, 'standing', 'status: standing in the task file is recognized');
  const b = board([{ taskId: 'TASK-20261203-012', title: 'Swarm BrainStore write consistency', agent: 'gunny', created: '2026-12-03', deadline: '', type: info.type }]);
  assert.notEqual(b.inProgress[0].isStuck, true);
  assert.equal(b.stats.stuck, 0);
});

test('Brad (1) a task wrongly marked stuck: an epic is a roll-up and is not counted, even when idle for weeks', () => {
  const b = board([{
    taskId: 'TASK-20261206-001',
    title: 'Here2Fish Hyper-Local Fishing Forecast & Catch-Driven Matchmaking (epic) Next step: TASK-20261206-006, audit the existing engine. Next actor: lex, then luther reviews.',
    agent: 'gunny', created: '2026-12-06', deadline: '',
  }]);
  const epic = b.inProgress[0];
  assert.equal(epic.isStuck, false);
  assert.equal(epic.isEpicRollup, true);
  assert.equal(epic.epicNextActor, 'lex');
  assert.match(epic.epicNextStep, /TASK-20261206-006/);
  assert.equal(b.stats.stuck, 0);
});

test('Brad (1) a task wrongly marked stuck: open-until date and re-dated future deadline are not overdue', () => {
  const openUntil = { taskId: 'TASK-A', title: 'Sampling restore. Open until 2027-01-04. Next actor: luther.', agent: 'luther, peter', created: '2026-12-10', deadline: '2026-12-29' };
  const future = { taskId: 'TASK-B', title: 'Sampling restore', agent: 'luther', created: '2026-12-28', deadline: '2027-01-04 5:00 PM ET' };
  const b = board([openUntil, future]);
  assert.equal(openUntil.isStuck, false, 'explicit open-until in the future is not stuck');
  assert.equal(openUntil.openUntil, '2027-01-04');
  assert.notEqual(future.isOverdue, true, 'future deadline is not overdue');
  assert.equal(b.stats.stuck, 0);
});

test('open-until stops protecting once the date has passed', () => {
  const t = { taskId: 'TASK-C', title: 'Sampling restore. Open until 2026-12-20.', agent: 'luther', created: '2026-12-10', deadline: '2026-12-21' };
  flagStuckTask(t, NOW, 5);
  assert.equal(t.isStuck, true);
  assert.equal(t.stuckClass, 'overdue');
});

test('open-until can also come from the task file', () => {
  const t = { taskId: 'TASK-D', title: 'Sampling restore', agent: 'luther', created: '2026-12-10', deadline: '2026-12-21', docOpenUntil: '2027-01-04' };
  flagStuckTask(t, NOW, 5);
  assert.notEqual(t.isStuck, true);
});

// ---------------------------------------------------------------------------
// Brad (2): a truly stuck task that must not be missed
// ---------------------------------------------------------------------------

test('Brad (2) a truly stuck task that must not be missed: overdue with an active owner and no progress still flags', () => {
  const t = { taskId: 'TASK-20261215-099', title: 'Ship the export fix', agent: 'peter', created: '2026-12-15', deadline: '2026-12-20' };
  const b = board([t]);
  assert.equal(t.isStuck, true);
  assert.equal(t.stuckClass, 'overdue');
  assert.equal(b.stats.stuck, 1);
  assert.match(t.stuckReason, /Remaining gate not stated/);
  assert.match(t.stuckReason, /Next actor not stated/);
});

test('Brad (2) a truly stuck task that must not be missed: an idle child of an epic flags on its own', () => {
  const b = board([
    { taskId: 'TASK-20261206-001', title: 'Forecast (epic)', agent: 'gunny', created: '2026-12-06', deadline: '' },
    { taskId: 'TASK-20261206-005', title: 'Phase 1: US-wide public-report crawl research and cold-start seeding plan', parentTaskId: 'TASK-20261206-001', agent: 'gunny', created: '2026-12-06', deadline: '' },
  ]);
  const child = b.inProgress[1];
  assert.equal(child.isStuck, true, 'idle child is not hidden under its epic');
  assert.equal(child.stuckClass, 'idle');
  assert.equal(b.inProgress[0].isStuck, false);
  assert.equal(b.stats.stuck, 1);
});

// ---------------------------------------------------------------------------
// Scope 1: remaining gate and next actor
// ---------------------------------------------------------------------------

test('next-actor parsing: the stuck flag names the remaining gate and the next actor, even when not the owner', () => {
  const t = {
    taskId: 'TASK-20261218-008',
    title: 'Scrubs approvals. Remaining gate: Scoreboard/scrubs-daily.md refresh (still 12/5). Next actor: peter, then luther closes.',
    agent: 'luther \u2192 peter', created: '2026-12-19', deadline: '2026-12-19 (late; scoreboard only)',
  };
  board([t]);
  assert.equal(t.isStuck, true);
  assert.equal(t.remainingGate, 'Scoreboard/scrubs-daily.md refresh (still 12/5)');
  assert.equal(t.nextActor, 'peter');
  assert.equal(t.nextActorDiffersFromOwner, true);
});

test('next-actor parsing: falls back to the task file, and says plainly when nothing is stated', () => {
  const fromDoc = { taskId: 'TASK-E', title: 'Wiz 360 deployed', agent: 'luther', created: '2026-12-18', deadline: 'none', docRemainingGate: 'live SHA check', docNextActor: 'peter' };
  const none = { taskId: 'TASK-F', title: 'Something old', agent: 'luther', created: '2026-12-01', deadline: '' };
  board([fromDoc, none]);
  assert.equal(fromDoc.remainingGate, 'live SHA check');
  assert.equal(fromDoc.nextActor, 'peter');
  assert.equal(none.nextActor, null);
  assert.equal(none.remainingGate, null);
  assert.match(none.stuckReason, /Remaining gate not stated\. Next actor not stated/);
  assert.equal(firstActor('TBD'), '');
  assert.equal(stuckHintsFromText('no labels here').nextActor, '');
});

// ---------------------------------------------------------------------------
// Brad (3): partial heartbeat after a fail
// ---------------------------------------------------------------------------

const FAIL_0737 = [
  '---', 'title: BJB autopost sync health 2026-12-30 7:37 AM ET', 'agent: luther', 'date: 2026-12-30',
  'asOfET: 2026-12-30 7:37 AM ET', 'job: bjb-autopost-sync-health', 'status: fail', '---', '',
  '# BJB autopost sync health, 2026-12-30 7:37 AM ET', '', 'status: fail', 'Blocker: HTTP Error 403: Forbidden', '',
].join('\n');
const PARTIAL_0756 = [
  '---', 'title: BJB autopost sync health 2026-12-30 7:56 AM ET', 'agent: luther', 'date: 2026-12-30',
  'asOfET: 2026-12-30 7:56 AM ET', 'job: bjb-autopost-sync-health', 'status: partial', '---', '',
  '# BJB autopost sync health, 2026-12-30 7:56 AM ET', '', 'status: partial', '',
  'Totals: configured 76, enabled 73, OK 66, FAIL 3, WARN-stale 0, muted 4.', '',
  'FAIL names: Crew & Co, Freedom Boat Club, Maersk', '',
].join('\n');
const OK_RUN = ['---', 'job: bjb-autopost-sync-health', 'status: ok', '---', '', 'fine', ''].join('\n');

function writeHb(dir, rel, body) {
  const full = path.join(dir, '08 - QA-and-Monitoring', 'Heartbeats', rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, body);
}

function healthFor(runs, now) {
  const heartbeats = [];
  const contents = new Map();
  for (const r of runs) {
    const filename = r.stamp + '-bjb-autopost-sync-health.md';
    const docPath = '08 - QA-and-Monitoring/Heartbeats/Grok-Bot/Luther/' + filename;
    heartbeats.push(Object.assign(parseHeartbeatFilename(filename, 'Luther'), { machine: 'Grok-Bot', subAgent: 'Luther', filename, docPath }));
    contents.set(docPath, r.body);
  }
  const registry = [{ nickname: 'Luther', status: 'Active', heartbeats: BT + 'Heartbeats/Grok-Bot/Luther/' + BT }];
  const cad = cadence.buildCadence({
    registry, registryText: '', heartbeats, standing: [], retiredPolicy: { jobs: [], agents: [] },
    deriveKeys: r => deriveHeartbeatKeys(r, []), matchRetired: alertPolicy.matchRetired, now,
  });
  return rh.buildRoutineHealth({ cadence: cad, heartbeats, contents, registry, deriveKeys: r => deriveHeartbeatKeys(r, []), now });
}

test('Brad (3) a partial heartbeat after a fail: heartbeat alerts keep the fail open and show the newer partial state and failing feeds', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-day22-alert-'));
  for (const d of ['26', '27', '28', '29']) writeHb(dir, 'Grok-Bot/Luther/2026-12-' + d + '-07-35-bjb-autopost-sync-health.md', OK_RUN);
  writeHb(dir, 'Grok-Bot/Luther/2026-12-30-07-37-bjb-autopost-sync-health.md', FAIL_0737);
  writeHb(dir, 'Grok-Bot/Luther/2026-12-30-07-56-bjb-autopost-sync-health.md', PARTIAL_0756);
  const alerts = await new VaultReader(dir).getAlerts({ recentDays: 7, nowMs: NOW });
  const fail = alerts.find(a => String(a.filename).includes('07-37'));
  assert.ok(fail, 'the 7:37 fail alert is listed');
  assert.equal(fail.isResolved, false, 'a newer partial run does not close the fail');
  assert.notEqual(fail.resolutionStatus, 'superseded');
  assert.equal(fail.supersededByPartial, true);
  assert.equal(fail.currentState, 'partial');
  assert.equal(fail.failCount, 3);
  assert.deepEqual(fail.failNames, ['Crew & Co', 'Freedom Boat Club', 'Maersk']);
  assert.match(fail.alertDetail, /partial, 3 FAIL: Crew & Co, Freedom Boat Club, Maersk/);
});

test('Brad (3) a partial heartbeat after a fail: routine health flags the routine as partial and does not treat it as healthy', () => {
  const runs = [];
  for (const d of ['26', '27', '28', '29']) runs.push({ stamp: '2026-12-' + d + '-07-35', body: OK_RUN });
  runs.push({ stamp: '2026-12-30-07-37', body: FAIL_0737 });
  runs.push({ stamp: '2026-12-30-07-56', body: PARTIAL_0756 });
  const out = healthFor(runs, NOW);
  const r = out.agents.flatMap(a => a.routines).find(x => x.job === 'bjb autopost sync health');
  assert.ok(r, 'routine row exists: ' + JSON.stringify(out.agents.map(a => a.routines.map(x => x.job))));
  assert.equal(r.outcome, 'partial');
  assert.equal(r.flagged, true);
  assert.deepEqual(r.failNames, ['Crew & Co', 'Freedom Boat Club', 'Maersk']);
  assert.ok(out.flagged.some(x => x.job === 'bjb autopost sync health'));
  // Ledger: the open routine-health flag stays open because the routine is still flagged.
  const db = new Database(':memory:');
  L.ensureSchema(db);
  const key = L.routineKey('Luther', 'bjb autopost sync health');
  L.observe(db, { routine: { flagged: [{ key, item: 'Luther: bjb autopost sync health (failed)' }], rows: new Map([[key, { flagged: true, outcome: 'failed' }]]) } }, Date.parse('2026-12-30T12:39:00Z'));
  L.observe(db, { routine: { flagged: [{ key, item: 'Luther: bjb autopost sync health (partial)' }], rows: new Map([[key, r]]) } }, Date.parse('2026-12-30T12:59:00Z'));
  const led = db.prepare('SELECT * FROM flag_ledger WHERE item_key = ?').get(key);
  assert.equal(led.cleared_at, null, 'partial after fail does not clear the fail as false');
  assert.equal(led.outcome, 'open');
});

test('a partial run with no earlier failure is still not a failure', () => {
  const runs = [];
  for (const d of ['26', '27', '28', '29', '30']) runs.push({ stamp: '2026-12-' + d + '-07-35', body: d === '30' ? PARTIAL_0756 : OK_RUN });
  const out = healthFor(runs, NOW);
  const r = out.agents.flatMap(a => a.routines).find(x => x.job === 'bjb autopost sync health');
  assert.equal(r.flagged, false);
  assert.notEqual(r.outcome, 'partial');
});

test('a newer OK run after the partial closes the earlier fail', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-day22-ok-'));
  writeHb(dir, 'Grok-Bot/Luther/2026-12-30-07-37-bjb-autopost-sync-health.md', FAIL_0737);
  writeHb(dir, 'Grok-Bot/Luther/2026-12-30-07-56-bjb-autopost-sync-health.md', PARTIAL_0756);
  writeHb(dir, 'Grok-Bot/Luther/2026-12-30-09-30-bjb-autopost-sync-health.md', OK_RUN);
  const alerts = await new VaultReader(dir).getAlerts({ recentDays: 7, nowMs: NOW });
  const fail = alerts.find(a => String(a.filename).includes('07-37'));
  assert.ok(fail);
  assert.equal(fail.isResolved, true);
  assert.equal(fail.resolutionStatus, 'superseded');
});

test('partial failure names parse from the real 7:56 heartbeat format', () => {
  const f = partialRun.parsePartialFailures(PARTIAL_0756, {});
  assert.equal(f.failCount, 3);
  assert.deepEqual(f.failNames, ['Crew & Co', 'Freedom Boat Club', 'Maersk']);
});

test('ledger: standing orders and epics that stop counting are cleared as false, not "no longer on the board"', () => {
  assert.equal(L.taskClearOutcome({ column: 'standing', task: null }).outcome, 'false');
  assert.equal(L.taskClearOutcome({ column: 'inProgress', task: { isEpicRollup: true, isStuck: false } }).outcome, 'false');
  assert.equal(L.taskClearOutcome({ column: 'inProgress', task: { isStuck: true } }).cleared, false);
});

test('a row with a deadline today or later is not idle, and flags as overdue once the deadline passes', () => {
  const row = (deadline) => ({ taskId: 'TASK-20261206-005', title: 'Phase 1. Remaining gate: file the site table. Next actor: gunny. Header `gunny`.', agent: 'gunny', created: '2026-12-06', deadline });
  const at = (deadline, iso) => { const t = row(deadline); flagStuckTask(t, Date.parse(iso), 5); return t; };
  for (const [deadline, iso] of [
    ['2027-01-06 5:00 PM ET', '2026-12-30T15:40:00Z'],
    ['2027-01-06 5:00 PM ET', '2027-01-07T04:59:00Z'], // 11:59 PM ET on the deadline day
    ['2026-12-30', '2026-12-30T15:40:00Z'],
  ]) {
    const t = at(deadline, iso);
    assert.notEqual(t.isStuck, true, deadline + ' at ' + iso);
    assert.notEqual(t.stuckClass, 'idle');
  }
  const late = at('2027-01-06 5:00 PM ET', '2027-01-07T05:01:00Z'); // 12:01 AM ET the next day
  assert.equal(late.isStuck, true);
  assert.equal(late.stuckClass, 'overdue');
  assert.equal(late.nextActor, 'gunny');
  assert.match(late.stuckReason, /Remaining gate: file the site table\. Next actor: gunny$/);
  const undated = at('', '2026-12-30T15:40:00Z');
  assert.equal(undated.isStuck, true, 'an idle row with no deadline still flags');
  assert.equal(undated.stuckClass, 'idle');
});

test('next actor names: sentences, initials, titles, and a name followed by an action', () => {
  assert.equal(firstActor('gunny. Header `gunny`.'), 'gunny');
  assert.equal(firstActor('J. Smith. Header x'), 'J. Smith');
  assert.equal(firstActor('Dr. Smith'), 'Dr. Smith');
  assert.equal(firstActor('luther, recheck on/after 2027-01-04.'), 'luther');
  assert.equal(firstActor('luther, confirm with Zai whether a hold exists; if none, run it'), 'luther');
  assert.equal(firstActor('peter, brad'), 'peter, brad');
  assert.equal(firstActor('blocked, check with Peter tomorrow about it'), '');
  assert.equal(firstActor('pending sign-off, which needs several people to agree first'), '');
});
