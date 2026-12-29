'use strict';

// Routine-health trust: explicit aliases, paused/ended stops, quiet-stop bounds,
// fail-toward-flagging on bad config, and ledger classification from the Brain.

const test = require('node:test');
const assert = require('node:assert/strict');
const { deriveHeartbeatKeys } = require('../lib/agents');
const alertPolicy = require('../lib/alertPolicy');
const cadence = require('../lib/cadence');
const rh = require('../lib/routineHealth');
const cfg = require('../lib/routineConfig');
const L = require('../lib/flagLedger');
const Database = require('better-sqlite3');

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
function fm(fields) {
  return '---\n' + Object.entries(fields).map(([k, v]) => k + ': ' + v).join('\n') + '\n---\n\nok\n';
}
function series(agent, job, times, content) {
  const heartbeats = [];
  const contents = new Map();
  for (const ms of times) {
    const st = stamp(ms);
    const filename = st.replace('T', '-').replace(':', '-') + '-' + job + '.md';
    const docPath = '08 - QA-and-Monitoring/Heartbeats/Pool/' + agent + '/' + filename;
    heartbeats.push({ machine: 'Pool', subAgent: agent, date: st, type: job.replace(/-/g, ' '), filename, docPath });
    contents.set(docPath, content || fm({ job, status: 'success' }));
  }
  return { heartbeats, contents };
}
function daily(endMs, count) {
  const out = [];
  for (let i = count - 1; i >= 0; i--) out.push(endMs - i * DAY);
  return out;
}
function reg(nickname) { return { nickname, status: 'Active', heartbeats: BT + 'Heartbeats/Pool/' + nickname + '/' + BT }; }

function health(opts) {
  const cad = buildCadence({
    registry: opts.registry, registryText: '', heartbeats: opts.heartbeats, standing: opts.standing || [],
    routinePausesText: opts.routinePausesText || '', routineAliasesText: opts.routineAliasesText || '',
    quietStopsText: opts.quietStopsText || '', retiredPolicy: { jobs: [], agents: [] },
    deriveKeys: r => deriveHeartbeatKeys(r, []), matchRetired: alertPolicy.matchRetired, now: opts.now,
  });
  return {
    cadence: cad,
    health: rh.buildRoutineHealth({
      cadence: cad, heartbeats: opts.heartbeats, contents: opts.contents, registry: opts.registry,
      deriveKeys: r => deriveHeartbeatKeys(r, []), routineAliasesText: opts.routineAliasesText || '', now: opts.now,
    }),
  };
}
function row(out, agent, job) {
  const a = out.agents.find(x => x.name === agent);
  return a && a.routines.find(r => r.job === job.replace(/-/g, ' '));
}

const NOW = et(2026, 12, 29, 10, 0);
const LAST = et(2026, 12, 28, 8, 0);

test('alias merge: interleaved slugs are one routine and one alias alone never flags', () => {
  const lander = series('luther', 'lex-lander', [LAST - 6 * DAY, LAST - 4 * DAY, LAST - 3 * DAY]);
  const handoff = series('luther', 'lex-handoff-lander', [LAST - 5 * DAY, LAST - 2 * DAY, LAST]);
  const sweep = series('luther', 'task-board-sweep', daily(LAST - 3 * DAY, 6));
  const aliases = [
    '| Agent | Canonical | Aliases |',
    '| --- | --- | --- |',
    '| luther | lex-handoff-lander | lex-lander |',
  ].join('\n');
  const heartbeats = [].concat(lander.heartbeats, handoff.heartbeats, sweep.heartbeats);
  const contents = new Map([...lander.contents, ...handoff.contents, ...sweep.contents]);
  const { health: out } = health({
    registry: [reg('luther')], heartbeats, contents, now: NOW, routineAliasesText: aliases,
  });
  assert.equal(row(out, 'luther', 'lex-lander'), undefined, 'alias slug is not its own routine');
  const merged = row(out, 'luther', 'lex-handoff-lander');
  assert.ok(merged, JSON.stringify(out.agents));
  assert.equal(merged.flagged, false, JSON.stringify(merged));
  assert.ok((merged.aliases || []).includes('lex lander'));
  const sweepRow = row(out, 'luther', 'task-board-sweep');
  assert.equal(sweepRow.flagged, true, 'a distinct silent routine still flags');
  assert.equal(sweepRow.outcome, 'no_heartbeat');
  assert.ok(sweepRow.note);
});

