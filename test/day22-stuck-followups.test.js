'use strict';
// OverClaw Day 22: every Task Board stuck flag is real and names its next actor (TASK-20261230-013).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const F = require('../lib/taskFlags');
const { flagStuckTask, flagTaskBoardStuck } = F;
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

const vm = require('node:vm');

function task(extra = {}) {
  return Object.assign({ taskId: 'TASK-20261201-001', title: 'Sample task', agent: 'peter', status: 'inProgress', created: '2026-12-01', deadline: '', type: 'project' }, extra);
}
const dirs = [];
function temp() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-day22-followup-'));
  dirs.push(d);
  return d;
}
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

async function readBoard(rows, sectionRows = []) {
  const dir = temp();
  const base = path.join(dir, '03 - Agents', 'Coordination');
  fs.mkdirSync(path.join(base, 'Tasks'), { recursive: true });
  let md = '# Task Board\n\n## In Progress\n\n| Task ID | Title | Agent | Started | Deadline |\n|---|---|---|---|---|\n';
  for (const r of rows) {
    md += '| [' + r.id + '](Tasks/' + r.id + '.md) | ' + (r.title || 'Sample task') + ' | Peter | 2026-12-01 | ' + (r.deadline || '') + ' |\n';
    fs.writeFileSync(path.join(base, 'Tasks', r.id + '.md'), r.doc || '');
  }
  md += '\n## \u{1F501} Standing (routines, not tasks)\n\n| Task ID | Standing item | Owner | Note |\n|---|---|---|---|\n';
  for (const id of sectionRows) md += '| [' + id + '](Tasks/' + id + '.md) | Daily check | Peter | Daily |\n';
  fs.writeFileSync(path.join(base, 'Task Board.md'), md);
  const b = await new VaultReader(dir).getTaskBoard();
  flagTaskBoardStuck(b, NOW, 5);
  return b;
}

function renderCards(tasks, data = {}) {
  const html = fs.readFileSync(path.join(__dirname, '..', 'views', 'task-board.ejs'), 'utf8');
  const bar = { hidden: true, textContent: '' };
  const ctx = { window: {}, document: { getElementById: id => id === 'standing-exclusions-bar' ? bar : null } };
  const start = html.indexOf('    function priorityChip(');
  const end = html.indexOf('    function renderCol(');
  const esc = html.indexOf('    function escHtml(');
  vm.runInNewContext(html.slice(start, end) + '\n' + html.slice(esc, html.indexOf('    function renderStuckAndWaiting(')), ctx);
  ctx.renderStandingExclusions(data.standingExclusions || []);
  return { cards: tasks.map(t => ctx.card(t)), bar };
}

test('standing orders require an explicit label, and the board shows why excluded rows are left out', async () => {
  for (const t of [
    task({ type: 'standing' }),
    task({ status: 'standing' }),
    task({ fileStatus: 'standing' }),
    task({ section: 'standing' }),
    task({ title: 'Standing order: daily check' }),
    task({ title: '**Standing order** — daily check' }),
    task({ title: '[Standing] daily check' }),
    task({ title: 'Standing order' }),
  ]) {
    flagStuckTask(t, NOW, 5);
    assert.equal(t.standingExcluded, true, t.title);
    assert.notEqual(t.isStuck, true, t.title);
  }
  for (const title of ['This is not a standing order', 'Review standing order rules', 'Standing order audit', 'Daily check (not standing)']) {
    const t = task({ title });
    flagStuckTask(t, NOW, 5);
    assert.notEqual(t.standingExcluded, true, title);
    assert.equal(t.isStuck, true, title);
  }
  const b = await readBoard([
    { id: 'TASK-20261201-001', title: 'Standing order: price check' },
    { id: 'TASK-20261201-002', doc: '---\ntype: standing\n---\n# Task\n' },
    { id: 'TASK-20261201-003', title: 'Review pricing; not a standing order' },
  ], ['TASK-20261201-004']);
  assert.deepEqual(b.standingExclusions.map(x => x.taskId).sort(), ['TASK-20261201-001', 'TASK-20261201-002', 'TASK-20261201-004']);
  assert.equal(b.stats.stuck, 1);
  const rendered = renderCards([], b);
  assert.equal(rendered.bar.hidden, false);
  assert.match(rendered.bar.textContent, /Left out of the stuck count as standing orders \(3\)/);
  assert.match(rendered.bar.textContent, /TASK-20261201-004 \(Standing section\)/);
  assert.equal(renderCards([], {}).bar.hidden, true);
});

