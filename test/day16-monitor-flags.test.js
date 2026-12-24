'use strict';

// TASK-20261224-009: date-only heartbeat names, daily active windows, and
// Buster's reply-on-request "gunny 4am brief". Invented agents except the
// declared Buster row, which is read from config/routine-schedules.json.

const test = require('node:test');
const assert = require('node:assert/strict');
const { deriveHeartbeatKeys } = require('../lib/agents');
const alertPolicy = require('../lib/alertPolicy');
const cadence = require('../lib/cadence');
const routineHealth = require('../lib/routineHealth');
const { parseHeartbeatFilename } = require('../lib/taskClassification');

const { etWallToMs, buildCadence, resolveHeartbeatWhen } = cadence;
const BT = String.fromCharCode(96);
const HOUR = 3600e3;
const MIN = 60e3;

function et(y, mo, d, h, mi) { return etWallToMs(y, mo, d, h || 0, mi || 0, 0); }

function stamp(ms, withTime = true) {
  const f = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  });
  const p = {};
  for (const x of f.formatToParts(new Date(ms))) p[x.type] = x.value;
  return withTime ? p.year + '-' + p.month + '-' + p.day + 'T' + p.hour + ':' + p.minute : p.year + '-' + p.month + '-' + p.day;
}

function runs(agent, job, times) {
  return times.map(ms => ({
    machine: 'Pool', subAgent: agent, date: stamp(ms, true), type: job.replace(/-/g, ' '),
    filename: stamp(ms, true).replace('T', '-').replace(':', '-') + '-' + job + '.md',
    docPath: 'hb/' + agent + '/' + stamp(ms, true).replace('T', '-').replace(':', '-') + '-' + job + '.md',
  }));
}

/** A date-only heartbeat file (YYYY-MM-DD-job.md) saved at savedAt. */
function dateOnly(agent, job, day, savedAt) {
  const filename = day + '-' + job + '.md';
  const parsed = parseHeartbeatFilename(filename, 'Pool/' + agent);
  return Object.assign(parsed, { filename, savedAt, docPath: 'hb/' + agent + '/' + filename });
}

function reg(nickname, status) {
  return { nickname, status, heartbeats: BT + 'Heartbeats/Pool/' + nickname + '/' + BT };
}

function run(input) {
  return buildCadence(Object.assign({
    registry: [], registryText: '', heartbeats: [], standing: [], retiredPolicy: { jobs: [], agents: [] },
    deriveKeys: r => deriveHeartbeatKeys(r, []), matchRetired: alertPolicy.matchRetired,
  }, input));
}

function jobOf(out, agent, job) {
  const a = out.agents.find(x => x.name === agent);
  return a && a.jobs.find(j => j.job === job.replace(/-/g, ' '));
}

function health(cad, heartbeats, registry, now, contents) {
  return routineHealth.buildRoutineHealth({
    cadence: cad, heartbeats, contents: contents || new Map(), registry,
    deriveKeys: r => deriveHeartbeatKeys(r, []), now,
  });
}

// Hourly lander-style job: about 8:40 AM to 9:30 PM on Tue 12/22 and Wed 12/23.
function landerTimes(days) {
  const out = [];
  for (const d of days) {
    for (let m = 8 * 60 + 40; m <= 21 * 60 + 30; m += 62) out.push(et(2026, 12, d, 0, m));
  }
  return out;
}

// ---- 1. date-only heartbeat names ------------------------------------------

test('a date-only heartbeat saved before noon counts as a run, timed from its saved time', () => {
  const registry = [reg('alpha', 'Active')];
  const base = runs('alpha', 'lex-handoff-lander', landerTimes([21, 22, 23]));
  const now = et(2026, 12, 24, 10, 24);
  const without = jobOf(run({ registry, heartbeats: base, now }), 'alpha', 'lex-handoff-lander');
  assert.equal(without.state, 'late', 'baseline: without the 12/24 file the job is late: ' + without.reason);

  const file = dateOnly('alpha', 'lex-handoff-lander', '2026-12-24', et(2026, 12, 24, 9, 45));
  assert.equal(file.date, '2026-12-24');
  const heartbeats = [...base, file];
  const out = run({ registry, heartbeats, now });
  const job = jobOf(out, 'alpha', 'lex-handoff-lander');
  assert.equal(job.state, 'on_time', job.reason);
  assert.equal(job.lastRun.file, '2026-12-24-lex-handoff-lander.md');
  assert.equal(job.lastRun.ms, et(2026, 12, 24, 9, 45));
  assert.equal(out.summary.jobs.late, 0);

  const rh = health(out, heartbeats, registry, now);
  assert.equal(rh.flagged.length, 0, JSON.stringify(rh.flagged));
  const row = rh.agents.flatMap(a => a.routines).find(r => r.job === 'lex handoff lander');
  assert.equal(row.outcome, 'ok');
  assert.equal(row.heartbeat, file.docPath);
});

