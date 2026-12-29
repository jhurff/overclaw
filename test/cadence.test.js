'use strict';

// Cadence-aware silence detection: rules (lib/cadence.js), GET /api/swarm/cadence,
// and the panel on the Swarm overview and agent pages in every theme at 390px.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const BrainStore = require('../lib/BrainStore');
const { deriveHeartbeatKeys } = require('../lib/agents');
const alertPolicy = require('../lib/alertPolicy');
const { contrast, parseColor, composite, AA_TEXT } = require('../lib/contrast');
const cadence = require('../lib/cadence');

const { etWallToMs, buildCadence, parseCadence, parseAgentRoutines, addBusinessMs, weekendOverlapMs } = cadence;
const HOUR = 3600e3;
const DAY = 24 * HOUR;
const ROOT = path.join(__dirname, '..');
const CHROME = [
  process.env.CHROME_PATH,
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/local/bin/google-chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find(p => p && fs.existsSync(p));
const THEMES = ['neutral', 'matrix', 'usa', 'desert-camo', 'galactic', 'steam-railway', 'highland'];

// ---- fixtures: invented agents and jobs only ------------------------------

function et(y, mo, d, h, mi) { return etWallToMs(y, mo, d, h || 0, mi || 0, 0); }

function stamp(ms, withTime = true) {
  const f = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  });
  const p = {};
  for (const x of f.formatToParts(new Date(ms))) p[x.type] = x.value;
  return withTime ? `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}` : `${p.year}-${p.month}-${p.day}`;
}

/** Heartbeats for one job at the given epoch times. */
function runs(agent, job, times, withTime = true) {
  return times.map(ms => ({
    machine: 'Pool', subAgent: agent, date: stamp(ms, withTime), type: job.replace(/-/g, ' '),
    filename: stamp(ms, true).replace('T', '-').replace(':', '-') + '-' + job + '.md',
  }));
}

function every(startMs, stepMs, count) {
  const out = [];
  for (let i = 0; i < count; i++) out.push(startMs + i * stepMs);
  return out;
}