test('without an alias row, a silent slug still flags (no heuristic merge)', () => {
  // Names that are not renames of each other, so only an explicit alias row can merge them.
  const silentS = series('luther', 'inbox-sweep', daily(et(2026, 12, 25, 6, 0), 6));
  const liveS = series('luther', 'handoff-lander', daily(et(2026, 12, 29, 8, 0), 6));
  const { health: out } = health({
    registry: [reg('luther')],
    heartbeats: silentS.heartbeats.concat(liveS.heartbeats),
    contents: new Map([...silentS.contents, ...liveS.contents]),
    now: NOW,
  });
  const silent = row(out, 'luther', 'inbox-sweep');
  assert.ok(silent, JSON.stringify(out.agents));
  assert.equal(silent.flagged, true);
  assert.equal(silent.outcome, 'no_heartbeat');
});

test('malformed alias table does not merge and still flags the silent slug', () => {
  const silentS = series('luther', 'inbox-sweep', daily(et(2026, 12, 25, 6, 0), 6));
  const liveS = series('luther', 'handoff-lander', daily(et(2026, 12, 29, 8, 0), 6));
  const bad = '| Agent | Canonical |\n| --- | --- |\n| luther | handoff-lander |\n';
  assert.deepEqual(cfg.parseRoutineAliases(bad), []);
  const { health: out } = health({
    registry: [reg('luther')],
    heartbeats: silentS.heartbeats.concat(liveS.heartbeats),
    contents: new Map([...silentS.contents, ...liveS.contents]),
    now: NOW, routineAliasesText: bad,
  });
  const silent = row(out, 'luther', 'inbox-sweep');
  assert.ok(silent, JSON.stringify(out.agents));
  assert.equal(silent.flagged, true);
});

test('interleaved alias slugs can both look late until they are declared aliases', () => {
  // Each slug writes every other day, so each series looks silent; together they are daily.
  const landerTimes = [et(2026, 12, 21, 8, 0), et(2026, 12, 23, 8, 0), et(2026, 12, 25, 8, 0), et(2026, 12, 27, 8, 0)];
  const handoffTimes = [et(2026, 12, 22, 8, 0), et(2026, 12, 24, 8, 0), et(2026, 12, 26, 8, 0), et(2026, 12, 28, 8, 0)];
  const lander = series('luther', 'lex-lander', landerTimes);
  const handoff = series('luther', 'lex-handoff-lander', handoffTimes);
  const aliases = '| Agent | Canonical | Aliases |\n| --- | --- | --- |\n| luther | lex-handoff-lander | lex-lander |\n';
  const heartbeats = lander.heartbeats.concat(handoff.heartbeats);
  const contents = new Map([...lander.contents, ...handoff.contents]);
  const merged = health({ registry: [reg('luther')], heartbeats, contents, now: NOW, routineAliasesText: aliases });
  const rowM = row(merged.health, 'luther', 'lex-handoff-lander');
  assert.ok(rowM, JSON.stringify(merged.health.agents));
  assert.equal(rowM.flagged, false, JSON.stringify(rowM));
  assert.equal(row(merged.health, 'luther', 'lex-lander'), undefined);
});

test('paused and ended routines are never flagged no_heartbeat, including a prior failed run', () => {
  const pausedFail = series('gunny', 'cos-inbox-aging', daily(LAST - 10 * DAY, 5), fm({ status: 'blocked-auth' }));
  const ended = series('gunny', 'old-digest', daily(LAST - 10 * DAY, 5));
  const live = series('gunny', 'daily-brief', daily(LAST - 4 * DAY, 6));
  const pauses = [
    '| Agent | Job | State | Since (ET) | Reason |',
    '| --- | --- | --- | --- | --- |',
    '| Gunny | cos inbox aging | Paused | 2026-11-11 | Superseded by the daily brief |',
    '| Gunny | old digest | Ended | 2026-12-01 | Retired on purpose |',
  ].join('\n');
  const parsed = cadence.parseRoutinePauses(pauses, NOW);
  assert.equal(parsed.find(r => r.job === 'old digest').status, 'ended');
  assert.equal(parsed.find(r => r.job === 'cos inbox aging').status, 'paused');
  const { health: out, cadence: cad } = health({
    registry: [reg('gunny')],
    heartbeats: [].concat(pausedFail.heartbeats, ended.heartbeats, live.heartbeats),
    contents: new Map([...pausedFail.contents, ...ended.contents, ...live.contents]),
    now: NOW, routinePausesText: pauses,
  });
  const p = row(out, 'gunny', 'cos-inbox-aging');
  assert.equal(p.outcome, 'paused');
  assert.equal(p.flagged, false);
  const e = row(out, 'gunny', 'old-digest');
  assert.equal(e.outcome, 'ended');
  assert.equal(e.flagged, false);
  assert.equal(cad.jobs ? null : cad.agents.find(a => a.name === 'gunny').jobs.find(j => j.job === 'old digest').state, 'ended');
  const liveRow = row(out, 'gunny', 'daily-brief');
  assert.equal(liveRow.flagged, true, 'an active silent routine still flags');
  assert.ok(liveRow.note);
});