test('a date-only heartbeat is timed from a timestamp in its content when it has one', () => {
  const file = dateOnly('alpha', 'lex-handoff-lander', '2026-12-24', et(2026, 12, 24, 9, 45));
  const content = '2026-12-24 9:31 AM ET run: nothing shipped to prod.';
  const when = resolveHeartbeatWhen('2026-12-24', file, content, et(2026, 12, 24, 10, 24));
  assert.equal(when.ms, et(2026, 12, 24, 9, 31));
  assert.equal(when.timedFrom, 'content');
  const fm = resolveHeartbeatWhen('2026-12-24', file, '---\ntimestamp: 2026-12-24T09:20:00-05:00\n---\nok', et(2026, 12, 24, 10, 24));
  assert.equal(fm.ms, et(2026, 12, 24, 9, 20));
  // A stamp on another day, or after the save, is ignored; the saved time is used.
  assert.equal(resolveHeartbeatWhen('2026-12-24', file, 'next run 2026-12-25 9:00 AM ET', et(2026, 12, 24, 10, 24)).ms, et(2026, 12, 24, 9, 45));
  assert.equal(resolveHeartbeatWhen('2026-12-24', file, 'planned 2026-12-24 11:30 AM ET', et(2026, 12, 24, 10, 24)).ms, et(2026, 12, 24, 9, 45));

  const registry = [reg('alpha', 'Active')];
  const heartbeats = [...runs('alpha', 'lex-handoff-lander', landerTimes([21, 22, 23])), file];
  const contents = new Map([[file.docPath, content]]);
  const job = jobOf(run({ registry, heartbeats, contents, now: et(2026, 12, 24, 10, 24) }), 'alpha', 'lex-handoff-lander');
  assert.equal(job.lastRun.ms, et(2026, 12, 24, 9, 31));
});

test('a date-only heartbeat with no saved time still counts before noon, and a file saved later is not seen early', () => {
  const now = et(2026, 12, 24, 10, 0);
  const noSaved = resolveHeartbeatWhen('2026-12-24', {}, null, now);
  assert.equal(noSaved.ms, now);
  assert.equal(noSaved.precision, 'minute');
  // Past days keep the noon placeholder.
  assert.equal(resolveHeartbeatWhen('2026-12-22', {}, null, now).precision, 'day');
  // Minute names are unchanged.
  assert.equal(resolveHeartbeatWhen('2026-12-24T09:31', {}, null, now).ms, et(2026, 12, 24, 9, 31));

  const registry = [reg('alpha', 'Active')];
  const file = dateOnly('alpha', 'lex-handoff-lander', '2026-12-24', et(2026, 12, 24, 9, 45));
  const early = jobOf(run({ registry, heartbeats: [...runs('alpha', 'lex-handoff-lander', landerTimes([21, 22, 23])), file], now: et(2026, 12, 24, 3, 0) }), 'alpha', 'lex-handoff-lander');
  assert.equal(early.lastRun.file, '2026-12-23-21-04-lex-handoff-lander.md');
});

// ---- 2. daily active window -------------------------------------------------

test('a job with a daily active window is not late overnight', () => {
  const registry = [reg('alpha', 'Active')];
  const heartbeats = runs('alpha', 'lex-handoff-lander', landerTimes([21, 22, 23]));
  for (const now of [et(2026, 12, 23, 23, 30), et(2026, 12, 24, 0, 2), et(2026, 12, 24, 3, 0), et(2026, 12, 24, 7, 30), et(2026, 12, 24, 9, 0)]) {
    const out = run({ registry, heartbeats, now });
    const job = jobOf(out, 'alpha', 'lex-handoff-lander');
    assert.equal(job.state, 'on_time', new Date(now).toISOString() + ' ' + job.reason);
    assert.match(job.activeWindow, /AM to .* PM ET/);
    assert.equal(health(out, heartbeats, registry, now).flagged.length, 0);
  }
});

