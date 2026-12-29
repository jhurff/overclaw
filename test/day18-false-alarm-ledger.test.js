'use strict';
// OverClaw Day 18: false-alarm ledger by monitor (TASK-20261226-009).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const Database = require('better-sqlite3');
const L = require('../lib/flagLedger');

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.UTC(2026, 11, 26, 15, 0, 0);

function freshDb(file) {
  const db = new Database(file || ':memory:');
  L.ensureSchema(db);
  return db;
}
function snap({ hb = [], hbListed = null, rh = [], rhRows = null, st = [], stById = null, files = null, errors = {} } = {}) {
  return {
    heartbeat: { active: hb, listed: hbListed || new Map(hb.map(f => [f.key, { isResolved: false }])) },
    heartbeatFiles: files || new Map(),
    routine: { flagged: rh, rows: rhRows || new Map(rh.map(f => [f.key, { flagged: true }])) },
    tasks: { stuck: st, byId: stById || new Map(st.map(f => [f.key, { column: 'inProgress', task: { isStuck: true } }])) },
    errors,
  };
}
const rows = (db) => db.prepare('SELECT * FROM flag_ledger ORDER BY id').all();

test('schema is idempotent and ledger persists across reopen (restart/redeploy)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-ledger-'));
  const file = path.join(dir, 'brain.db');
  let db = freshDb(file);
  L.observe(db, snap({ hb: [{ key: 'a.md', item: 'A' }] }), T0);
  db.close();
  db = freshDb(file);
  L.ensureSchema(db);
  const r = rows(db);
  assert.equal(r.length, 1);
  assert.equal(r[0].first_seen_at, T0);
  const s = L.summarize(db, T0 + 1000);
  assert.equal(s.historyStartsAt, new Date(T0).toISOString());
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('no invented backfill: empty ledger shows start, zero counts and no rate', () => {
  const db = freshDb();
  const before = L.summarize(db, T0);
  assert.equal(before.historyStartsAt, null);
  assert.equal(before.totalRows, 0);
  L.observe(db, snap({}), T0);
  const s = L.summarize(db, T0 + 5000);
  assert.equal(s.totalRows, 0);
  assert.equal(s.historyStartsAt, new Date(T0).toISOString());
  for (const src of L.SOURCES) for (const w of ['7d', '30d']) {
    const c = s.sources[src].windows[w];
    assert.equal(c.flags, 0);
    assert.equal(c.falseAlarmRate, null);
  }
  assert.match(s.note, /Nothing before that is filled in/);
});

test('flags already raised at first observation get first seen = ledger start, not an earlier date', () => {
  const db = freshDb();
  L.observe(db, snap({ st: [{ key: 'TASK-1', item: 'TASK-1 old stuck', firstSeen: T0 - 40 * DAY }] }), T0);
  assert.equal(rows(db)[0].first_seen_at, T0);
});

test('dedupe: a flag still raised is one row; re-raise after clear is a new row', () => {
  const db = freshDb();
  const f = [{ key: 'gunny::brief', item: 'gunny: brief (failed)' }];
  L.observe(db, snap({ rh: f }), T0);
  L.observe(db, snap({ rh: f }), T0 + 60000);
  L.observe(db, snap({ rh: f }), T0 + 120000);
  assert.equal(rows(db).length, 1);
  assert.equal(rows(db)[0].last_seen_at, T0 + 120000);
  assert.equal(rows(db)[0].first_seen_at, T0);
  // duplicate keys in one observation collapse
  L.observe(db, snap({ rh: [f[0], f[0]] }), T0 + 180000);
  assert.equal(rows(db).length, 1);
  // clears
  L.observe(db, snap({ rhRows: new Map([[f[0].key, { flagged: false, outcome: 'ok' }]]) }), T0 + 240000);
  assert.equal(rows(db)[0].outcome, 'false');
  assert.equal(rows(db)[0].cleared_at, T0 + 240000);
  // raised again later: new episode
  L.observe(db, snap({ rh: f }), T0 + 300000);
  const r = rows(db);
  assert.equal(r.length, 2);
  assert.equal(r[1].outcome, 'open');
  assert.equal(r[1].first_seen_at, T0 + 300000);
});

test('first seen never moves and cleared is never before first seen', () => {
  const db = freshDb();
  L.observe(db, snap({ hb: [{ key: 'x.md', item: 'x' }] }), T0);
  L.observe(db, snap({ files: new Map([['x.md', { exists: true, handled: true, fm: {} }]]) }), T0 - 5000);
  const r = rows(db)[0];
  assert.equal(r.first_seen_at, T0);
  assert.ok(r.cleared_at >= r.first_seen_at);
});