function reg(nickname, status, extra = {}) {
  return Object.assign({ nickname, status, heartbeats: '`Heartbeats/Pool/' + nickname + '/`' }, extra);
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

const REG_TEXT = [
  '## Agent Cards', '',
  '### alpha', '- **Routines:**', '  - nightly sync, daily', '- **Status:** Active', '',
  '### bravo', '- **Routines:** none yet', '- **Status:** Active', '',
  '### delta', '- **Routines:** none cataloged yet', '- **Status:** Active', '',
].join('\n');

// Monday 2026-12-07 10:00 ET is "now" for the fixed-time cases.
const NOW = et(2026, 12, 7, 10, 0);

// ---- time helpers ----------------------------------------------------------

test('Eastern wall-clock times resolve across daylight saving', () => {
  assert.equal(new Date(et(2026, 1, 5, 9, 0)).toISOString(), '2026-01-05T14:00:00.000Z');
  assert.equal(new Date(et(2026, 7, 6, 9, 0)).toISOString(), '2026-07-06T13:00:00.000Z');
  assert.equal(cadence.parseHeartbeatDate('2026-12-07T10:21').precision, 'minute');
  assert.equal(cadence.parseHeartbeatDate('2026-12-07').precision, 'day');
  assert.equal(cadence.parseHeartbeatDate('nonsense'), null);
});

test('weekend time is skipped, including across the spring DST change', () => {
  const fri = et(2026, 12, 4, 9, 0);
  assert.equal(weekendOverlapMs(fri, fri + 4 * DAY), 2 * DAY);
  assert.equal(addBusinessMs(fri, 24 * HOUR), et(2026, 12, 7, 9, 0));
  assert.equal(addBusinessMs(fri, 48 * HOUR), et(2026, 12, 8, 9, 0));
  const marFri = et(2026, 3, 6, 17, 0); // DST starts Sunday 2026-03-08
  assert.equal(addBusinessMs(marFri, 24 * HOUR), et(2026, 3, 9, 17, 0));
});

// ---- cadence parsing --------------------------------------------------------

test('standing-row cadences: named values and cron strings', () => {
  assert.equal(parseCadence('daily').intervalMs, DAY);
  assert.equal(parseCadence('weekdays').weekdays, true);
  assert.equal(parseCadence('weekly').intervalMs, 7 * DAY);
  assert.equal(parseCadence('monthly').intervalMs, 30 * DAY);
  const wk = parseCadence('0 9 * * 1-5');
  assert.equal(wk.weekdays, true);
  assert.equal(wk.intervalMs, DAY);
  assert.equal(parseCadence('*/30 * * * *').intervalMs, 30 * 60e3);
  assert.equal(parseCadence('0 9 * * 1').intervalMs, 7 * DAY);
  assert.equal(parseCadence('whenever'), null);
  assert.equal(parseCadence(''), null);
});

test('registry routines: none means on-demand, a list does not', () => {
  const r = parseAgentRoutines(REG_TEXT);
  assert.equal(r.alpha.onDemand, false);
  assert.match(r.alpha.text, /nightly sync/);
  assert.equal(r.bravo.onDemand, true);
  assert.equal(r.delta.onDemand, true);
});

// ---- the rules --------------------------------------------------------------

test('a daily job is late only past twice its interval plus 30 minutes, with the evidence', () => {
  const last = et(2026, 12, 4, 6, 0); // runs 06:00 every day through Friday 12/4... then silence
  const times = every(et(2026, 11, 28, 6, 0), DAY, 7); // 11/28 .. 12/4
  const hb = runs('alpha', 'nightly-sync', times);
  const base = { registry: [reg('alpha', '🟢 Active')], registryText: REG_TEXT, heartbeats: hb };
  const edge = last + 2 * DAY + 30 * 60e3;

  const inside = jobOf(run({ ...base, now: edge }), 'alpha', 'nightly-sync');
  assert.equal(inside.state, 'on_time');
  const outside = run({ ...base, now: edge + 60e3 });
  const j = jobOf(outside, 'alpha', 'nightly-sync');
  assert.equal(j.state, 'late');
  assert.equal(j.expectedCadence, 'every 24 h');
  assert.equal(outside.summary.flagged, 1);
  assert.equal(outside.flags[0].agent, 'alpha');
  assert.equal(j.evidence.runsInWindow, 7);
  assert.equal(j.evidence.lastRuns.length, 6);
  assert.match(j.evidence.lastRuns[5].file, /nightly-sync\.md$/);
  assert.match(j.lastRun.et, /Fri Dec 4 6:00 AM ET/);
  assert.match(j.nextDue.et, /Sat Dec 5 6:00 AM ET/);
});

test('fewer than 3 runs, or runs on fewer than 3 days, are learning and never flagged', () => {
  const now = et(2026, 12, 7, 10, 0);
  const two = runs('alpha', 'rare-job', [et(2026, 11, 24, 6), et(2026, 11, 25, 6)]);
  const burst = runs('alpha', 'one-day-burst', every(et(2026, 11, 30, 6), 20 * 60e3, 6));
  const out = run({ registry: [reg('alpha', 'Active')], registryText: REG_TEXT, heartbeats: [...two, ...burst], now });
  assert.equal(jobOf(out, 'alpha', 'rare-job').state, 'learning');
  assert.equal(jobOf(out, 'alpha', 'one-day-burst').state, 'learning');
  assert.equal(out.summary.flagged, 0);
});

test('a single run in 14 days is one_off and never flagged', () => {
  const now = et(2026, 12, 7, 10, 0);
  const hb = runs('alpha', 'session-log-backfill', [et(2026, 12, 5, 9)]);
  const out = run({ registry: [reg('alpha', 'Active')], registryText: REG_TEXT, heartbeats: hb, now });
  const j = jobOf(out, 'alpha', 'session-log-backfill');
  assert.equal(j.state, 'one_off');
  assert.match(j.reason, /one-off/i);
  assert.equal(out.summary.jobs.one_off, 1);
  assert.equal(out.summary.flagged, 0);
});

test('3 runs on 3 distinct days graduates out of learning', () => {
  const now = et(2026, 12, 7, 10, 0);
  const times = [et(2026, 12, 1, 9), et(2026, 12, 3, 9), et(2026, 12, 5, 9)];
  const hb = runs('alpha', 'new-routine', times);
  const out = run({ registry: [reg('alpha', 'Active')], registryText: REG_TEXT, heartbeats: hb, now });
  const j = jobOf(out, 'alpha', 'new-routine');
  assert.notEqual(j.state, 'learning');
  assert.notEqual(j.state, 'one_off');
  assert.ok(['on_time', 'late', 'irregular'].includes(j.state), 'state=' + j.state);
});

test('slimCadencePayload drops evidence and keeps the thin job row', () => {
  const last = et(2026, 12, 4, 6, 0);
  const times = every(et(2026, 11, 28, 6, 0), DAY, 7);
  const full = run({
    registry: [reg('alpha', 'Active')], registryText: REG_TEXT,
    heartbeats: runs('alpha', 'nightly-sync', times),
    now: last + 2 * DAY + 30 * 60e3 + 60e3,
  });
  const jFull = jobOf(full, 'alpha', 'nightly-sync');
  assert.equal(jFull.state, 'late');
  assert.ok(jFull.evidence && jFull.evidence.lastRuns);
  const slim = cadence.slimCadencePayload(full);
  assert.equal(slim.detail, false);
  const expanded = cadence.expandCadencePayload(slim);
  const j = jobOf(expanded, 'alpha', 'nightly-sync');
  assert.equal(j.job, 'nightly sync');
  assert.equal(j.state, 'late');
  assert.ok(j.expectedCadence);
  assert.equal(j.lastRun.et, jFull.lastRun.et);
  assert.equal(j.evidence, undefined);
  assert.equal(j.learnedSchedule === undefined || j.learnedSchedule !== j.expectedCadence, true);
  assert.ok(!('ms' in (j.lastRun || {})));
  assert.equal(slim.agents[0].registryRoutines, undefined);
  assert.ok(Array.isArray(slim.agents[0].jobs[0]));
  assert.ok(Buffer.byteLength(JSON.stringify(slim)) < Buffer.byteLength(JSON.stringify(full)));
});

test('runs older than 14 days are ignored', () => {
  const hb = runs('alpha', 'old-job', every(et(2026, 11, 1, 6), DAY, 5));
  const out = run({ registry: [reg('alpha', 'Active')], registryText: REG_TEXT, heartbeats: hb, now: NOW });
  assert.equal(jobOf(out, 'alpha', 'old-job'), undefined);
});

test('retired, not-active and on-demand agents are never flagged', () => {
  const stale = every(et(2026, 11, 24, 6), DAY, 7); // dead since 11/30
  const hb = [
    ...runs('alpha', 'dead-job', stale), ...runs('bravo', 'dead-job', stale),
    ...runs('charlie', 'dead-job', stale), ...runs('echo', 'dead-job', stale),
  ];
  const out = run({
    registry: [reg('alpha', '🔴 Retired 2026-12-04'), reg('bravo', '🟢 Active'), reg('charlie', '🟡 Expected to report; heartbeat-quiet'), reg('echo', 'Inactive')],
    registryText: REG_TEXT, heartbeats: hb, now: NOW,
  });
  assert.equal(out.summary.flagged, 1);
  assert.equal(out.flags[0].agent, 'bravo');
  const byName = n => out.agents.find(a => a.name === n);
  assert.equal(byName('alpha').state, 'retired');
  assert.deepEqual(byName('alpha').jobs, []);
  assert.equal(byName('charlie').state, 'inactive');
  assert.equal(byName('echo').state, 'inactive');
  // bravo: the registry lists no routines, but its heartbeats do repeat on a rhythm, so it is judged on it.
  assert.equal(byName('bravo').state, 'active');
  assert.equal(jobOf(out, 'bravo', 'dead-job').state, 'late');
});

test('on-demand comes from registry data and holds while heartbeats show no rhythm', () => {
  const hb = [
    ...runs('bravo', 'one-off-a', [et(2026, 12, 1, 9)]),
    ...runs('bravo', 'one-off-b', [et(2026, 12, 2, 9)]),
    ...runs('delta', 'one-off-c', [et(2026, 12, 3, 9), et(2026, 12, 4, 9)]),
  ];
  const out = run({ registry: [reg('bravo', 'Active'), reg('delta', 'Active')], registryText: REG_TEXT, heartbeats: hb, now: NOW });
  for (const n of ['bravo', 'delta']) {
    const a = out.agents.find(x => x.name === n);
    assert.equal(a.state, 'on_demand');
    assert.ok(a.jobs.every(j => j.state === 'on_demand'));
  }
  assert.equal(out.summary.flagged, 0);
  assert.equal(out.summary.agents.on_demand, 2);
  // Rename an agent in the registry text: nothing is hardcoded, so the state follows the data.
  const swapped = run({ registry: [reg('bravo', 'Active')], registryText: REG_TEXT.replace('### bravo', '### other'), heartbeats: hb, now: NOW });
  assert.notEqual(swapped.agents[0].state, 'on_demand');
});

test('a weekday job is not late over the weekend, and is late after two weekdays', () => {
  // Runs Monday to Friday at 09:00 for two weeks, nothing on weekends.
  const times = [];
  for (const [mo, d] of [[11, 23], [11, 24], [11, 25], [11, 26], [11, 27], [11, 30], [12, 1], [12, 2], [12, 3], [12, 4]]) times.push(et(2026, mo, d, 9, 0));
  const base = { registry: [reg('alpha', 'Active')], registryText: REG_TEXT, heartbeats: runs('alpha', 'weekday-report', times) };
  const mon = jobOf(run({ ...base, now: et(2026, 12, 7, 10, 0) }), 'alpha', 'weekday-report');
  assert.equal(mon.state, 'on_time');
  assert.equal(mon.weekdays, true);
  assert.match(mon.expectedCadence, /^weekdays, every 24 h$/);
  assert.match(mon.nextDue.et, /Mon Dec 7 9:00 AM ET/);
  const tueMorning = jobOf(run({ ...base, now: et(2026, 12, 8, 9, 25) }), 'alpha', 'weekday-report');
  assert.equal(tueMorning.state, 'on_time');
  const tueLate = jobOf(run({ ...base, now: et(2026, 12, 8, 9, 31) }), 'alpha', 'weekday-report');
  assert.equal(tueLate.state, 'late');
});

test('a Task Board standing cadence overrides the measured interval; inactive rows pause the job', () => {
  const hourly = every(et(2026, 12, 3, 8, 0), HOUR, 50); // runs hourly through 12/5 09:00
  const hb = runs('alpha', 'poller', hourly);
  const base = { registry: [reg('alpha', 'Active')], registryText: REG_TEXT, heartbeats: hb };
  const now = hourly[hourly.length - 1] + 6 * HOUR;
  const measured = jobOf(run({ ...base, now }), 'alpha', 'poller');
  assert.equal(measured.state, 'late');
  assert.equal(measured.cadenceSource, 'heartbeats');
  const daily = jobOf(run({ ...base, now, standing: [{ taskId: 'T-1', cadence: 'daily', heartbeatJob: 'poller', standingStatus: 'active', agent: 'grok-alpha' }] }), 'alpha', 'poller');
  assert.equal(daily.state, 'on_time');
  assert.equal(daily.cadenceSource, 'standing');
  assert.equal(daily.expectedCadence, 'every 24 h');
  assert.match(daily.evidence.method, /standing task T-1/);
  const paused = jobOf(run({ ...base, now, standing: [{ taskId: 'T-1', cadence: 'daily', heartbeatJob: 'poller', standingStatus: 'inactive', agent: 'alpha' }] }), 'alpha', 'poller');
  assert.equal(paused.state, 'paused');
  // A row owned by a different registered agent does not apply to this one.
  const other = jobOf(run({
    registry: [reg('alpha', 'Active'), reg('zulu', 'Active')], registryText: REG_TEXT, heartbeats: hb, now,
    standing: [{ taskId: 'T-2', cadence: 'daily', heartbeatJob: 'poller', standingStatus: 'active', agent: 'zulu' }],
  }), 'alpha', 'poller');
  assert.equal(other.state, 'late');
});

test('retired-job policy and renamed jobs are not flagged', () => {
  const stale = every(et(2026, 11, 24, 6), DAY, 6); // last 11/29
  const hb = [
    ...runs('alpha', 'old-report', stale),
    ...runs('alpha', 'gone-job', stale),
    // a decoy listed before the real successor, further from the old time of day
    ...runs('alpha', 'misc-once', [et(2026, 12, 5, 19, 30)]),
    // listed first on purpose: a one-run job at the same hour must not be named the successor when a renamed job exists
    ...runs('alpha', 'unrelated-once', [et(2026, 12, 6, 6, 5)]),
    // old-report came back under a longer name that first ran after its last run
    ...runs('alpha', 'old-report-v2', every(et(2026, 12, 2, 6), DAY, 6)),
    // another job replaced at the same time of day under an unrelated name
    ...runs('alpha', 'evening-sweep', every(et(2026, 11, 24, 18), DAY, 6)),
    ...runs('alpha', 'dusk-check', every(et(2026, 12, 3, 18, 20), DAY, 4)),
  ];
  const out = run({
    registry: [reg('alpha', 'Active')], registryText: REG_TEXT, heartbeats: hb, now: NOW,
    retiredPolicy: { jobs: [{ job: 'gone-job', status: 'retired', reason: 'Replaced.' }], agents: [] },
  });
  assert.equal(jobOf(out, 'alpha', 'old-report').state, 'superseded');
  assert.match(jobOf(out, 'alpha', 'old-report').reason, /old report v2/);
  assert.equal(jobOf(out, 'alpha', 'gone-job').state, 'retired');
  assert.equal(jobOf(out, 'alpha', 'evening-sweep').state, 'superseded');
  assert.match(jobOf(out, 'alpha', 'evening-sweep').reason, /dusk check.*same time slot/);
  assert.equal(out.summary.flagged, 0);
});

test('uneven runs are not called a rhythm, so they are never flagged', () => {
  // Bursts of 5-minute runs with multi-day gaps.
  const t = [];
  for (const day of [24, 27, 30]) for (let i = 0; i < 4; i++) t.push(et(2026, 11, day, 9, i * 5));
  const out = run({ registry: [reg('alpha', 'Active')], registryText: REG_TEXT, heartbeats: runs('alpha', 'bursty', t), now: NOW });
  assert.equal(jobOf(out, 'alpha', 'bursty').state, 'irregular');
  assert.equal(out.summary.flagged, 0);
});

test('a time written as HHMM in the file name is read as a time, not a job name', () => {
  const hb = every(et(2026, 11, 28, 9, 10), DAY, 7).map(ms => {
    const t = stamp(ms); // YYYY-MM-DDTHH:MM
    const [d, hm] = t.split('T');
    // What the shared filename parser reports for YYYY-MM-DD-HHMM-job.md: date only, type led by the digits.
    return { machine: 'Pool', subAgent: 'alpha', date: d, type: hm.replace(':', '') + ' morning-sweep', filename: d + '-' + hm.replace(':', '') + '-morning-sweep.md' };
  });
  const out = run({ registry: [reg('alpha', 'Active')], registryText: REG_TEXT, heartbeats: hb, now: et(2026, 12, 4, 10, 0) });
  const j = jobOf(out, 'alpha', 'morning-sweep');
  assert.ok(j, 'job found under its real name');
  assert.equal(j.precision, 'minute');
  assert.match(j.lastRun.et, /Fri Dec 4 9:10 AM ET/);
  assert.equal(j.state, 'on_time');
});

test('generic names and date-only heartbeats are handled', () => {
  const generic = runs('alpha', 'heartbeat', every(et(2026, 11, 28, 6), DAY, 8));
  const dayOnly = runs('alpha', 'day-job', every(et(2026, 11, 28, 12), DAY, 6), false); // 11/28 .. 12/3
  // Last run is 12/3 (date only). Late only after the end of that day + 2 days + 30 min.
  const justInside = run({ registry: [reg('alpha', 'Active')], registryText: REG_TEXT, heartbeats: [...generic, ...dayOnly], now: et(2026, 12, 5, 23, 59) });
  assert.equal(jobOf(justInside, 'alpha', 'heartbeat'), undefined);
  assert.equal(jobOf(justInside, 'alpha', 'day-job').state, 'on_time');
  assert.match(jobOf(justInside, 'alpha', 'day-job').lastRun.et, /date only/);
  const past = run({ registry: [reg('alpha', 'Active')], registryText: REG_TEXT, heartbeats: dayOnly, now: et(2026, 12, 6, 0, 40) });
  assert.equal(jobOf(past, 'alpha', 'day-job').state, 'late');
});

test('the payload carries no secrets, ids or registry contact details', () => {
  const KEY = 'sk-' + 'live' + '_abcdef0123456789';
  const text = REG_TEXT.replace('nightly sync, daily', 'nightly sync, key ' + KEY);
  const out = run({
    registry: [reg('alpha', 'Active', { how_to_reach: 'SendToAgent 1570e3f7-cf16-4ce5-9d1b-d4036e9e3f87', account: 'owner@example.com' })],
    registryText: text, heartbeats: runs('alpha', 'nightly-sync', every(et(2026, 11, 28, 6), DAY, 7)), now: NOW,
  });
  const raw = JSON.stringify(out);
  for (const bad of [KEY, '1570e3f7', 'SendToAgent', 'owner@example.com', 'Bearer', 'password', 'how_to_reach']) {
    assert.ok(!raw.includes(bad), 'payload leaks ' + bad);
  }
  assert.deepEqual(Object.keys(out.agents[0]).sort(), ['jobs', 'name', 'registryRoutines', 'registryStatus', 'state']);
});

// ---- pauses, resume grace, renames ------------------------------------------

function pauseDoc(rows) {
  return [
    '# Routine Pauses',
    '',
    'Only a row marked Paused or Resumed is a pause record.',
    '',
    '| Agent | Job | Status |',
    '| --- | --- | --- |',
    ...rows,
    '',
  ].join('\n');
}

test('Routine Pauses.md keeps Paused and Resumed rows and ignores prose', () => {
  const text = [
    '# Routine Pauses',
    '',
    'Jobs marked Paused are not late. This sentence is not a row.',
    '',
    '| Agent | Job | Status |',
    '| --- | --- | --- |',
    '| alpha | nightly sync | Paused |',
    '| alpha | weekday report | Resumed 12/12 6:00 |',
    '| alpha | weekday report | Paused |',
    '| alpha | retired sync | Ended |',
    '| alpha | weekday report | Resumed 12/12 6:00 |',
    '',
    '## alpha',
    '- quiet report — Paused',
    '- **grace check** (alpha): Resumed 12/12 6:00 AM',
    '- Do not invent a pause row for this Paused sentence',
    '## Notes',
    '- this long note is not a real routine at all — Paused',
  ].join('\n');
  const rows = cadence.parseRoutinePauses(text, et(2026, 12, 13, 10, 0));
  assert.deepEqual(rows.map(r => r.agent + '|' + r.job + '|' + r.status), [
    'alpha|nightly sync|paused',
    'alpha|weekday report|resumed',
    'alpha|weekday report|paused',
    'alpha|retired sync|ended',
    'alpha|weekday report|resumed',
    'alpha|quiet report|paused',
    'alpha|grace check|resumed',
  ]);
  const resumed = rows.find(r => r.job === 'grace check');
  assert.equal(resumed.atMs, et(2026, 12, 12, 6, 0));
  assert.equal(cadence.parsePauseWhen('Resumed 2026-12-12T06:00', NOW), et(2026, 12, 12, 6, 0));
  assert.equal(cadence.parsePauseWhen('Resumed', NOW), null);
});

test('paused jobs from Routine Pauses and standing rows are not late, and unlisted jobs are not paused', () => {
  const now = et(2026, 12, 8, 10, 0);
  const stale = every(et(2026, 11, 24, 6), DAY, 8); // through Dec 1, would be late
  const hb = [
    ...runs('alpha', 'paused-sync', stale),
    ...runs('alpha', 'standing-poll', stale),
    ...runs('alpha', 'title-paused', stale),
    ...runs('alpha', 'open-items', every(et(2026, 11, 24, 15), DAY, 8)),
    ...runs('alpha', 'shared-name', stale),
  ];
  const out = run({
    registry: [reg('alpha', 'Active'), reg('zulu', 'Active')],
    registryText: REG_TEXT,
    heartbeats: hb,
    now,
    routinePausesText: pauseDoc([
      '| alpha | paused sync | Paused |',
      '| alpha | ghost routine | Paused |',
      '| zulu | shared name | Paused |',
    ]),
    standing: [
      { taskId: 'T-9', cadence: 'daily', heartbeatJob: 'standing poll', standingStatus: 'paused', agent: 'alpha', title: 'standing poll' },
      { taskId: 'T-10', cadence: 'daily', heartbeatJob: 'title paused', standingStatus: 'active', agent: 'alpha', title: 'Paused title paused' },
    ],
  });
  assert.equal(jobOf(out, 'alpha', 'paused-sync').state, 'paused');
  assert.equal(jobOf(out, 'alpha', 'paused-sync').pauseSource, 'routine-pauses');
  assert.match(jobOf(out, 'alpha', 'paused-sync').reason, /Routine Pauses/);
  assert.equal(jobOf(out, 'alpha', 'standing-poll').state, 'paused');
  assert.equal(jobOf(out, 'alpha', 'standing-poll').pauseSource, 'standing');
  assert.match(jobOf(out, 'alpha', 'standing-poll').reason, /T-9 is paused/);
  assert.equal(jobOf(out, 'alpha', 'title-paused').state, 'paused');
  assert.equal(jobOf(out, 'alpha', 'open-items').state, 'late');
  assert.equal(jobOf(out, 'alpha', 'shared-name').state, 'late');
  assert.equal(jobOf(out, 'alpha', 'ghost-routine'), undefined);
  assert.equal(out.summary.jobs.paused, 3);
  assert.equal(out.paused.length, 3);
  assert.ok(out.flags.every(f => f.job === 'open items' || f.job === 'shared name'));
  assert.equal(out.summary.flagged, 2);
});

test('a dated resume gets one cadence interval of grace, and a resume with no time does not', () => {
  const stale = every(et(2026, 11, 24, 8), DAY, 8); // last Dec 1 08:00, daily
  const hb = [
    ...runs('alpha', 'grace-ok', stale),
    ...runs('alpha', 'grace-over', stale),
    ...runs('alpha', 'no-stamp', stale),
    ...runs('alpha', 'ran-after', every(et(2026, 11, 24, 8), DAY, 14)),
  ];
  const now = et(2026, 12, 8, 10, 0);
  const out = run({
    registry: [reg('alpha', 'Active')],
    registryText: REG_TEXT,
    heartbeats: hb,
    now,
    routinePausesText: pauseDoc([
      '| alpha | grace ok | Paused |',
      '| alpha | grace ok | Resumed 12/8 6:00 |',
      '| alpha | grace over | Resumed 12/6 6:00 |',
      '| alpha | no stamp | Resumed |',
      '| alpha | ran after | Resumed 12/5 8:00 |',
    ]),
  });
  const within = jobOf(out, 'alpha', 'grace-ok');
  assert.equal(within.state, 'resumed');
  assert.ok(within.graceUntil && within.graceUntil.ms);
  assert.ok(within.nextDue && within.nextDue.ms === within.graceUntil.ms);
  assert.equal(within.nextDue.et, within.graceUntil.et);
  assert.match(within.reason, /Resumed/);
  assert.match(within.reason, /grace runs until/);
  assert.ok(!out.flags.some(f => f.job === 'grace ok'));
  assert.ok(out.paused.some(p => p.job === 'grace ok' && p.state === 'resumed'));
  const past = jobOf(out, 'alpha', 'grace-over');
  assert.equal(past.state, 'late');
  assert.match(past.reason, /Resume grace ended/);
  assert.ok(out.flags.some(f => f.job === 'grace over'));
  assert.equal(jobOf(out, 'alpha', 'no-stamp').state, 'late');
  const ran = jobOf(out, 'alpha', 'ran-after');
  assert.equal(ran.state, 'on_time');
  assert.doesNotMatch(ran.reason, /Resume grace ended/);
  // A standing inactive row does not keep a resumed job paused.
  const lifted = run({
    registry: [reg('alpha', 'Active')],
    registryText: REG_TEXT,
    heartbeats: runs('alpha', 'grace-ok', stale),
    now,
    routinePausesText: pauseDoc(['| alpha | grace ok | Resumed 12/8 6:00 |']),
    standing: [{ taskId: 'T-1', cadence: 'daily', heartbeatJob: 'grace ok', standingStatus: 'inactive', agent: 'alpha' }],
  });
  assert.equal(jobOf(lifted, 'alpha', 'grace-ok').state, 'resumed');
});

test('a same-slot rename is superseded and a real miss stays late', () => {
  const now = et(2026, 12, 8, 10, 0);
  const hb = [
    ...runs('alpha', 'daily-3-ways', every(et(2026, 11, 24, 6), DAY, 8)),
    ...runs('alpha', '3-ways', every(et(2026, 12, 2, 6), DAY, 6)),
    ...runs('alpha', 'daily-digest', every(et(2026, 11, 24, 18), DAY, 8)),
    ...runs('alpha', 'digest', every(et(2026, 12, 2, 18), DAY, 6)),
    ...runs('alpha', 'open-items', every(et(2026, 11, 24, 15), DAY, 8)),
  ];
  const out = run({
    registry: [reg('alpha', 'Active')], registryText: REG_TEXT, heartbeats: hb, now,
  });
  const old = jobOf(out, 'alpha', 'daily-3-ways');
  assert.equal(old.state, 'superseded');
  assert.match(old.reason, /3 ways/);
  assert.match(old.reason, /same daily slot/);
  assert.equal(jobOf(out, 'alpha', '3-ways').state, 'on_time');
  assert.equal(jobOf(out, 'alpha', 'daily-digest').state, 'superseded');
  assert.match(jobOf(out, 'alpha', 'daily-digest').reason, /digest/);
  assert.equal(jobOf(out, 'alpha', 'open-items').state, 'late');
  assert.equal(out.summary.jobs.superseded, 2);
  assert.equal(out.summary.jobs.late, 1);
  assert.equal(out.summary.jobs.paused, 0);
  assert.equal(out.summary.flagged, 1);
  assert.deepEqual(out.paused, []);
  assert.deepEqual(out.flags.map(f => f.job), ['open items']);
});

test('same-slot fallback does not supersede unrelated single-run jobs (Peter sign-off false positives)', () => {
  // Live shapes: late daily jobs next to a one-off in the same morning slot with no shared name words.
  const now = et(2026, 12, 14, 8, 0);
  const hb = [
    ...runs('luther', 'funnel-refresh', every(et(2026, 12, 1, 4, 10), DAY, 9)), // last Dec 9 4:10
    { // one run in the same ~4 AM slot, unrelated name
      machine: 'Pool', subAgent: 'luther', date: '2026-12-13T04:20',
      type: 'overclaw cadence merge', filename: '2026-12-13-04-20-overclaw-cadence-merge.md',
    },
    ...runs('peter', 'seo-daily-ops', every(et(2026, 12, 1, 7, 5), DAY, 8)),
    {
      machine: 'Pool', subAgent: 'peter', date: '2026-12-09T07:05',
      type: 'synthetic checks', filename: '2026-12-09-07-05-synthetic-checks.md',
    },
    ...runs('peter', 'overclaw-actions-cache-cleanup', every(et(2026, 12, 1, 7, 0), DAY, 8)),
    {
      machine: 'Pool', subAgent: 'peter', date: '2026-12-09T07:10',
      type: 'synthetic checks', filename: '2026-12-09-07-10-synthetic-checks.md',
    },
    // True rename still wins in the same 60-minute slot.
    ...runs('luther', 'daily-3-ways', every(et(2026, 11, 30, 6, 45), DAY, 8)),
    ...runs('luther', '3-ways', every(et(2026, 12, 8, 6, 36), DAY, 6)),
  ];
  const out = run({
    registry: [reg('luther', 'Active'), reg('peter', 'Active')],
    registryText: '## luther\nStatus: Active\nRoutines: listed\n## peter\nStatus: Active\nRoutines: listed\n',
    heartbeats: hb,
    now,
  });
  assert.equal(jobOf(out, 'luther', 'funnel-refresh').state, 'late');
  assert.doesNotMatch(jobOf(out, 'luther', 'funnel-refresh').reason || '', /superseded|Replaced/i);
  assert.equal(jobOf(out, 'peter', 'seo-daily-ops').state, 'late');
  assert.equal(jobOf(out, 'peter', 'overclaw-actions-cache-cleanup').state, 'late');
  assert.equal(jobOf(out, 'luther', 'daily-3-ways').state, 'superseded');
  assert.match(jobOf(out, 'luther', 'daily-3-ways').reason, /3 ways/);
});

test('summary counts paused, superseded and late together', () => {
  const now = et(2026, 12, 8, 10, 0);
  const hb = [
    ...runs('alpha', 'paused-sync', every(et(2026, 11, 24, 6), DAY, 8)),
    ...runs('alpha', 'daily-3-ways', every(et(2026, 11, 24, 7), DAY, 8)),
    ...runs('alpha', '3-ways', every(et(2026, 12, 2, 7), DAY, 6)),
    ...runs('alpha', 'open-items', every(et(2026, 11, 24, 15), DAY, 8)),
  ];
  const out = run({
    registry: [reg('alpha', 'Active')],
    registryText: REG_TEXT,
    heartbeats: hb,
    now,
    routinePausesText: pauseDoc(['| alpha | paused sync | Paused |']),
  });
  assert.equal(out.summary.jobs.paused, 1);
  assert.equal(out.summary.jobs.superseded, 1);
  assert.equal(out.summary.jobs.late, 1);
  assert.equal(out.summary.flagged, 1);
  assert.equal(out.paused.length, 1);
  assert.equal(out.paused[0].job, 'paused sync');
  assert.equal(out.flags[0].job, 'open items');
  assert.equal(jobOf(out, 'alpha', 'daily-3-ways').state, 'superseded');
});

// ---- the running app --------------------------------------------------------

const PASS = require('crypto').randomBytes(12).toString('hex');

function seed(dbPath) {
  const s = new BrainStore(dbPath);
  const registry = [
    '# Agent Registry', '', '## Swarm directory', '',
    '| Nickname | Official title | Platform | Heartbeats | Status |', '|---|---|---|---|---|',
    '| alpha | Builder | Pool | `Heartbeats/Pool/alpha/` | 🟢 Active |',
    '| bravo | Reader | Pool | `Heartbeats/Pool/bravo/` | 🟢 Active |',
    '| charlie | Old | Pool | `Heartbeats/Pool/charlie/` | 🔴 Retired 2026-12-04 |',
    '', REG_TEXT, '',
  ].join('\n');
  s.putDoc('03 - Agents/Agent Registry.md', registry, { updatedBy: 'seed' });
  s.putDoc('03 - Agents/Coordination/Task Board.md', [
    '# Task Board', '', '## Inbox', '', '| Task ID | Title | Agent | Priority | Deadline | Created |', '|---|---|---|---|---|---|', '',
    '## In Progress', '', '| Task ID | Title | Agent | Started | Deadline |', '|---|---|---|---|---|',
    '| [TASK-20261212-002](Tasks/TASK-20261212-002.md) | poller watch | alpha | 2026-12-01 | |', '',
    '## Blocked', '', '| Task ID | Title | Agent | Blocked Since | Reason |', '|---|---|---|---|---|', '',
    '## Done', '', '| Task ID | Title | Agent | Completed | Output |', '|---|---|---|---|---|', '',
  ].join('\n'), { updatedBy: 'seed' });
  s.putDoc('03 - Agents/Coordination/Tasks/TASK-20261212-002.md', [
    '---',
    'type: standing',
    'standing_status: paused',
    'cadence: daily',
    'heartbeat_job: poller watch',
    'title: "poller watch"',
    '---',
    '',
    'Marked paused.',
    '',
  ].join('\n'), { updatedBy: 'seed' });
  s.putDoc('03 - Agents/Coordination/Routine Pauses.md', [
    '# Routine Pauses',
    '',
    '| Agent | Job | Status |',
    '| --- | --- | --- |',
    '| alpha | quiet report | Paused |',
    '| alpha | ghost routine | Paused |',
    '',
    'Only listed jobs are paused.',
  ].join('\n'), { updatedBy: 'seed' });
  const now = Date.now();
  const put = (agent, job, times) => {
    for (const ms of times) {
      const f = stamp(ms).replace('T', '-').replace(':', '-') + '-' + job + '.md';
      s.putDoc('08 - QA-and-Monitoring/Heartbeats/Pool/' + agent + '/' + f, '---\nstatus: ok\n---\nok\n', { updatedBy: agent });
    }
  };
  // alpha: a daily job that went quiet 3 days ago (late), an hourly job that is current, and a learning job.
  put('alpha', 'nightly-sync', every(now - 10 * DAY, DAY, 8));
  put('alpha', 'steady-check', every(now - 70 * HOUR, HOUR, 71));
  put('alpha', 'brand-new-job', [now - 2 * DAY - 7 * HOUR, now - DAY - 7 * HOUR]);
  put('alpha', 'quiet-report', every(now - 10 * DAY, DAY, 8));
  put('alpha', 'poller-watch', every(now - 6 * DAY, DAY, 7));
  put('alpha', 'daily-3-ways', every(now - 12 * DAY, DAY, 6));
  put('alpha', '3-ways', every(now - 5 * DAY, DAY, 6));
  put('bravo', 'one-off', [now - 3 * DAY]);
  put('charlie', 'dead-job', every(now - 12 * DAY, DAY, 6));
  s.close();
}

async function waitFor(fn, ms, label) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    await new Promise(r => setTimeout(r, 120));
  }
  throw new Error('timed out: ' + label + ' ' + (last && last.message ? last.message : ''));
}