test('open-until needs an explicit year; an unclear date is shown and never hides a row', async () => {
  assert.equal(F.parseOpenUntilDay('2027-01-04'), '2027-01-04');
  assert.equal(F.parseOpenUntilDay('1/4/2027'), '2027-01-04');
  assert.equal(F.parseOpenUntilDay('January 4, 2027'), '2027-01-04');
  assert.equal(F.stuckHintsFromText('Open until January 4, 2027. Next actor: peter.').openUntil, '2027-01-04');
  assert.equal(F.stuckHintsFromText('Open until Jan. 4, 2027.').openUntil, '2027-01-04');
  for (const date of ['Jan 4', '1/4', '1/4/27', '2027-02-30', 'TBD']) {
    for (const now of [NOW, Date.parse('2027-07-10T16:00:00Z'), Date.parse('2028-01-01T16:00:00Z')]) {
      const t = task({ title: 'Sample. Open until ' + date + '.' });
      flagStuckTask(t, now, 5);
      assert.equal(t.isStuck, true, date);
      assert.equal(t.openUntil, undefined, date);
      assert.match(t.quietNotes.join(' '), /Open-until date unclear/);
    }
  }
  const fromDoc = task({ docOpenUntil: 'Jan 4' });
  flagStuckTask(fromDoc, NOW, 5);
  assert.equal(fromDoc.isStuck, true);
  const b = await readBoard([
    { id: 'TASK-20261201-001', doc: '# Task\n\nOpen until Jan 4.\n' },
    { id: 'TASK-20261201-002', doc: '---\nopen_until: Jan 4\n---\n# Task\n' },
  ]);
  for (const t of b.inProgress) {
    assert.equal(t.isStuck, true, t.taskId);
    assert.match(t.quietNotes.join(' '), /Open-until date unclear/);
  }
});

test('negated open-until phrases do not hide rows', async () => {
  const phrases = [
    'Not open until 2027-03-01',
    'Never open until 2027-03-01',
    "It isn't open until 2027-03-01",
    'It won’t be open until 2027-03-01',
    'No longer open until 2027-03-01',
    'Do not keep this open until 2027-03-01',
    "Don't leave open until 2027-03-01",
    'Cannot remain open until 2027-03-01',
    'Neither paused nor open until 2027-03-01',
    'Not **open until** 2027-03-01',
  ];
  for (const phrase of phrases) {
    const t = task({ title: 'Sample. ' + phrase + '.' });
    flagStuckTask(t, NOW, 5);
    assert.equal(t.isStuck, true, phrase);
    assert.equal(t.openUntil, undefined, phrase);
  }
  const b = await readBoard([{ id: 'TASK-20261201-001', doc: '# Task\nNot open until 2027-03-01.\n' }]);
  assert.equal(b.inProgress[0].isStuck, true);
  const positive = task({ title: 'Not urgent. Open until 2027-03-01.' });
  flagStuckTask(positive, NOW, 5);
  assert.equal(positive.isStuck, false);
  assert.equal(positive.openUntil, '2027-03-01');
});

test('task file gate and next actor are redacted before the board returns them', async () => {
  const secret = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
  const b = await readBoard([
    { id: 'TASK-20261201-001', doc: '# Task\nRemaining gate: rotate ' + secret + '; Next actor: ' + secret + '\n' },
    { id: 'TASK-20261201-002', doc: '---\nremaining_gate: rotate ' + secret + '\n---\n# Task\n' },
    { id: 'TASK-20261201-003', doc: '# Task\nRemaining gate: approve the draft; Next actor: peter\n' },
    { id: 'TASK-20261201-004', doc: '# Task\nRemaining gate: ' + 'a '.repeat(90) + secret + '; Next actor: peter\n' },
  ]);
  const json = JSON.stringify(b);
  assert.equal(json.includes(secret), false);
  assert.equal(json.includes(secret.slice(0, 16)), false);
  assert.match(b.inProgress[0].docRemainingGate, /\[redacted\]/);
  assert.match(b.inProgress[0].docNextActor, /\[redacted\]/);
  assert.match(b.inProgress[1].docRemainingGate, /\[redacted\]/);
  assert.equal(b.inProgress[2].docRemainingGate, 'approve the draft');
  assert.equal(b.inProgress[2].docNextActor, 'peter');
});

const SKIP = ['---', 'job: bjb-autopost-sync-health', 'status: skipped', 'output_summary: Not scheduled today', '---', '', 'Not scheduled today.', ''].join('\n');