test('heartbeat outcomes: superseded false, handled unclassified, still listed stays open, aged-out stays open', () => {
  assert.equal(L.heartbeatClearOutcome({ listed: { isResolved: true, resolutionStatus: 'superseded' }, fileExists: true }).outcome, 'false');
  assert.equal(L.heartbeatClearOutcome({ listed: null, handledFile: true, fm: {}, fileExists: true }).outcome, 'unclassified');
  assert.equal(L.heartbeatClearOutcome({ listed: { isResolved: true, resolutionStatus: 'closed' }, fileExists: true }).outcome, 'unclassified');
  assert.equal(L.heartbeatClearOutcome({ listed: { isResolved: false }, fileExists: true }).cleared, false);
  assert.equal(L.heartbeatClearOutcome({ listed: null, fileExists: true, fm: { status: 'error' } }).cleared, false);
  assert.equal(L.heartbeatClearOutcome({ listed: null, fileExists: false }).outcome, 'unclassified');
  assert.equal(L.heartbeatKey('Grok-Bot/Luther/NEEDS-ATTENTION-2026-12-01-10-00-job.md'), 'Grok-Bot/Luther/2026-12-01-10-00-job.md');
  assert.equal(L.heartbeatKey('Grok-Bot/Luther/HANDLED-2026-12-01-10-00-job.md'), 'Grok-Bot/Luther/2026-12-01-10-00-job.md');
});

test('routine health outcomes', () => {
  assert.equal(L.routineClearOutcome({ flagged: false, continuedAs: 'brief v2' }).outcome, 'false');
  assert.equal(L.routineClearOutcome({ flagged: false, outcome: 'ok' }).outcome, 'false');
  assert.equal(L.routineClearOutcome({ flagged: false, outcome: 'failed', cleared: true }).outcome, 'unclassified');
  assert.equal(L.routineClearOutcome({ flagged: false, outcome: 'paused' }).outcome, 'unclassified');
  assert.equal(L.routineClearOutcome({ flagged: false, outcome: 'ended' }).outcome, 'unclassified');
  assert.equal(L.routineClearOutcome({ flagged: false, aliasMerged: true, job: 'lex handoff lander' }).outcome, 'false');
  assert.equal(L.routineClearOutcome(null).outcome, 'unclassified');
  assert.equal(L.routineClearOutcome({ flagged: true }).cleared, false);
});

test('task board stuck outcomes', () => {
  assert.equal(L.taskClearOutcome({ column: 'done', task: {} }).outcome, 'real');
  assert.equal(L.taskClearOutcome({ column: 'inProgress', task: { groupedUnderEpic: 'TASK-9' } }).outcome, 'false');
  assert.equal(L.taskClearOutcome({ column: 'inProgress', task: { isWaiting: true } }).outcome, 'unclassified');
  assert.equal(L.taskClearOutcome({ column: 'blocked', task: {} }).outcome, 'unclassified');
  assert.equal(L.taskClearOutcome({ column: 'parked', task: {} }).outcome, 'unclassified');
  assert.equal(L.taskClearOutcome(null).outcome, 'unclassified');
  assert.equal(L.taskClearOutcome({ column: 'inProgress', task: { isStuck: true } }).cleared, false);
});

test('a source that failed to read never clears its open flags', () => {
  const db = freshDb();
  L.observe(db, snap({ st: [{ key: 'TASK-2', item: 'TASK-2' }], hb: [{ key: 'h.md', item: 'h' }] }), T0);
  L.observe(db, snap({ errors: { task_board_stuck: 'boom', heartbeat_alerts: 'boom' } }), T0 + 60000);
  for (const r of rows(db)) assert.equal(r.cleared_at, null);
});