test('quiet-stop bound: silence inside the bound is not flagged; past the bound still flags', () => {
  const quiet = series('alpha', 'change-watch', daily(NOW - 60 * HOUR, 6));
  const stops = [
    '| Agent | Job | Silence bound | Reason |',
    '| --- | --- | --- | --- |',
    '| alpha | change watch | 72h | Skips heartbeat when nothing changed |',
  ].join('\n');
  const inside = health({
    registry: [reg('alpha')], heartbeats: quiet.heartbeats, contents: quiet.contents, now: NOW, quietStopsText: stops,
  });
  const insideRow = row(inside.health, 'alpha', 'change-watch');
  assert.equal(insideRow.flagged, false, JSON.stringify(insideRow));
  assert.notEqual(insideRow.outcome, 'no_heartbeat');

  const past = health({
    registry: [reg('alpha')], heartbeats: quiet.heartbeats, contents: quiet.contents, now: NOW + 24 * HOUR, quietStopsText: stops,
  });
  const pastRow = row(past.health, 'alpha', 'change-watch');
  assert.equal(pastRow.flagged, true, JSON.stringify(pastRow));
  assert.equal(pastRow.outcome, 'no_heartbeat');
  assert.match(pastRow.note, /No heartbeat|Quiet-stop|late/i);
});

test('malformed quiet-stop bound fails toward flagging', () => {
  assert.equal(cfg.parseSilenceBound('forever'), null);
  assert.equal(cfg.parseSilenceBound('30d'), null);
  assert.equal(cfg.parseSilenceBound(''), null);
  const quiet = series('alpha', 'change-watch', daily(NOW - 60 * HOUR, 6));
  const bad = '| Agent | Job | Silence bound |\n| --- | --- | --- |\n| alpha | change watch | forever |\n';
  const { health: out } = health({
    registry: [reg('alpha')], heartbeats: quiet.heartbeats, contents: quiet.contents, now: NOW, quietStopsText: bad,
  });
  const r = row(out, 'alpha', 'change-watch');
  assert.equal(r.flagged, true, JSON.stringify(r));
  assert.equal(r.outcome, 'no_heartbeat');
});

test('a truly silent active routine still flags', () => {
  const live = series('bravo', 'nightly-sync', daily(LAST - 4 * DAY, 6));
  const { health: out } = health({
    registry: [reg('bravo')], heartbeats: live.heartbeats, contents: live.contents, now: NOW,
  });
  const r = row(out, 'bravo', 'nightly-sync');
  assert.equal(r.flagged, true);
  assert.equal(r.outcome, 'no_heartbeat');
  assert.ok(r.note);
  assert.equal(out.flagged.length, 1);
});

test('pause clears a same-day failed flag and the ledger leaves it unclassified', () => {
  const failDay = et(2026, 12, 28, 15, 0);
  const failed = series('gunny', 'sign-in-check', daily(failDay, 5), fm({ status: 'blocked-auth' }));
  const pauses = [
    '| Agent | Job | State | Since (ET) | Reason |',
    '| --- | --- | --- | --- | --- |',
    '| Gunny | sign in check | Paused | 2026-12-28 | Sign-in expired |',
  ].join('\n');
  const parsed = cadence.parseRoutinePauses(pauses, NOW);
  assert.equal(parsed[0].atMs, et(2026, 12, 28, 0, 0));
  const { health: out } = health({
    registry: [reg('gunny')], heartbeats: failed.heartbeats, contents: failed.contents, now: NOW, routinePausesText: pauses,
  });
  const r = row(out, 'gunny', 'sign-in-check');
  assert.equal(r.outcome, 'paused');
  assert.equal(r.flagged, false, 'a date-only Since on the failure day still clears the flag');
  const verdict = L.routineClearOutcome(r);
  assert.equal(verdict.cleared, true);
  assert.equal(verdict.outcome, 'unclassified');
  assert.notEqual(verdict.outcome, 'false');
});

