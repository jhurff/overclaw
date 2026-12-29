'use strict';

// Daily -> weekdays-only schedule change: change-point detection, no weekend
// late flags for weekday-only routines, real weekday misses still flag, a
// weekend gap on a true daily routine still flags, learned schedule on the
// cadence and routine health rows, and flag ledger rows cleared as false.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { deriveHeartbeatKeys } = require('../lib/agents');
const alertPolicy = require('../lib/alertPolicy');
const cadence = require('../lib/cadence');
const rh = require('../lib/routineHealth');
const ledger = require('../lib/flagLedger');

const { etWallToMs, buildCadence } = cadence;
const HOUR = 3600e3;
const DAY = 24 * HOUR;
const ROOT = path.join(__dirname, '..');

function et(y, mo, d, h, mi) { return etWallToMs(y, mo, d, h || 0, mi || 0, 0); }
function stamp(ms) {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  const p = {};
  for (const x of f.formatToParts(new Date(ms))) p[x.type] = x.value;
  return p.year + '-' + p.month + '-' + p.day + 'T' + p.hour + ':' + p.minute;
}
function runs(agent, job, times) {
  return times.map(ms => {
    const st = stamp(ms);
    const filename = st.replace('T', '-').replace(':', '-') + '-' + job.replace(/ /g, '-') + '.md';
    return { machine: 'Pool', subAgent: agent, date: st, type: job, filename, docPath: '08 - QA-and-Monitoring/Heartbeats/Pool/' + agent + '/' + filename };
  });
}
const registry = [{ nickname: 'alpha', status: 'Active', heartbeats: 'Heartbeats/Pool/alpha/' }];
function build(heartbeats, now, extra = {}) {
  return buildCadence(Object.assign({
    registry, registryText: '', heartbeats, standing: [], retiredPolicy: { jobs: [], agents: [] },
    deriveKeys: r => deriveHeartbeatKeys(r, []), matchRetired: alertPolicy.matchRetired, declaredSchedules: [], now,
  }, extra));
}
function jobOf(out, job) {
  const a = out.agents.find(x => x.name === 'alpha');
  return a && a.jobs.find(j => j.job === job);
}
function health(heartbeats, now) {
  const cad = build(heartbeats, now);
  const contents = new Map(heartbeats.map(h => [h.docPath, '---\nstatus: ok\n---\n']));
  return rh.buildRoutineHealth({ cadence: cad, heartbeats, contents, registry, deriveKeys: r => deriveHeartbeatKeys(r, []), now });
}

// Invented routines with the same shape as the two real ones: daily (weekends
// included) through Sun 12/20, then weekdays only Mon 12/21 to Fri 12/25.
function pickupTimes() {
  const t = [];
  for (const d of [12, 13, 14, 15, 16, 17, 18, 19, 20]) t.push(et(2026, 12, d, 7, 40));
  for (const [d, h, m] of [[21, 7, 32], [22, 8, 25], [23, 8, 31], [24, 8, 29], [25, 8, 33]]) t.push(et(2026, 12, d, h, m));
  return t;
}
function tenderTimes() {
  const t = [];
  for (const d of [12, 13, 14, 16, 17, 18, 19, 20]) { t.push(et(2026, 12, d, 8, 2)); t.push(et(2026, 12, d, 16, 3)); }
  t.push(et(2026, 12, 15, 16, 3));
  for (const [d, h, m] of [[21, 8, 4], [22, 8, 33], [23, 8, 26], [24, 8, 29], [25, 8, 32]]) t.push(et(2026, 12, d, h, m));
  return t;
}
const SUN = et(2026, 12, 27, 10, 31);

test('daily to weekdays-only change is detected and not late on Saturday or Sunday; next due Monday', () => {
  for (const [job, times] of [['board pickup', pickupTimes()], ['loop tender', tenderTimes()]]) {
    for (const now of [et(2026, 12, 26, 18, 0), SUN]) {
      const out = build([...runs('alpha', job, times)], now);
      const j = jobOf(out, job);
      assert.equal(j.weekdays, true, job + ' ' + JSON.stringify(j));
      assert.equal(j.scheduleChangedToWeekdays, true, job);
      assert.equal(j.state, 'on_time', job + ' ' + j.reason);
      assert.match(j.nextDue.et, /^Mon Dec 28 /, job + ' next due ' + j.nextDue.et);
      assert.match(j.learnedSchedule, /^weekdays, about 8:\d\d AM ET \(moved from daily to weekdays only after Sun Dec 20 ET\)$/, j.learnedSchedule);
      assert.equal(out.summary.flagged, 0);
      const slim = cadence.expandCadencePayload(cadence.slimCadencePayload(out));
      assert.equal(slim.agents[0].jobs.find(x => x.job === job).learnedSchedule, j.learnedSchedule);
    }
    const h = health(runs('alpha', job, times), SUN);
    const row = h.agents[0].routines.find(r => r.job === job);
    assert.equal(row.flagged, false, JSON.stringify(row));
    assert.equal(row.outcome, 'ok');
    assert.match(row.learnedSchedule, /^weekdays, about /);
    assert.equal(h.summary.flagged, 0);
  }
});

test('change point: older daily runs are left out of the interval', () => {
  const j = jobOf(build(runs('alpha', 'loop tender', tenderTimes()), SUN), 'loop tender');
  // Twice a day before 12/21 gave a 16 h median; since the change it runs once each weekday.
  assert.match(j.expectedCadence, /^weekdays, every 24 h$/);
});

