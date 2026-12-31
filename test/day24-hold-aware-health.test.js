'use strict';

// TASK-20261231-007: a heartbeat hold or pause until a future time is paused,
// not late. A hold with no end, or an end already past, does not hide a flag.
// A real late routine still flags.

const test = require('node:test');
const assert = require('node:assert/strict');
const { deriveHeartbeatKeys } = require('../lib/agents');
const alertPolicy = require('../lib/alertPolicy');
const cadence = require('../lib/cadence');
const rh = require('../lib/routineHealth');

const { etWallToMs, buildCadence } = cadence;
const HOUR = 3600e3;
const DAY = 24 * HOUR;
const BT = String.fromCharCode(96);

function et(y, mo, d, h, mi) { return etWallToMs(y, mo, d, h || 0, mi || 0, 0); }
function stamp(ms) {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  const p = {};
  for (const x of f.formatToParts(new Date(ms))) p[x.type] = x.value;
  return p.year + '-' + p.month + '-' + p.day + 'T' + p.hour + ':' + p.minute;
}
function fm(fields, body) {
  return '---\n' + Object.entries(fields).map(([k, v]) => k + ': ' + v).join('\n') + '\n---\n\n' + (body || '');
}
function series(agent, job, specs) {
  const heartbeats = [];
  const contents = new Map();
  for (const s of specs) {
    const st = stamp(s.ms);
    const filename = st.replace('T', '-').replace(':', '-') + '-' + job + '.md';
    const docPath = '08 - QA-and-Monitoring/Heartbeats/Pool/' + agent + '/' + filename;
    heartbeats.push({ machine: 'Pool', subAgent: agent, date: st, type: job.replace(/-/g, ' '), filename, docPath });
    contents.set(docPath, s.content == null ? fm({ job, status: 'success' }) : s.content);
  }
  return { heartbeats, contents };
}
function daily(endMs, count, lastContent) {
  const out = [];
  for (let i = count - 1; i >= 0; i--) {
    out.push({ ms: endMs - i * DAY, content: i === 0 && lastContent ? lastContent : fm({ status: 'success' }) });
  }
  return out;
}
function hourly(endMs, count, lastContent) {
  const out = [];
  for (let i = count - 1; i >= 0; i--) {
    out.push({ ms: endMs - i * HOUR, content: i === 0 && lastContent ? lastContent : fm({ status: 'ok' }) });
  }
  return out;
}
function reg(nickname) { return { nickname, status: 'Active', heartbeats: BT + 'Heartbeats/Pool/' + nickname + '/' + BT }; }

function build(opts) {
  const cad = buildCadence({
    registry: opts.registry, registryText: '', heartbeats: opts.heartbeats, standing: [],
    routinePausesText: '', retiredPolicy: { jobs: [], agents: [] },
    deriveKeys: r => deriveHeartbeatKeys(r, []), matchRetired: alertPolicy.matchRetired,
    now: opts.now, contents: opts.contents,
  });
  const health = rh.buildRoutineHealth({
    cadence: cad, heartbeats: opts.heartbeats, contents: opts.contents, registry: opts.registry,
    deriveKeys: r => deriveHeartbeatKeys(r, []), now: opts.now,
  });
  return { cad, health };
}
function jobOf(cad, agent, job) {
  const a = cad.agents.find(x => x.name === agent);
  return a && a.jobs.find(j => j.job === job.replace(/-/g, ' '));
}
function row(health, agent, job) {
  const a = health.agents.find(x => x.name === agent);
  return a && a.routines.find(r => r.job === job.replace(/-/g, ' '));
}

const LAST = et(2026, 12, 30, 21, 26);
const NOW = et(2026, 12, 31, 14, 0);
const HOLD_UNTIL = et(2027, 1, 2, 6, 14);
const LANDER_HOLD = '# Lex handoff lander heartbeat\n\nQuiet (usage hold until 1/2 6:14 AM ET). No new handoffs.';

test('parseHeartbeatHold reads usage hold until 1/2 6:14 AM ET as next January', () => {
  const parsed = cadence.parseHeartbeatHold(LANDER_HOLD, NOW);
  assert.ok(parsed);
  assert.equal(parsed.untilMs, HOLD_UNTIL);
  const active = cadence.activeHeartbeatHold(LANDER_HOLD, NOW);
  assert.ok(active);
  assert.match(active.reason, /Paused until /);
  assert.equal(cadence.parseHeartbeatHold('Quiet (usage hold).', NOW), null);
  assert.equal(cadence.activeHeartbeatHold('Quiet (usage hold).', NOW), null);
  assert.equal(cadence.parseHeartbeatHold('Paused until further notice.', NOW).untilMs, null);
  assert.equal(cadence.activeHeartbeatHold('paused until 12/15 6:14 AM ET', NOW), null);
  assert.equal(cadence.parseHeartbeatHold('not paused until 1/2 6:14 AM ET', NOW), null);
  const mention = '---\nstatus: log-only\n---\n\n# CoS silence watch\n\nLOG-ONLY.\n\n## Cadence\n- Lex handoff lander silent under the usage hold until 1/2 6:14 AM ET. Not a miss.\n';
  assert.equal(cadence.parseHeartbeatHold(mention, NOW), null, 'a mention of another routine hold is not this routine pausing');
  assert.equal(cadence.activeHeartbeatHold(mention, NOW), null);
});