async function boot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-cadence-'));
  const dbPath = path.join(dir, 'brain.db');
  seed(dbPath);
  const port = 20000 + Math.floor(Math.random() * 20000);
  const base = 'http://127.0.0.1:' + port;
  const child = spawn(process.execPath, ['index.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(port), BIND_HOST: '127.0.0.1', BRAIN_DB_PATH: dbPath, OVERCLAW_DATA_DIR: path.join(dir, 'data'),
      VAULT_PATH: path.join(dir, 'vault'), OPENCLAW_API_TOKEN: '', OPENCLAW_GATEWAY_URL: '',
      OVERCLAW_ADMIN_USER: 'test-admin', OVERCLAW_ADMIN_PASS: PASS, MCP_API_KEY: '',
    },
    stdio: 'ignore',
  });
  await waitFor(async () => (await fetch(base + '/status')).status === 200, 30000, 'server');
  const cookie = await waitFor(async () => {
    const r = await fetch(base + '/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'test-admin', password: PASS }),
    });
    return r.ok ? (r.headers.get('set-cookie') || '').split(';')[0] : null;
  }, 10000, 'login');
  return { dir, base, child, cookie, H: { headers: { cookie } }, stop() { child.kill(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('GET /api/swarm/cadence is login gated, read-only and reports the seeded jobs', { timeout: 60000 }, async () => {
  const srv = await boot();
  try {
    assert.equal((await fetch(srv.base + '/api/swarm/cadence')).status, 401);
    const post = await fetch(srv.base + '/api/swarm/cadence', { ...srv.H, method: 'POST' });
    assert.ok([404, 405].includes(post.status), 'POST status ' + post.status);
    const r = await fetch(srv.base + '/api/swarm/cadence', srv.H);
    assert.equal(r.status, 200);
    const raw = await r.json();
    const d = cadence.expandCadencePayload(raw);
    assert.equal(d.timezone, 'America/New_York');
    assert.equal(d.rules.windowDays, 14);
    assert.equal(d.detail, false);
    const by = n => d.agents.find(a => a.name === n);
    const job = (a, j) => by(a).jobs.find(x => x.job === j);
    assert.equal(job('alpha', 'nightly sync').state, 'late');
    assert.equal(job('alpha', 'steady check').state, 'on_time');
    assert.equal(job('alpha', 'brand new job').state, 'learning');
    assert.equal(job('alpha', 'quiet report').state, 'paused');
    assert.equal(job('alpha', 'poller watch').state, 'paused');
    assert.equal(job('alpha', 'daily 3 ways').state, 'superseded');
    assert.equal(job('alpha', '3 ways').state, 'on_time');
    assert.equal(job('alpha', 'ghost routine'), undefined);
    // Default diet: slim job rows, no evidence / pauseSource.
    const lateRow = job('alpha', 'nightly sync');
    assert.equal(lateRow.job, 'nightly sync');
    assert.equal(lateRow.state, 'late');
    assert.ok(lateRow.expectedCadence);
    assert.ok(lateRow.lastRun && lateRow.lastRun.et);
    assert.equal(lateRow.evidence, undefined);
    assert.equal(job('alpha', 'quiet report').pauseSource, undefined);
    assert.equal(by('bravo').state, 'on_demand');
    assert.equal(by('charlie').state, 'retired');
    assert.deepEqual(by('charlie').jobs, []);
    assert.equal(d.summary.jobs.late, 1);
    assert.equal(d.summary.jobs.paused, 2);
    assert.equal(d.summary.jobs.superseded, 1);
    assert.equal(d.summary.flagged, 1);
    assert.equal(d.paused.length, 2);
    assert.deepEqual(d.paused.map(p => p.job).sort(), ['poller watch', 'quiet report']);
    assert.equal(d.flags[0].job, 'nightly sync');
    assert.ok(Buffer.byteLength(JSON.stringify(raw)) < 35000, 'slim default under 35 KB');
    const one = cadence.expandCadencePayload(await (await fetch(srv.base + '/api/swarm/cadence?agent=ALPHA', srv.H)).json());
    assert.deepEqual(one.agents.map(a => a.name), ['alpha']);
    assert.equal(one.filteredTo, 'alpha');
    assert.equal(one.detail, false);
    const full = await (await fetch(srv.base + '/api/swarm/cadence?agent=ALPHA&detail=1', srv.H)).json();
    assert.equal(full.detail, true);
    const quiet = full.agents[0].jobs.find(x => x.job === 'quiet report');
    const late = full.agents[0].jobs.find(x => x.job === 'nightly sync');
    assert.equal(quiet.pauseSource, 'routine-pauses');
    assert.equal(full.agents[0].jobs.find(x => x.job === 'poller watch').pauseSource, 'standing');
    assert.ok(late.evidence && late.evidence.lastRuns && late.evidence.lastRuns.length);
    const dumped = JSON.stringify(d);
    assert.ok(!/token|secret|password|bearer/i.test(dumped));
  } finally { srv.stop(); }
});

function ratio(fg, bg) {
  const f = parseColor(fg); const b = parseColor(bg);
  return f && b ? contrast(composite(f, b), b) : null;
}

test('cadence panel: content, AA contrast in every theme, and 390px phone layout', {
  timeout: 240000, skip: !CHROME && 'Chrome is not installed',
}, async () => {
  const puppeteer = require('puppeteer-core');
  const srv = await boot();
  let browser;
  try {
    browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'] });
    const [cName, cValue] = srv.cookie.split('=');
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push('pageerror: ' + e.message));
    await page.setCookie({ name: cName, value: cValue, url: srv.base });

    async function open(url) {
      await page.goto(srv.base + url, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => { const r = document.getElementById('cadence-root'); return r && r.getAttribute('data-ready') === '1'; }, { timeout: 20000 });
    }

    // Swarm overview and agent page both show cadence, last run, next due and state.
    await open('/swarm');
    const swarm = await page.$eval('#cadence-root', n => ({
      text: n.innerText, heads: [...n.querySelectorAll('thead th')].map(t => t.textContent), late: n.querySelectorAll('.cd-pill.cd-late').length,
    }));
    for (const h of ['Job', 'State', 'Expected cadence', 'Last run (ET)', 'Next due (ET)']) assert.ok(swarm.heads.includes(h), h);
    assert.ok(swarm.late >= 1);
    assert.match(swarm.text, /nightly sync/);
    assert.match(swarm.text, /On time/);
    assert.match(swarm.text, / ET/);
    assert.match(swarm.text, /1 late/);
    assert.match(swarm.text, /2 paused/);
    assert.match(swarm.text, /1 superseded/);
    assert.match(swarm.text, /Read-only/);
    const pausedJobs = await page.$$eval('#cadence-root .cd-paused-job', ns => ns.map(n => n.textContent));
    assert.deepEqual(pausedJobs.slice().sort(), ['poller watch', 'quiet report']);
    await open('/agent?name=alpha');
    const agentText = await page.$eval('#cadence-root', n => n.innerText);
    assert.match(agentText, /steady check/);
    assert.match(agentText, /Late/);
    assert.match(agentText, /2 paused/);
    assert.match(agentText, /Read-only/);
    assert.match(agentText, /quiet report/);
    const agentPaused = await page.$$eval('#cadence-root .cd-paused-job', ns => ns.map(n => n.textContent));
    assert.deepEqual(agentPaused.slice().sort(), ['poller watch', 'quiet report']);
    await open('/agent?name=bravo');
    assert.match(await page.$eval('#cadence-root', n => n.innerText), /On demand/);

    // WCAG AA: every text node in the panel against its real background, in every theme.
    const sample = () => page.evaluate(() => {
      function bgOf(node) {
        const layers = [];
        for (let n = node; n; n = n.parentElement) {
          const c = getComputedStyle(n).backgroundColor;
          layers.push(c);
          if (/^rgb\(/.test(c) || /^rgba\(.*,\s*1\)$/.test(c)) break;
        }
        return layers.reverse();
      }
      const out = [];
      const root = document.getElementById('cadence-root');
      root.querySelectorAll('*').forEach(n => {
        const own = [...n.childNodes].some(c => c.nodeType === 3 && c.textContent.trim());
        if (!own) return;
        const cs = getComputedStyle(n);
        if (cs.visibility === 'hidden' || cs.display === 'none') return;
        if (n.closest('details:not([open])') && !n.matches('summary') && !n.closest('summary')) return;
        out.push({ text: n.textContent.trim().slice(0, 30), color: cs.color, layers: bgOf(n), size: parseFloat(cs.fontSize) });
      });
      return out;
    });
    function flatten(layers) {
      let bg = parseColor('rgb(0,0,0)');
      for (const l of layers) { const c = parseColor(l); if (c) bg = composite(c, bg); }
      return bg;
    }
    for (const t of THEMES) {
      await open('/swarm?theme=' + t);
      const nodes = await sample();
      assert.ok(nodes.length > 15, t + ' sampled ' + nodes.length);
      for (const n of nodes) {
        const bg = flatten(n.layers);
        const fg = parseColor(n.color);
        const r = contrast(composite(fg, bg), bg);
        assert.ok(r >= AA_TEXT, `${t}: "${n.text}" contrast ${r && r.toFixed(2)} (${n.color} on ${JSON.stringify(n.layers)})`);
      }
      // Open the collapsed sections too, then re-check.
      await page.$$eval('#cadence-root details', ds => ds.forEach(d => { d.open = true; }));
      for (const n of await sample()) {
        const bg = flatten(n.layers);
        const r = contrast(composite(parseColor(n.color), bg), bg);
        assert.ok(r >= AA_TEXT, `${t} (expanded): "${n.text}" contrast ${r && r.toFixed(2)}`);
      }
    }

    // Page-wide AA: #stat-stuck warning text and feed chip counts, plus axe color-contrast.
    // axe-core is loaded from the CDN for this check only (not an app dependency).
    for (const t of THEMES) {
      await open('/swarm?theme=' + t);
      await page.evaluate(() => {
        const stuck = document.getElementById('stat-stuck');
        if (stuck) { stuck.style.display = 'block'; stuck.textContent = '2 stuck'; }
        document.querySelectorAll('.lf-chip[aria-pressed="true"]').forEach(b => b.setAttribute('aria-pressed', 'false'));
        let chip = document.querySelector('.lf-chip');
        if (chip && !chip.querySelector('small')) {
          const s = document.createElement('small');
          s.textContent = '3';
          chip.appendChild(s);
        }
      });
      const ratios = await page.evaluate(() => {
        function bgOf(node) {
          const layers = [];
          for (let n = node; n; n = n.parentElement) {
            const c = getComputedStyle(n).backgroundColor;
            layers.push(c);
            if (/^rgb\(/.test(c) || /^rgba\(.*,\s*1\)$/.test(c)) break;
          }
          return layers.reverse();
        }
        function parse(c) {
          const m = String(c).match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([0-9.]+))?\)/);
          if (!m) return null;
          return { r: +m[1], g: +m[2], b: +m[3], a: m[4] == null ? 1 : +m[4] };
        }
        function comp(fg, bg) {
          const a = fg.a == null ? 1 : fg.a;
          return { r: fg.r * a + bg.r * (1 - a), g: fg.g * a + bg.g * (1 - a), b: fg.b * a + bg.b * (1 - a), a: 1 };
        }
        function lum(c) {
          const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
          return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
        }
        function ratio(fg, bg) {
          let top = parse(fg); let base = { r: 0, g: 0, b: 0, a: 1 };
          for (const l of bg) { const c = parse(l); if (c) base = comp(c, base); }
          top = comp(top, base);
          const L1 = lum(top); const L2 = lum(base);
          return (Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05);
        }
        const stuck = document.getElementById('stat-stuck');
        const chip = document.querySelector('.lf-chip small');
        return {
          stuck: stuck ? ratio(getComputedStyle(stuck).color, bgOf(stuck)) : null,
          chip: chip ? ratio(getComputedStyle(chip).color, bgOf(chip)) : null,
          stuckColor: stuck ? getComputedStyle(stuck).color : null,
          chipColor: chip ? getComputedStyle(chip).color : null,
        };
      });
      assert.ok(ratios.stuck >= AA_TEXT, `${t} #stat-stuck ${ratios.stuck && ratios.stuck.toFixed(2)}:1 (${ratios.stuckColor})`);
      assert.ok(ratios.chip >= AA_TEXT, `${t} .lf-chip small ${ratios.chip && ratios.chip.toFixed(2)}:1 (${ratios.chipColor})`);
      await page.addScriptTag({ url: 'https://cdnjs.cloudflare.com/ajax/libs/axe-core/4.10.2/axe.min.js' });
      const axe = await page.evaluate(async () => {
        // eslint-disable-next-line no-undef
        const r = await window.axe.run(document, {
          runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa'] },
        });
        return r.violations
          .filter(v => v.id === 'color-contrast' || (v.tags || []).some(tag => /wcag2aa?|wcag21aa/.test(tag)))
          .map(v => ({ id: v.id, impact: v.impact, nodes: v.nodes.length, help: v.help, sample: (v.nodes[0] && v.nodes[0].html || '').slice(0, 120) }));
      });
      assert.deepEqual(axe, [], `${t} axe violations ${JSON.stringify(axe)}`);
    }

    // 390px: no sideways scroll, the panel and its rows fit, summary controls are tappable.
    await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    for (const u of ['/swarm', '/agent?name=alpha']) {
      await open(u);
      await page.$$eval('#cadence-root details', ds => ds.forEach(d => { d.open = true; }));
      const fit = await page.evaluate(() => {
        const vw = window.innerWidth;
        const root = document.getElementById('cadence-root');
        const panel = root.querySelector('.cd-panel').getBoundingClientRect();
        const over = [];
        root.querySelectorAll('*').forEach(n => {
          const r = n.getBoundingClientRect();
          if (r.width && (r.right > vw + 0.5 || r.left < -0.5)) over.push(n.className || n.tagName);
        });
        const sums = [...root.querySelectorAll('summary')].map(s => s.getBoundingClientRect().height);
        const links = [...root.querySelectorAll('.cd-agent-link')].map(s => s.getBoundingClientRect().height);
        return {
          vw, docW: document.documentElement.scrollWidth, left: panel.left, right: panel.right, over,
          minSummary: Math.min(...sums), minAgentLink: links.length ? Math.min(...links) : 24,
          stacked: getComputedStyle(root.querySelector('.cd-row')).display,
        };
      });
      assert.ok(fit.docW <= fit.vw, `${u} page scrolls sideways: ${fit.docW} > ${fit.vw}`);
      assert.ok(fit.left >= 0 && fit.right <= fit.vw + 0.5, `${u} panel ${fit.left}..${fit.right}`);
      assert.deepEqual(fit.over, [], `${u} overflow ${fit.over}`);
      assert.ok(fit.minSummary >= 24, `${u} summary height ${fit.minSummary}`);
      assert.ok(fit.minAgentLink >= 24, `${u} agent-link height ${fit.minAgentLink}`);
      assert.equal(fit.stacked, 'block', u + ' rows stack on a phone');
    }
    assert.deepEqual(errors, []);
  } finally {
    if (browser) await browser.close();
    srv.stop();
  }
});

test('Friday to Monday: a weekday job is not late for the weekend gap', () => {
  // Mon-Fri for two weeks, then checked Monday morning before that day's run.
  const times = [];
  for (const [mo, d] of [[11, 30], [12, 1], [12, 2], [12, 3], [12, 4], [12, 7], [12, 8], [12, 9], [12, 10], [12, 11], [12, 14], [12, 15], [12, 16], [12, 17], [12, 18]]) {
    times.push(et(2026, mo, d, 17, 55));
  }
  const base = { registry: [reg('alpha', 'Active')], registryText: REG_TEXT, heartbeats: runs('alpha', 'business-daily', times) };
  const monday = jobOf(run({ ...base, now: et(2026, 12, 21, 10, 0) }), 'alpha', 'business-daily');
  assert.equal(monday.weekdays, true, JSON.stringify(monday));
  assert.equal(monday.state, 'on_time', monday.reason);
  assert.match(monday.expectedCadence, /^weekdays/);
  assert.doesNotMatch(monday.reason || '', /Sun Dec 20/);
});

test('a weekday job that misses a weekday is late after grace', () => {
  const times = [];
  for (const [mo, d] of [[12, 7], [12, 8], [12, 9], [12, 10], [12, 11], [12, 14], [12, 15]]) times.push(et(2026, 12, d, 9, 0));
  // Missed Wednesday 12/16. Thursday morning is past two weekday intervals plus grace.
  const job = jobOf(run({
    registry: [reg('alpha', 'Active')], registryText: REG_TEXT,
    heartbeats: runs('alpha', 'weekday-report', times), now: et(2026, 12, 17, 9, 31),
  }), 'alpha', 'weekday-report');
  assert.equal(job.weekdays, true);
  assert.equal(job.state, 'late', job.reason);
  assert.match(job.reason, /^No heartbeat since /);
});

test('a daily routine that misses a weekend run is late', () => {
  const times = every(et(2026, 12, 10, 8, 0), DAY, 6); // Thu 12/10 through Tue 12/15, includes the weekend
  const job = jobOf(run({
    registry: [reg('alpha', 'Active')], registryText: REG_TEXT,
    heartbeats: runs('alpha', 'nightly-sync', times), now: et(2026, 12, 17, 8, 31),
  }), 'alpha', 'nightly-sync');
  assert.equal(job.weekdays, false, JSON.stringify(job));
  assert.equal(job.state, 'late', job.reason);
});

test('a routine that ran on weekends before a weekday change is not flagged for the weekend or the 12 hour gap', () => {
  const declared = cadence.loadDeclaredSchedules();
  assert.deepEqual(declared.map(row => [row.agent, row.job, row.cadence]), [
    ['peter', 'synthetic site checks', '0 7,19 * * 1-5'],
    ['alec', 'ftm social leads', '30 7 * * 1-5'],
    ['alec', 'ftm referral partners', '15 8 * * 1-5'],
    ['alec', 'gunny brief', 'on_demand'],
    ['brad', 'gunny 4am brief', 'on_demand'],
    ['buster', 'gunny 4am brief', 'on_demand'],
    ['lex', 'morning queue', 'on_demand'],
  ]);

  const synthetic = [];
  // Old rhythm ran on the weekend, four times a day. From 12/21 it is 7 AM and 7 PM on weekdays.
  for (const [mo, d] of [[12, 18], [12, 19], [12, 20]]) {
    for (const h of [7, 11, 15, 19]) synthetic.push(et(2026, mo, d, h, 0));
  }
  for (const [mo, d] of [[12, 21], [12, 22], [12, 23], [12, 24], [12, 25]]) {
    synthetic.push(et(2026, mo, d, 7, 5), et(2026, mo, d, 19, 5));
  }
  const syntheticBase = {
    registry: [reg('peter', 'Active')],
    registryText: REG_TEXT,
    heartbeats: runs('peter', 'synthetic-site-checks', synthetic),
  };
  const afternoon = jobOf(run({ ...syntheticBase, now: et(2026, 12, 23, 15, 40) }), 'peter', 'synthetic site checks');
  assert.equal(afternoon.weekdays, true, JSON.stringify(afternoon));
  assert.equal(afternoon.cadenceSource, 'declared');
  assert.match(afternoon.expectedCadence, /every 12 h/);
  assert.equal(afternoon.state, 'on_time', afternoon.reason);
  for (const when of [et(2026, 12, 25, 12, 0), et(2026, 12, 26, 12, 0), et(2026, 12, 27, 12, 0), et(2026, 12, 28, 6, 30)]) {
    const job = jobOf(run({ ...syntheticBase, now: when }), 'peter', 'synthetic site checks');
    assert.equal(job.state, 'on_time', new Date(when).toISOString() + ' ' + job.reason);
  }
  // Thursday 12/24 and Friday morning never ran. Friday 7:31 AM is past two 12 h intervals plus grace.
  const missedSynthetic = synthetic.filter(ms => ms < et(2026, 12, 24, 0, 0));
  const syntheticMiss = jobOf(run({
    ...syntheticBase,
    heartbeats: runs('peter', 'synthetic-site-checks', missedSynthetic),
    now: et(2026, 12, 25, 7, 31),
  }), 'peter', 'synthetic site checks');
  assert.equal(syntheticMiss.state, 'late', syntheticMiss.reason);

  for (const [job, hour, minute] of [['ftm-social-leads', 7, 30], ['ftm-referral-partners', 8, 15]]) {
    const times = [];
    for (const [mo, d] of [[12, 16], [12, 17], [12, 18], [12, 19], [12, 20], [12, 21], [12, 22], [12, 23], [12, 24], [12, 25]]) {
      times.push(et(2026, mo, d, hour, minute));
    }
    const base = {
      registry: [reg('alec', 'Active')],
      registryText: REG_TEXT,
      heartbeats: runs('alec', job, times),
    };
    for (const when of [et(2026, 12, 25, 12, 0), et(2026, 12, 27, 12, 0), et(2026, 12, 28, 6, 30)]) {
      const row = jobOf(run({ ...base, now: when }), 'alec', job.replace(/-/g, ' '));
      assert.equal(row.weekdays, true, job + ' ' + JSON.stringify(row));
      assert.equal(row.state, 'on_time', job + ' ' + new Date(when).toISOString() + ' ' + row.reason);
    }
    // Missed Thursday and Friday. Friday, 31 minutes after the usual run, is late.
    const missed = times.filter(ms => ms < et(2026, 12, 24, 0, 0));
    const late = jobOf(run({
      ...base,
      heartbeats: runs('alec', job, missed),
      now: et(2026, 12, 25, hour, minute + 31),
    }), 'alec', job.replace(/-/g, ' '));
    assert.equal(late.state, 'late', job + ' ' + late.reason);
  }
});

test('a declared weekday cron wins even when the recent window is only weekdays', () => {
  const times = [et(2026, 12, 16, 16, 0), et(2026, 12, 17, 16, 0), et(2026, 12, 18, 16, 0)];
  const job = jobOf(run({
    registry: [reg('alpha', 'Active')],
    registryText: REG_TEXT,
    heartbeats: runs('alpha', 'digest', times),
    standing: [{ taskId: 'T-wd', cadence: '0 16 * * 1-5', heartbeatJob: 'digest', standingStatus: 'active', agent: 'alpha' }],
    now: et(2026, 12, 21, 10, 0),
  }), 'alpha', 'digest');
  assert.equal(job.weekdays, true, JSON.stringify(job));
  assert.equal(job.state, 'on_time', job.reason);
  assert.equal(job.cadenceSource, 'standing');
});

test('reply-on-request Gunny brief jobs are declared on_demand and stay unflagged across multi-day gaps', () => {
  const alecTimes = [15, 16, 17, 18, 19, 20, 21].map((d, i) => et(2026, 12, d, 3, [40, 50, 40, 50, 42, 40, 48][i]));
  const bradTimes = [17, 18, 19, 20, 21].map((d, i) => et(2026, 12, d, 3, [38, 53, 43, 40, 46][i]));
  const heartbeats = [...runs('alec', 'gunny-brief', alecTimes), ...runs('brad', 'gunny-4am-brief', bradTimes)];
  const registry = [reg('alec', 'Active'), reg('brad', 'Active')];
  // Without the declaration both read as daily and are late by Wed 12/23.
  const undeclared = { registry, registryText: REG_TEXT, heartbeats, declaredSchedules: [], now: et(2026, 12, 23, 10, 30) };
  assert.equal(jobOf(run(undeclared), 'alec', 'gunny-brief').state, 'late');
  assert.equal(jobOf(run(undeclared), 'brad', 'gunny-4am-brief').state, 'late');

  for (const now of [et(2026, 12, 23, 10, 30), et(2026, 12, 28, 10, 0), et(2026, 12, 30, 10, 0)]) {
    const out = run({ registry, registryText: REG_TEXT, heartbeats, now });
    for (const [agent, job] of [['alec', 'gunny-brief'], ['brad', 'gunny-4am-brief']]) {
      const row = jobOf(out, agent, job);
      assert.equal(row.state, 'on_demand', agent + ' ' + new Date(now).toISOString() + ' ' + JSON.stringify(row));
      assert.equal(row.cadenceSource, 'declared');
    }
    assert.equal(out.summary.jobs.late, 0, JSON.stringify(out.summary.jobs));
  }

  // The declaration is per agent and per job: another agent's "gunny brief" is not covered.
  const other = jobOf(run({
    registry: [reg('charlie', 'Active')], registryText: REG_TEXT,
    heartbeats: runs('charlie', 'gunny-brief', alecTimes), now: et(2026, 12, 23, 10, 30),
  }), 'charlie', 'gunny-brief');
  assert.equal(other.state, 'late', other.reason);
});

test('real missed daily and weekday routines, including Gunny cos morning board report, are still late', () => {
  const registry = [reg('gunny', 'Active'), reg('alpha', 'Active')];
  const morning = [14, 15, 16, 17, 18, 21, 22].map(d => et(2026, 12, d, 4, 35));
  const dailyTimes = [16, 17, 18, 19, 20, 21, 22].map(d => et(2026, 12, d, 8, 0));
  const weekdayTimes = [14, 15, 16, 17, 18, 21, 22].map(d => et(2026, 12, d, 9, 0));
  const heartbeats = [
    ...runs('gunny', 'cos-morning-board-report', morning),
    ...runs('alpha', 'nightly-sync', dailyTimes),
    ...runs('alpha', 'weekday-report', weekdayTimes),
    // Reply jobs that must not hide the misses above.
    ...runs('alec', 'gunny-brief', [15, 16, 17, 18, 19, 20, 21].map(d => et(2026, 12, d, 3, 45))),
  ];
  const all = [...registry, reg('alec', 'Active')];
  const onTime = run({ registry: all, registryText: REG_TEXT, heartbeats, now: et(2026, 12, 23, 4, 50) });
  assert.equal(jobOf(onTime, 'gunny', 'cos-morning-board-report').state, 'on_time');

  // Wednesday 12/23 morning report never ran. Late after 2 daily intervals + 30 min,
  // so by Thursday 12/24 6 AM it is late.
  const missed = run({ registry: all, registryText: REG_TEXT, heartbeats, now: et(2026, 12, 24, 6, 0) });
  const gunny = jobOf(missed, 'gunny', 'cos-morning-board-report');
  assert.equal(gunny.state, 'late', gunny.reason);
  assert.equal(jobOf(missed, 'alec', 'gunny-brief').state, 'on_demand');

  // Daily job last ran Tue 12/22 8 AM; missed Wed 12/23.
  const dailyMiss = jobOf(run({ registry: all, registryText: REG_TEXT, heartbeats, now: et(2026, 12, 24, 8, 31) }), 'alpha', 'nightly-sync');
  assert.equal(dailyMiss.state, 'late', dailyMiss.reason);
  // Weekday job last ran Tue 12/22 9 AM; missed Wed 12/23.
  const weekdayMiss = jobOf(run({ registry: all, registryText: REG_TEXT, heartbeats, now: et(2026, 12, 24, 11, 0) }), 'alpha', 'weekday-report');
  assert.equal(weekdayMiss.state, 'late', weekdayMiss.reason);
});
