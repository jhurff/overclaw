
'use strict';

// TASK-20261218-009 (b): check the standing routine registry before the one_off
// rule. Registered standing routines (Task Board standing row or registry card
// routine) and jobs with a cadence override are never one_off; unregistered
// single-run session logs stay one_off.

const test = require('node:test');
const assert = require('node:assert/strict');
const alertPolicy = require('../lib/alertPolicy');
const { deriveHeartbeatKeys } = require('../lib/agents');
const cadence = require('../lib/cadence');
const { etWallToMs, buildCadence, parseAgentRoutines, registryRoutineFor, slimCadencePayload } = cadence;
const HOUR = 3600e3;
const DAY = 24 * HOUR;

function et(y, mo, d, h, mi) { return etWallToMs(y, mo, d, h || 0, mi || 0, 0); }
function stamp(ms) {
  const f = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  });
  const p = {};
  for (const x of f.formatToParts(new Date(ms))) p[x.type] = x.value;
  return p.year + '-' + p.month + '-' + p.day + 'T' + p.hour + ':' + p.minute;
}
function runs(agent, job, times) {
  return times.map(ms => ({
    machine: 'Pool', subAgent: agent, date: stamp(ms), type: job.replace(/-/g, ' '),
    filename: stamp(ms).replace('T', '-').replace(':', '-') + '-' + job + '.md',
  }));
}
const REG_TEXT = [
  '## Agent Cards', '',
  '### alpha', '- **Routines:**',
  '  - Weekly ledger audit',
  '  - Daily brief to owner, 4 AM ET every day (routine alpha-morning-report)',
  '  - UN/ITU framework monitor, 1st and 15th',
  '  - SEO Daily Task Brief',
  '  - Old traffic report — **SUSPENDED**',
  '- **Status:** Active', '',
  '### bravo', '- **Routines:** none yet', '- **Status:** Active', '',
].join('\n');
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
const NOW = et(2026, 12, 18, 11, 0);
const registry = [{ nickname: 'alpha', status: 'Active', heartbeats: '`Heartbeats/Pool/alpha/`' }];

test('registry card routines are parsed into entries, and on-demand cards have none', () => {
  const reg = parseAgentRoutines(REG_TEXT);
  assert.equal(reg.alpha.entries.length, 5);
  assert.deepEqual(reg.bravo.entries, []);
  assert.ok(registryRoutineFor('weekly ledger audit', reg.alpha.entries));
  assert.ok(registryRoutineFor('alpha morning report', reg.alpha.entries), 'slug named on the line');
  assert.ok(registryRoutineFor('itu framework monitor', reg.alpha.entries), 'close name');
  assert.equal(registryRoutineFor('seo weekly brief', reg.alpha.entries), null, 'weekly vs daily is a different routine');
  assert.equal(registryRoutineFor('old traffic report', reg.alpha.entries), null, 'suspended routine');
  assert.equal(registryRoutineFor('ledger', reg.alpha.entries), null, 'one shared word is not a match');
});

test('a registered registry routine with one run in 14 days is learning, not one_off, and not flagged', () => {
  const hb = [
    ...runs('alpha', 'weekly-ledger-audit', [et(2026, 12, 18, 10, 5)]),
    ...runs('alpha', 'alpha-morning-report', [et(2026, 12, 14, 3, 35)]),
    ...runs('alpha', 'itu-monitor', [et(2026, 12, 15, 9, 20)]),
  ];
  const out = run({ registry, registryText: REG_TEXT, heartbeats: hb, now: NOW });
  for (const job of ['weekly-ledger-audit', 'alpha-morning-report', 'itu-monitor']) {
    const j = jobOf(out, 'alpha', job);
    assert.equal(j.state, 'learning', job + ' state ' + j.state);
    assert.match(j.reason, /Registered standing routine/);
  }
  assert.equal(out.summary.jobs.one_off, 0);
  assert.equal(out.summary.flagged, 0);
});

test('a Task Board standing row or cadence override with one run is never one_off', () => {
  const hb = runs('alpha', 'spend-check', [et(2026, 12, 10, 6, 0)]);
  const withCadence = run({
    registry, registryText: REG_TEXT, heartbeats: hb, now: NOW,
    standing: [{ taskId: 'T-9', cadence: 'weekly', heartbeatJob: 'spend-check', standingStatus: 'active', agent: 'alpha' }],
  });
  const a = jobOf(withCadence, 'alpha', 'spend-check');
  assert.notEqual(a.state, 'one_off');
  assert.equal(a.state, 'learning');
  assert.match(a.reason, /standing task T-9/);

  const namedOnly = run({
    registry, registryText: REG_TEXT, heartbeats: hb, now: NOW,
    standing: [{ taskId: 'T-10', cadence: null, heartbeatJob: 'spend-check', standingStatus: 'active', agent: 'alpha' }],
  });
  assert.equal(jobOf(namedOnly, 'alpha', 'spend-check').state, 'learning');
  assert.equal(namedOnly.summary.flagged, 0);
});

test('unregistered single-run session logs stay one_off', () => {
  const hb = [
    ...runs('alpha', 'session-log-backfill', [et(2026, 12, 16, 9, 0)]),
    ...runs('alpha', 'pr71-merge', [et(2026, 12, 15, 9, 0)]),
    ...runs('alpha', 'seo-weekly-brief', [et(2026, 12, 14, 9, 0)]),
    ...runs('alpha', 'old-traffic-report', [et(2026, 12, 14, 9, 0)]),
  ];
  const out = run({
    registry, registryText: REG_TEXT, heartbeats: hb, now: NOW,
    standing: [{ taskId: 'T-9', cadence: 'weekly', heartbeatJob: 'spend-check', standingStatus: 'active', agent: 'alpha' }],
  });
  for (const job of ['session-log-backfill', 'pr71-merge', 'seo-weekly-brief', 'old-traffic-report']) {
    assert.equal(jobOf(out, 'alpha', job).state, 'one_off', job);
  }
  assert.equal(out.summary.jobs.one_off, 4);
  assert.equal(out.summary.flagged, 0);
});

test('registry routines of another agent do not rescue this agent\'s one-off', () => {
  const hb = runs('bravo', 'weekly-ledger-audit', [et(2026, 12, 18, 10, 5)]);
  const out = run({
    registry: [{ nickname: 'bravo', status: 'Active', heartbeats: '`Heartbeats/Pool/bravo/`' }, ...registry],
    registryText: REG_TEXT.replace('- **Routines:** none yet', '- **Routines:**\n  - Something else'),
    heartbeats: hb, now: NOW,
  });
  assert.equal(jobOf(out, 'bravo', 'weekly-ledger-audit').state, 'one_off');
});

test('a registered standing routine with enough runs is still judged on its rhythm', () => {
  const times = [et(2026, 12, 16, 9), et(2026, 12, 17, 9), et(2026, 12, 18, 9)];
  const out = run({ registry, registryText: REG_TEXT, heartbeats: runs('alpha', 'weekly-ledger-audit', times), now: NOW });
  const j = jobOf(out, 'alpha', 'weekly-ledger-audit');
  assert.ok(['on_time', 'late', 'irregular'].includes(j.state), 'state ' + j.state);
  const slim = slimCadencePayload(out);
  assert.ok(slim.summary.jobs.learning < 40);
});