test('7d/30d per-source rollup math and rate only with classified data', () => {
  const db = freshDb();
  const start = T0 - 40 * DAY;
  L.observe(db, snap({}), start);
  const ins = db.prepare('INSERT INTO flag_ledger (source, item_key, item, first_seen_at, last_seen_at, cleared_at, outcome) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const add = (src, key, firstSeen, cleared, outcome) => ins.run(src, key, key, firstSeen, firstSeen, cleared, outcome);
  // heartbeat: within 7d: 1 open, 1 false, 1 real; 8-30d: 1 unclassified, 1 false; >30d: 1 real
  add('heartbeat_alerts', 'h1', T0 - 1 * DAY, null, 'open');
  add('heartbeat_alerts', 'h2', T0 - 2 * DAY, T0 - 1 * DAY, 'false');
  add('heartbeat_alerts', 'h3', T0 - 3 * DAY, T0 - 1 * DAY, 'real');
  add('heartbeat_alerts', 'h4', T0 - 10 * DAY, T0 - 9 * DAY, 'unclassified');
  add('heartbeat_alerts', 'h5', T0 - 20 * DAY, T0 - 19 * DAY, 'false');
  add('heartbeat_alerts', 'h6', T0 - 35 * DAY, T0 - 34 * DAY, 'real');
  // routine: only unclassified in 7d -> no rate
  add('routine_health', 'r1', T0 - 1 * DAY, T0, 'unclassified');
  // task stuck: none
  const s = L.summarize(db, T0);
  const h7 = s.sources.heartbeat_alerts.windows['7d'];
  assert.deepEqual([h7.flags, h7.open, h7.real, h7.false, h7.unclassified], [3, 1, 1, 1, 0]);
  assert.equal(h7.falseAlarmRate, 0.5);
  const h30 = s.sources.heartbeat_alerts.windows['30d'];
  assert.deepEqual([h30.flags, h30.open, h30.real, h30.false, h30.unclassified], [5, 1, 1, 2, 1]);
  assert.equal(h30.falseAlarmRate, 0.667);
  const r7 = s.sources.routine_health.windows['7d'];
  assert.equal(r7.flags, 1);
  assert.equal(r7.unclassified, 1);
  assert.equal(r7.falseAlarmRate, null);
  assert.equal(s.sources.task_board_stuck.windows['30d'].flags, 0);
  assert.equal(s.sources.task_board_stuck.windows['30d'].falseAlarmRate, null);
  assert.equal(h7.fullWindow, true);
});

test('windows are marked partial while history is younger than the window', () => {
  const db = freshDb();
  L.observe(db, snap({}), T0 - 2 * DAY);
  const s = L.summarize(db, T0);
  assert.equal(s.sources.routine_health.windows['7d'].fullWindow, false);
  assert.equal(s.sources.routine_health.windows['30d'].fullWindow, false);
  assert.equal(s.sources.routine_health.windows['7d'].from, new Date(T0 - 2 * DAY).toISOString());
});

test('manual classification: only cleared rows, only valid outcomes', () => {
  const db = freshDb();
  L.observe(db, snap({ hb: [{ key: 'c.md', item: 'c' }] }), T0);
  const id = rows(db)[0].id;
  assert.equal(L.classify(db, id, 'real', 'jimmy', T0).status, 409);
  L.observe(db, snap({ files: new Map([['c.md', { exists: true, handled: true }]]) }), T0 + 1000);
  assert.equal(rows(db)[0].outcome, 'unclassified');
  assert.equal(L.classify(db, id, 'open', 'jimmy', T0).status, 400);
  assert.equal(L.classify(db, id, 'maybe', 'jimmy', T0).status, 400);
  assert.equal(L.classify(db, 'abc', 'real', 'jimmy', T0).status, 400);
  assert.equal(L.classify(db, 999, 'real', 'jimmy', T0).status, 404);
  assert.equal(L.classify(db, id, 'real', 'jimmy', T0 + 2000).ok, true);
  assert.equal(rows(db)[0].outcome, 'real');
  assert.equal(rows(db)[0].outcome_by, 'jimmy');
});

test('item labels are redacted and clipped', () => {
  const s = L.safeLabel('job failed token=abc123secretvalue ' + 'x'.repeat(300));
  assert.ok(s.length <= 160);
  assert.doesNotMatch(s, /ghp_[A-Za-z0-9]{20,}/);
  assert.doesNotMatch(L.safeLabel('Authorization: Bearer abcdefghijklmnop'), /abcdefghijklmnop/);
});

test('UI uses textContent only and theme tokens only', () => {
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'flag-ledger.js'), 'utf8');
  assert.doesNotMatch(js, /innerHTML|insertAdjacentHTML|document\.write/);
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'flag-ledger.css'), 'utf8');
  assert.doesNotMatch(css.replace(/rgba\(0,0,0,0\.2\)/g, ''), /#[0-9a-f]{3,8}\b|\brgb\(/i);
  const view = fs.readFileSync(path.join(__dirname, '..', 'views', 'swarm.ejs'), 'utf8');
  assert.match(view, /data-flag-ledger/);
  assert.match(view, /flag-ledger\.js/);
});