test('fail, skipped, partial: routine health and heartbeat alerts both stay open', async () => {
  for (const skip of [SKIP, SKIP.replace('output_summary: Not scheduled today', 'output_summary: Skipped')]) {
    const dir = temp();
    const runs = [];
    for (const d of ['26', '27', '28', '29']) runs.push({ stamp: '2026-12-' + d + '-07-35', body: OK_RUN });
    runs.push(
      { stamp: '2026-12-30-07-37', body: FAIL_0737 },
      { stamp: '2026-12-30-07-45', body: skip },
      { stamp: '2026-12-30-07-56', body: PARTIAL_0756 },
    );
    for (const r of runs) writeHb(dir, 'Grok-Bot/Luther/' + r.stamp + '-bjb-autopost-sync-health.md', r.body);
    const out = healthFor(runs, NOW);
    const r = out.agents.flatMap(a => a.routines).find(x => x.job === 'bjb autopost sync health');
    assert.equal(r.outcome, 'partial');
    assert.equal(r.flagged, true);
    assert.deepEqual(r.failNames, ['Crew & Co', 'Freedom Boat Club', 'Maersk']);
    const alerts = await new VaultReader(dir).getAlerts({ recentDays: 7, nowMs: NOW });
    const fail = alerts.find(a => String(a.filename).includes('07-37'));
    assert.ok(fail);
    assert.equal(fail.isResolved, false);
    assert.equal(fail.currentState, 'partial');
  }
  const recovered = healthFor([
    { stamp: '2026-12-28-07-35', body: OK_RUN },
    { stamp: '2026-12-29-07-35', body: OK_RUN },
    { stamp: '2026-12-30-07-37', body: FAIL_0737 },
    { stamp: '2026-12-30-07-45', body: OK_RUN },
    { stamp: '2026-12-30-07-56', body: PARTIAL_0756 },
  ], NOW);
  const rr = recovered.agents.flatMap(a => a.routines).find(x => x.job === 'bjb autopost sync health');
  assert.ok(rr);
  assert.equal(rr.flagged, false);
});

test('a waiting row flags when its follow-up date passes, before its later deadline', () => {
  const make = followUpDate => task({ title: 'Waiting on supplier', created: '2026-12-29', deadline: '2027-01-08', followUpDate });
  const today = make('2026-12-30');
  flagStuckTask(today, Date.parse('2026-12-31T04:59:00Z'), 5);
  assert.equal(today.isStuck, false);
  assert.equal(today.waitingUntil, '2026-12-30');

  const late = make('2026-12-30');
  flagStuckTask(late, Date.parse('2026-12-31T05:00:00Z'), 5);
  assert.equal(late.isStuck, true);
  assert.equal(late.stuckClass, 'waiting');
  assert.notEqual(late.isOverdue, true);
  assert.match(late.stuckBasis, /follow-up date 2026-12-30 passed 1d ago/);

  const overdue = task({ title: 'Waiting on supplier', deadline: '2026-12-28', followUpDate: '2026-12-27' });
  flagStuckTask(overdue, NOW, 5);
  assert.equal(overdue.stuckClass, 'overdue');
});

test('quiet notes on rows with a current or future deadline do not create stuck flags or ledger rows', async () => {
  const b = await readBoard([
    { id: 'TASK-20261201-001', deadline: '2026-12-30' },
    { id: 'TASK-20261201-002', deadline: '2027-09-01', doc: '# Task\n\nPrevious deadline unknown.\nDeadline moved from 2026-12-20 to 2027-09-01.\n' },
    { id: 'TASK-20261201-003', deadline: '2027-01-06', doc: '---\nprevious_deadline: 2027-01-02\n---\n# Task\n\n- 2026-12-29 Progress note: reviewed.\n' },
  ]);
  const [today, far, recent] = b.inProgress;
  assert.deepEqual(today.quietNotes, ['No recent activity for 29 days']);
  assert.match(far.quietNotes.join('\n'), /No recent activity for 29 days/);
  assert.match(far.quietNotes.join('\n'), /far off .*limit 90/);
  assert.match(far.quietNotes.join('\n'), /Deadline moved from 2026-12-20 to 2027-09-01/);
  // A date followed by an unlabelled or different form is not treated as a clear update.
  assert.deepEqual(recent.quietNotes, ['No recent activity for 29 days', 'Deadline moved from 2027-01-02 to 2027-01-06']);
  assert.equal(b.stats.stuck, 0);
  assert.equal(b.stats.waiting, 0);
  for (const t of b.inProgress) {
    assert.notEqual(t.isStuck, true);
    assert.equal(t.stuckClass, undefined);
  }
  const db = new Database(':memory:');
  const rows = new Map(b.inProgress.map(t => [t.taskId, { column: 'inProgress', task: t }]));
  L.observe(db, { tasks: { stuck: b.inProgress.filter(t => t.isStuck).map(t => ({ key: t.taskId, item: t.title })), byId: rows } }, NOW);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM flag_ledger').get().n, 0);
  db.close();

  const fresh = task({ created: '2026-12-29', deadline: '2027-01-06' });
  flagStuckTask(fresh, NOW, 5);
  assert.equal(fresh.quietNotes, undefined);

  const at90 = task({ deadline: '2027-03-30' });
  flagStuckTask(at90, NOW, 5);
  assert.equal(F.dayDiff('2026-12-30', '2027-03-30'), 90);
  assert.doesNotMatch(at90.quietNotes.join(' '), /far off/);
  const at91 = task({ deadline: '2027-03-31' });
  flagStuckTask(at91, NOW, 5);
  assert.match(at91.quietNotes.join(' '), /far off/);

  const html = renderCards([...b.inProgress, task({ quietNotes: ['<img src=x onerror=alert(1)>'] })]).cards;
  assert.match(html[0], /class="task-quiet-note">No recent activity for 29 days/);
  assert.equal(html[3].includes('<img'), false);
  assert.match(html[3], /&lt;img/);
});