test('hold until a future time is paused, not late', () => {
  const held = series('luther', 'lex-handoff-lander', hourly(LAST, 72, LANDER_HOLD));
  const late = series('alec', 'gunny-4am-check', daily(et(2026, 12, 29, 3, 42), 6));
  const { cad, health } = build({
    registry: [reg('luther'), reg('alec')],
    heartbeats: held.heartbeats.concat(late.heartbeats),
    contents: new Map([...held.contents, ...late.contents]),
    now: NOW,
  });
  const lander = jobOf(cad, 'luther', 'lex-handoff-lander');
  assert.equal(lander.state, 'paused', JSON.stringify(lander));
  assert.equal(lander.pauseSource, 'heartbeat-hold');
  assert.match(lander.reason, /Paused until /);
  const landerRow = row(health, 'luther', 'lex-handoff-lander');
  assert.equal(landerRow.outcome, 'paused', JSON.stringify(landerRow));
  assert.equal(landerRow.flagged, false);
  assert.match(landerRow.note, /Paused until /);
  assert.ok(!health.flagged.some(f => f.job === 'lex handoff lander'));
});

test('hold until a past time uses the normal late rules', () => {
  const past = series('alpha', 'nightly-sync', daily(NOW - 4 * DAY, 6, 'Quiet (usage hold until 12/29 6:14 AM ET).'));
  const { cad, health } = build({
    registry: [reg('alpha')], heartbeats: past.heartbeats, contents: past.contents, now: NOW,
  });
  assert.equal(jobOf(cad, 'alpha', 'nightly-sync').state, 'late');
  const r = row(health, 'alpha', 'nightly-sync');
  assert.equal(r.outcome, 'no_heartbeat', JSON.stringify(r));
  assert.equal(r.flagged, true);
});

test('hold with no date does not hide a flag', () => {
  const nodate = series('alpha', 'nightly-sync', daily(NOW - 4 * DAY, 6, 'Quiet (usage hold). Paused until further notice.'));
  const { cad, health } = build({
    registry: [reg('alpha')], heartbeats: nodate.heartbeats, contents: nodate.contents, now: NOW,
  });
  assert.equal(jobOf(cad, 'alpha', 'nightly-sync').state, 'late');
  const r = row(health, 'alpha', 'nightly-sync');
  assert.equal(r.outcome, 'no_heartbeat', JSON.stringify(r));
  assert.equal(r.flagged, true);
});

test('a heartbeat that only mentions another routine hold still flags when late', () => {
  const mention = '---\nstatus: log-only\n---\n\n# CoS silence watch\n\nLOG-ONLY. Window since yesterday.\n\n## Cadence\n- Lex handoff lander silent under the usage hold until 1/2 6:14 AM ET. Not a miss.\n';
  const watch = series('gunny', 'cos-silence-watch', daily(NOW - 4 * DAY, 6, mention));
  const { cad, health } = build({
    registry: [reg('gunny')], heartbeats: watch.heartbeats, contents: watch.contents, now: NOW,
  });
  assert.equal(jobOf(cad, 'gunny', 'cos-silence-watch').state, 'late');
  const r = row(health, 'gunny', 'cos-silence-watch');
  assert.equal(r.flagged, true, JSON.stringify(r));
  assert.notEqual(r.outcome, 'paused');
});

test('a real late routine still flags, and a hold stays paused through the grace window', () => {
  const real = series('luther', 'portfolio-ship-daily', daily(et(2026, 12, 28, 9, 13), 6));
  const held = series('peter', 'hostinger-relay-watch', hourly(et(2026, 12, 31, 6, 51), 72, 'Paused until 1/2 6:14 AM ET. Usage hold.'));
  const during = build({
    registry: [reg('luther'), reg('peter')],
    heartbeats: real.heartbeats.concat(held.heartbeats),
    contents: new Map([...real.contents, ...held.contents]),
    now: NOW,
  });
  const ship = row(during.health, 'luther', 'portfolio-ship-daily');
  assert.equal(ship.outcome, 'no_heartbeat', JSON.stringify(ship));
  assert.equal(ship.flagged, true);
  const relay = row(during.health, 'peter', 'hostinger-relay-watch');
  assert.equal(relay.outcome, 'paused', JSON.stringify(relay));
  assert.equal(relay.flagged, false);

  const graceNow = HOLD_UNTIL + 10 * 60 * 1000;
  const grace = build({
    registry: [reg('peter')], heartbeats: held.heartbeats, contents: held.contents, now: graceNow,
  });
  assert.equal(jobOf(grace.cad, 'peter', 'hostinger-relay-watch').state, 'paused');
  assert.equal(row(grace.health, 'peter', 'hostinger-relay-watch').outcome, 'paused');

  const after = build({
    registry: [reg('peter')], heartbeats: held.heartbeats, contents: held.contents,
    now: HOLD_UNTIL + 31 * 60 * 1000,
  });
  assert.equal(jobOf(after.cad, 'peter', 'hostinger-relay-watch').state, 'late');
  const afterRow = row(after.health, 'peter', 'hostinger-relay-watch');
  assert.equal(afterRow.outcome, 'no_heartbeat', JSON.stringify(afterRow));
  assert.equal(afterRow.flagged, true);
});