async function waitUp(base) {
  for (let i = 0; i < 150; i++) {
    try { if ((await fetch(base + '/healthz')).ok) return; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('server did not start');
}

test('demo server serves the ledger read-only and refuses classification', async (t) => {
  const port = 19100 + Math.floor(Math.random() * 500);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-ledger-demo-'));
  const env = { ...process.env, DEMO_MODE: 'true', DEMO_TMP_DIR: tmp, PORT: String(port), BIND_HOST: '127.0.0.1' };
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'index.js')], { env, stdio: 'ignore' });
  t.after(() => { child.kill(); fs.rmSync(tmp, { recursive: true, force: true }); });
  const base = 'http://127.0.0.1:' + port;
  await waitUp(base);
  const page = await fetch(base + '/swarm');
  assert.equal(page.status, 200);
  assert.match(await page.text(), /data-flag-ledger/);
  const r = await fetch(base + '/api/swarm/flag-ledger');
  assert.equal(r.status, 200);
  const d = await r.json();
  assert.equal(d.demo, true);
  assert.equal(d.canClassify, false);
  assert.ok(d.historyStartsAt);
  for (const s of L.SOURCES) assert.ok(d.sources[s].windows['7d'] && d.sources[s].windows['30d']);
  assert.doesNotMatch(JSON.stringify(d), /password|secret|token/i);
  const w = await fetch(base + '/api/swarm/flag-ledger/1/classify', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"outcome":"real"}' });
  assert.equal(w.status, 403);
});

test('signed-in ledger: 401 signed out, admin reads, classify guarded by role, JSON and origin', async (t) => {
  const { spawnSync } = require('node:child_process');
  const port = 19700 + Math.floor(Math.random() * 200);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-ledger-auth-'));
  const env = { ...process.env, PORT: String(port), BIND_HOST: '127.0.0.1', BRAIN_DB_PATH: path.join(tmp, 'brain.db'),
    OVERCLAW_DATA_DIR: tmp, OVERCLAW_ADMIN_USER: 'ledger-admin', OVERCLAW_ADMIN_PASS: 'ledger-admin-pass' };
  delete env.DEMO_MODE;
  const seeded = spawnSync(process.execPath, ['scripts/set-password.js', 'ledger-admin'], { cwd: path.join(__dirname, '..'), input: 'ledger-admin-pass\n', env });
  assert.equal(seeded.status, 0, String(seeded.stderr));
  const start = () => spawn(process.execPath, [path.join(__dirname, '..', 'index.js')], { env, stdio: 'ignore' });
  let child = start();
  t.after(() => { try { child.kill(); } catch {} fs.rmSync(tmp, { recursive: true, force: true }); });
  const base = 'http://127.0.0.1:' + port;
  await waitUp(base);
  assert.equal((await fetch(base + '/api/swarm/flag-ledger', { redirect: 'manual' })).status, 401);
  const login = await fetch(base + '/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'ledger-admin', password: 'ledger-admin-pass' }) });
  const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(cookie);
  const page = await fetch(base + '/swarm', { headers: { cookie } });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /data-flag-ledger/);
  const d = await (await fetch(base + '/api/swarm/flag-ledger', { headers: { cookie } })).json();
  assert.equal(d.canClassify, true);
  assert.equal(d.demo, false);
  assert.ok(d.historyStartsAt);
  const started = d.historyStartsAt;

  // Seed a cleared row directly in the same DB file.
  const db = new Database(env.BRAIN_DB_PATH);
  db.prepare("INSERT INTO flag_ledger (source, item_key, item, first_seen_at, last_seen_at, cleared_at, outcome) VALUES ('routine_health', 'x::y', 'x: y', ?, ?, ?, 'unclassified')").run(Date.now(), Date.now(), Date.now());
  const id = db.prepare("SELECT id FROM flag_ledger WHERE item_key = 'x::y'").get().id;
  db.close();
  const post = (body, headers = {}) => fetch(base + '/api/swarm/flag-ledger/' + id + '/classify', { method: 'POST', headers: { cookie, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  assert.equal((await fetch(base + '/api/swarm/flag-ledger/' + id + '/classify', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"outcome":"real"}' })).status, 401);
  assert.equal((await post({ outcome: 'real' }, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await post({ outcome: 'real' }, { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await fetch(base + '/api/swarm/flag-ledger/' + id + '/classify', { method: 'POST', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: 'outcome=real' })).status, 415);
  assert.equal((await post({ outcome: 'bogus' })).status, 400);
  assert.equal((await post({ outcome: 'false' }, { origin: base })).status, 200);
  const d2 = await (await fetch(base + '/api/swarm/flag-ledger', { headers: { cookie } })).json();
  const row = d2.ledger.find(x => x.id === id);
  assert.equal(row.outcome, 'false');
  assert.equal(row.outcomeBy, 'ledger-admin');

  // Restart: ledger and history start survive.
  child.kill();
  await new Promise(r => setTimeout(r, 500));
  child = start();
  await waitUp(base);
  const login2 = await fetch(base + '/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'ledger-admin', password: 'ledger-admin-pass' }) });
  const cookie2 = (login2.headers.get('set-cookie') || '').split(';')[0];
  const d3 = await (await fetch(base + '/api/swarm/flag-ledger', { headers: { cookie: cookie2 } })).json();
  assert.equal(d3.historyStartsAt, started);
  assert.equal(d3.ledger.find(x => x.id === id).outcome, 'false');
});