test('a real miss inside the daily active window still flags', () => {
  const registry = [reg('alpha', 'Active')];
  const heartbeats = runs('alpha', 'lex-handoff-lander', landerTimes([21, 22, 23]));
  // Last run Wed 12/23 9:30 PM. No Thursday run at all: by Thu 11:00 AM more than
  // 2 x 62 min + 30 min of active time has passed since the window opened.
  const miss = run({ registry, heartbeats, now: et(2026, 12, 24, 11, 0) });
  const job = jobOf(miss, 'alpha', 'lex-handoff-lander');
  assert.equal(job.state, 'late', job.reason);
  const rh = health(miss, heartbeats, registry, et(2026, 12, 24, 11, 0));
  assert.deepEqual(rh.flagged.map(r => [r.job, r.outcome]), [['lex handoff lander', 'no_heartbeat']]);

  // Ran at 9:31 AM Thursday, then stopped: late after about 2 intervals + grace inside the window.
  const morning = [...heartbeats, ...runs('alpha', 'lex-handoff-lander', [et(2026, 12, 24, 9, 31)])];
  assert.equal(jobOf(run({ registry, heartbeats: morning, now: et(2026, 12, 24, 11, 30) }), 'alpha', 'lex-handoff-lander').state, 'on_time');
  assert.equal(jobOf(run({ registry, heartbeats: morning, now: et(2026, 12, 24, 12, 15) }), 'alpha', 'lex-handoff-lander').state, 'late');
});

test('jobs that run around the clock, and daily jobs, get no active window', () => {
  const registry = [reg('alpha', 'Active')];
  const around = [];
  for (const d of [21, 22, 23]) for (let h = 0; h < 24; h++) around.push(et(2026, 12, d, h, 5));
  const hourly = jobOf(run({ registry, heartbeats: runs('alpha', 'relay-watch', around), now: et(2026, 12, 24, 0, 40) }), 'alpha', 'relay-watch');
  assert.equal(hourly.activeWindow, null);
  assert.equal(hourly.state, 'on_time');
  const missed = jobOf(run({ registry, heartbeats: runs('alpha', 'relay-watch', around), now: et(2026, 12, 24, 3, 0) }), 'alpha', 'relay-watch');
  assert.equal(missed.state, 'late', missed.reason);

  const daily = [18, 19, 20, 21, 22, 23].map(d => et(2026, 12, d, 4, 0));
  const brief = jobOf(run({ registry, heartbeats: runs('alpha', 'nightly-brief', daily), now: et(2026, 12, 24, 5, 0) }), 'alpha', 'nightly-brief');
  assert.equal(brief.activeWindow, null);
});

// ---- 3. Buster reply-on-request job ----------------------------------------

test('Buster gunny 4am brief is declared on_demand and is never late or no_heartbeat', () => {
  const declared = cadence.loadDeclaredSchedules();
  const row = declared.find(r => r.agent === 'buster' && r.job === 'gunny 4am brief');
  assert.ok(row && row.cadence === 'on_demand', JSON.stringify(declared));

  const registry = [reg('buster', 'Active'), reg('gunny', 'Active')];
  const buster = [10, 14, 15, 16, 17, 18, 19, 20, 21].map(d => et(2026, 12, d, 3, 45));
  const gunny = [18, 19, 20, 21, 22, 23].map(d => et(2026, 12, d, 3, 55));
  const heartbeats = [...runs('buster', 'gunny-4am-brief', buster), ...runs('gunny', 'cos-4am-brief', gunny)];
  const undeclared = run({ registry, heartbeats, declaredSchedules: [], now: et(2026, 12, 24, 10, 24) });
  assert.equal(jobOf(undeclared, 'buster', 'gunny-4am-brief').state, 'late');

  for (const now of [et(2026, 12, 24, 10, 24), et(2026, 12, 28, 9, 0)]) {
    const out = run({ registry, heartbeats, now });
    const job = jobOf(out, 'buster', 'gunny-4am-brief');
    assert.equal(job.state, 'on_demand', job.reason);
    assert.equal(job.cadenceSource, 'declared');
    assert.ok(!out.flags.some(f => f.agent === 'buster'));
    // Gunny's own scheduled brief is not covered by Buster's declaration.
    assert.equal(health(out, heartbeats, registry, now).flagged.filter(r => r.agent === 'buster').length, 0);
  }
  const missedGunny = run({ registry, heartbeats, now: et(2026, 12, 26, 12, 0) });
  assert.equal(jobOf(missedGunny, 'gunny', 'cos-4am-brief').state, 'late');
});