test('inactivity note counts from the latest clear update, so TASK-20261206-005 updated today shows no note', async () => {
  const b = await readBoard([
    { id: 'TASK-20261206-005', deadline: '2027-01-06', doc: '# Task\n\n## Status check (2026-12-30 11:18 AM ET, gunny)\n- Not done.\n' },
    { id: 'TASK-20261202-003', deadline: '2027-01-08', doc: '# Task\nSource: Jimmy, 2026-12-02. Status updated 2026-12-04 after Gunny relay.\n' },
    { id: 'TASK-20261201-003', title: 'Sample. Update 2026-12-18: sent draft.', deadline: '2027-01-08', doc: '# Task\n\n- Note (2026-12-17 9:00 AM ET): reviewed.\n' },
  ]);
  b.inProgress[0].created = '2026-12-06';
  b.inProgress[1].created = '2026-12-02';
  flagTaskBoardStuck(b, NOW, 5);
  assert.equal(b.inProgress[0].quietNotes, undefined);
  assert.deepEqual(b.inProgress[1].quietNotes, ['No recent activity for 26 days']);
  assert.deepEqual(b.inProgress[2].quietNotes, ['No recent activity for 12 days']);

  for (const line of ['Status check 2026-12-20', 'Update 2026-12-20', 'Note (2026-12-17 …)', 'Claimed 2026-12-20', '## **Update:** 2026-12-20']) {
    const t = task({ deadline: '2027-01-08', docUpdateDays: F.updateDaysFromText(line) });
    flagStuckTask(t, NOW, 5);
    const days = line.includes('12-17') ? 13 : 10;
    assert.deepEqual(t.quietNotes, ['No recent activity for ' + days + ' days'], line);
  }

  // The idle stuck flag still counts from the start date.
  const idle = task({ docUpdateDays: ['2026-12-30'] });
  flagStuckTask(idle, NOW, 5);
  assert.equal(idle.isStuck, true);
  assert.equal(idle.stuckClass, 'idle');
  assert.equal(idle.staleDays, 29);
});

test('inactivity note is hidden when there is no reliable date', () => {
  for (const created of ['', null, 'High', '—', 'unknown', 'December 1', '2026-02-30', 'meeting 2026-12-01', '2027-01-02']) {
    const t = task({ created, deadline: '2027-01-08', description: 'Event on 2026-12-02.' });
    flagStuckTask(t, NOW, 5);
    assert.equal(t.quietNotes, undefined, String(created));
  }
  const updated = task({ created: 'High', deadline: '2027-01-08', docUpdateDays: ['2026-12-10'] });
  flagStuckTask(updated, NOW, 5);
  assert.deepEqual(updated.quietNotes, ['No recent activity for 20 days']);
});