test('Brain classification with a reason applies to an open flag and survives the later clear', () => {
  const db = new Database(':memory:');
  L.ensureSchema(db);
  const t0 = Date.UTC(2026, 11, 29, 15, 0, 0);
  L.observe(db, {
    heartbeat: { active: [], listed: new Map() },
    heartbeatFiles: new Map(),
    routine: { flagged: [{ key: 'gunny::sign in check', item: 'gunny: sign in check (failed)' }], rows: new Map([['gunny::sign in check', { flagged: true }]]) },
    tasks: { stuck: [], byId: new Map() },
    errors: {},
  }, t0);
  const open = db.prepare('SELECT * FROM flag_ledger').get();
  assert.equal(open.cleared_at, null);
  const applied = L.applyBrainClassifications(db, [{ id: open.id, outcome: 'real', reason: 'Expired sign-in; owner had to reauth', by: 'Gunny' }], t0 + 1);
  assert.equal(applied.applied, 1);
  const still = db.prepare('SELECT * FROM flag_ledger WHERE id = ?').get(open.id);
  assert.equal(still.cleared_at, null, 'classification does not clear the flag');
  assert.equal(still.outcome, 'real');
  assert.match(still.outcome_reason, /Expired sign-in/);
  const shown = L.summarize(db, t0 + 2).ledger.find(r => r.id === open.id);
  assert.equal(shown.outcome, 'real');
  assert.equal(shown.open, true);
  assert.equal(shown.clearedAt, null);
  assert.match(shown.outcomeReason, /Expired sign-in/);

  L.observe(db, {
    heartbeat: { active: [], listed: new Map() },
    heartbeatFiles: new Map(),
    routine: { flagged: [], rows: new Map([['gunny::sign in check', { flagged: false, outcome: 'paused' }]]) },
    tasks: { stuck: [], byId: new Map() },
    errors: {},
  }, t0 + 60000);
  const cleared = db.prepare('SELECT * FROM flag_ledger WHERE id = ?').get(open.id);
  assert.ok(cleared.cleared_at);
  assert.equal(cleared.outcome, 'real', 'explicit classification wins over the automatic pause clear');
  assert.match(cleared.outcome_reason, /Expired sign-in/);
  assert.equal(cleared.outcome_by, 'brain:Gunny');
  db.close();
});

test('Brain flag classifications require id, real|false, and a reason', () => {
  const text = [
    '| Id | Outcome | Reason | By |',
    '| --- | --- | --- | --- |',
    '| 4 | false | Alias of the lander; the routine ran | Luther |',
    '| 5 | real | | Gunny |',
    '| 6 | maybe | guessed | Gunny |',
    '| 12abc | false | not a digits-only id | Luther |',
  ].join('\n');
  const rows = cfg.parseFlagClassifications(text);
  assert.deepEqual(rows.map(r => [r.id, r.outcome, r.reason]), [[4, 'false', 'Alias of the lander; the routine ran']]);
  assert.equal(cfg.parseFlagClassifications('| Id | Outcome | Reason | By |\n| --- | --- | --- | --- |\n| 7 | real | Owner reauthed | [Luther](https://example.test) |')[0].by, 'Luther');

  const db = new Database(':memory:');
  L.ensureSchema(db);
  const t0 = Date.now();
  db.prepare("INSERT INTO flag_ledger (source, item_key, item, first_seen_at, last_seen_at, cleared_at, outcome, outcome_by) VALUES ('routine_health', 'luther::lex lander', 'luther: lex lander', ?, ?, ?, 'unclassified', 'auto')").run(t0, t0, t0);
  const id = db.prepare('SELECT id FROM flag_ledger').get().id;
  const applied = L.applyBrainClassifications(db, [{ id, outcome: 'false', reason: 'Alias of the lander; the routine ran', by: 'Luther' }], t0 + 1);
  assert.equal(applied.applied, 1);
  const row = db.prepare('SELECT * FROM flag_ledger WHERE id = ?').get(id);
  assert.equal(row.outcome, 'false');
  assert.match(row.outcome_reason, /Alias of the lander/);
  assert.equal(row.outcome_by, 'brain:Luther');
  const edited = L.applyBrainClassifications(db, [{ id, outcome: 'real', reason: 'Owner had to restart the lander', by: 'Luther' }], t0 + 2);
  assert.equal(edited.applied, 1);
  assert.equal(db.prepare('SELECT outcome, outcome_reason FROM flag_ledger WHERE id = ?').get(id).outcome, 'real');
  L.classify(db, id, 'false', 'ledger-admin', t0 + 3, 'Editor marked false');
  const blocked = L.applyBrainClassifications(db, [{ id, outcome: 'real', reason: 'Brain tried to override the editor', by: 'Luther' }], t0 + 4);
  assert.equal(blocked.skipped, 1);
  assert.equal(db.prepare('SELECT outcome, outcome_by FROM flag_ledger WHERE id = ?').get(id).outcome_by, 'ledger-admin');
  db.close();
});