test('a changed weekday-only routine that misses Monday still flags on Tuesday', () => {
  for (const [job, times] of [['board pickup', pickupTimes()], ['loop tender', tenderTimes()]]) {
    const mon = jobOf(build(runs('alpha', job, times), et(2026, 12, 28, 15, 0)), job);
    assert.equal(mon.state, 'on_time', job + ' Monday afternoon is inside grace: ' + mon.reason);
    const tue = jobOf(build(runs('alpha', job, times), et(2026, 12, 29, 9, 15)), job);
    assert.equal(tue.state, 'late', job + ' ' + tue.reason);
    assert.match(tue.reason, /^No heartbeat since Fri Dec 25/);
    const h = health(runs('alpha', job, times), et(2026, 12, 29, 9, 15));
    assert.equal(h.agents[0].routines.find(r => r.job === job).flagged, true);
  }
});

test('a changed weekday-only routine that runs Monday is on time', () => {
  const times = [...pickupTimes(), et(2026, 12, 28, 8, 30)];
  const j = jobOf(build(runs('alpha', 'board pickup', times), et(2026, 12, 28, 12, 0)), 'board pickup');
  assert.equal(j.state, 'on_time', j.reason);
});

test('a weekend-only gap on a true daily routine still flags', () => {
  // Daily every day, weekends included, through Fri 12/25, then silent.
  const t = [];
  for (const d of [12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25]) t.push(et(2026, 12, d, 9, 0));
  // Declared daily (registry) wins over inference.
  const declared = jobOf(build(runs('alpha', 'nightly sync', t), SUN, { registryText: '## Agent Cards\n\n### alpha\n- **Routines:**\n  - nightly sync, daily\n' }), 'nightly sync');
  assert.equal(declared.weekdays, false, JSON.stringify(declared));
  assert.equal(declared.state, 'late', declared.reason);
});

test('a daily routine that also went quiet on a weekday is not treated as a schedule change', () => {
  // Sat 11/28 through Thu 12/3, checked Sun 12/6: Friday 12/4 was missed too.
  const t = [];
  for (let i = 0; i < 6; i++) t.push(et(2026, 11, 28, 12, 0) + i * DAY);
  const j = jobOf(build(runs('alpha', 'day job', t), et(2026, 12, 6, 0, 40)), 'day job');
  assert.equal(j.scheduleChangedToWeekdays, false);
  assert.equal(j.state, 'late', j.reason);
});

test('learned schedule is shown for ordinary daily and weekday routines', () => {
  const daily = [];
  for (const d of [20, 21, 22, 23, 24, 25, 26, 27]) daily.push(et(2026, 12, d, 9, 55));
  const j = jobOf(build(runs('alpha', 'growth loop', daily), et(2026, 12, 27, 10, 0)), 'growth loop');
  assert.equal(j.learnedSchedule, 'daily, about 9:55 AM ET');
  const wk = [];
  for (const [mo, d] of [[12, 7], [12, 8], [12, 9], [12, 10], [12, 11], [12, 14], [12, 15], [12, 16], [12, 17], [12, 18]]) wk.push(et(2026, mo, d, 17, 55));
  const w = jobOf(build(runs('alpha', 'business daily', wk), et(2026, 12, 21, 10, 0)), 'business daily');
  assert.equal(w.learnedSchedule, 'weekdays, about 5:55 PM ET');
});

test('flag ledger: weekend false-late rows clear as false and are not deleted', () => {
  const db = new Database(':memory:');
  ledger.ensureSchema(db);
  const keys = ['alpha::board pickup', 'alpha::loop tender'];
  const flaggedRows = keys.map(k => ({ key: k, item: k.replace('::', ': ') + ' (no heartbeat)' }));
  const T0 = et(2026, 12, 26, 17, 0);
  ledger.observe(db, {
    routine: { flagged: flaggedRows, rows: new Map(keys.map(k => [k, { flagged: true, outcome: 'no_heartbeat' }])) },
    errors: {},
  }, T0);
  let rows = db.prepare('SELECT * FROM flag_ledger ORDER BY id').all();
  assert.equal(rows.length, 2);
  assert.ok(rows.every(r => r.outcome === 'open'));

  // After the fix the same routines are on time on Sunday.
  const hb = [...runs('alpha', 'board pickup', pickupTimes()), ...runs('alpha', 'loop tender', tenderTimes())];
  const h = health(hb, SUN);
  const map = new Map();
  for (const a of h.agents) for (const r of a.routines) map.set(ledger.routineKey(r.agent, r.job), r);
  const stillFlagged = h.flagged.map(r => ({ key: ledger.routineKey(r.agent, r.job), item: r.job }));
  ledger.observe(db, { routine: { flagged: stillFlagged, rows: map }, errors: {} }, SUN);
  rows = db.prepare('SELECT * FROM flag_ledger ORDER BY id').all();
  assert.equal(rows.length, 2, 'rows are kept');
  for (const r of rows) {
    assert.equal(r.outcome, 'false', JSON.stringify(r));
    assert.ok(r.cleared_at != null);
  }
  db.close();
});

test('UI shows the learned schedule with text only', () => {
  for (const f of ['public/cadence.js', 'public/routine-health.js']) {
    const s = fs.readFileSync(path.join(ROOT, f), 'utf8');
    assert.match(s, /Learned schedule: /, f);
    assert.doesNotMatch(s, /innerHTML|insertAdjacentHTML|outerHTML/, f);
  }
});