test('inactivity note ignores future dates, unrelated dates, modified times and automated bulk edits', async () => {
  const b = await readBoard([{
    id: 'TASK-20261201-001',
    title: 'Sample. Deadline 2026-12-29. Meeting held on 2026-12-28.',
    deadline: '2027-01-08',
    doc: [
      '---', 'updated: 2026-12-30', 'updated_at: 2026-12-30', '---',
      '# Task',
      'Update 2026-12-12: first draft.',
      'Update 2027-01-03: planned.',
      'Update 2026-02-30: invalid.',
      'The vendor will send an update 2026-12-27.',
      'Note: the demo is scheduled for 2026-12-26.',
      'Update 2026-12-29: board cleanup by script.',
      '## Update 2026-12-29 (automated update)',
      '- Note (2026-12-29): normalized fields.',
      '## Later',
      'Board row backfilled 2026-12-30.',
    ].join('\n'),
  }]);
  const t = b.inProgress[0];
  assert.deepEqual(t.docUpdateDays, ['2026-12-12', '2027-01-03']); // future date is ignored at evaluation below
  assert.deepEqual(t.quietNotes, ['No recent activity for 18 days']);

  const unknown = task({ created: '', deadline: '2027-01-08', docUpdateDays: ['2027-01-03'] });
  flagStuckTask(unknown, NOW, 5);
  assert.equal(unknown.quietNotes, undefined);
});

test('regression: an idle row with no deadline and a truly overdue row still flag', () => {
  const idle = task();
  const overdue = task({ taskId: 'TASK-20261201-002', created: '2026-12-29', deadline: '2026-12-29' });
  const b = board([idle, overdue]);
  assert.equal(idle.isStuck, true);
  assert.equal(idle.stuckClass, 'idle');
  assert.equal(overdue.isStuck, true);
  assert.equal(overdue.stuckClass, 'overdue');
  assert.equal(b.stats.stuck, 2);
});

test('a card shows that it is open by design until its date', () => {
  for (const t of [
    task({ taskId: 'TASK-20261228-005', title: 'Sampling. Open until 2027-01-04.', created: 'High', deadline: '2027-01-04 5:00 PM ET' }),
    task({ docOpenUntil: '2027-01-04' }),
  ]) {
    flagStuckTask(t, NOW, 5);
    assert.notEqual(t.isStuck, true);
    assert.match(renderCards([t]).cards[0], /class="task-quiet-note">Open by design until 2027-01-04</);
  }
  const expired = task({ title: 'Sampling. Open until 2026-12-29.' });
  flagStuckTask(expired, NOW, 5);
  assert.equal(expired.isStuck, true);
  assert.doesNotMatch(renderCards([expired]).cards[0], /Open by design until/);
});

test('a routine recovering from a blocked or failed run that named a wait is not recorded as a false alarm', () => {
  const hb = (status, text) => ['---', 'job: bjb-autopost-sync-health', 'status: ' + status, '---', '', text, ''].join('\n');
  for (const status of ['blocked', 'failed']) {
    const waiting = hb(status, "Promotion is waiting on Peter's written sign-off.");
    const runs = ['26', '27', '28', '29'].map(d => ({ stamp: '2026-12-' + d + '-07-35', body: OK_RUN }));
    runs.push({ stamp: '2026-12-30-07-37', body: waiting });
    const key = L.routineKey('Luther', 'bjb autopost sync health');
    const db = new Database(':memory:');
    const snapshot = nowRuns => {
      const h = healthFor(nowRuns, NOW);
      const r = h.agents.flatMap(a => a.routines).find(x => x.job === 'bjb autopost sync health');
      return { routine: { flagged: r.flagged ? [{ key, item: 'routine' }] : [], rows: new Map([[key, r]]) } };
    };
    L.observe(db, snapshot(runs), Date.parse('2026-12-30T13:00:00Z'));
    assert.equal(db.prepare('SELECT outcome FROM flag_ledger').get().outcome, 'open');
    runs.push({ stamp: '2026-12-30-09-30', body: OK_RUN });
    runs.push({ stamp: '2026-12-30-10-00', body: OK_RUN });
    L.observe(db, snapshot(runs), NOW);
    const cleared = db.prepare('SELECT * FROM flag_ledger').get();
    assert.equal(cleared.outcome, 'unclassified');
    assert.match(cleared.outcome_reason, /waiting on Peter's written sign-off/);
    db.close();

    const alert = L.heartbeatClearOutcome({
      listed: { isResolved: true, resolutionStatus: 'superseded' },
      fm: { status }, content: waiting, fileExists: true,
    });
    assert.equal(alert.outcome, 'unclassified');
  }
  assert.equal(L.routineClearOutcome({ outcome: 'ok', flagged: false }).outcome, 'false');
  assert.equal(L.heartbeatClearOutcome({
    listed: { isResolved: true, resolutionStatus: 'superseded' },
    fm: { status: 'failed' }, content: 'HTTP 403. Not waiting on anyone.', fileExists: true,
  }).outcome, 'false');
});
