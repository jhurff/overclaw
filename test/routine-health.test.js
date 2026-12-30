'use strict';

// Routine run health (TASK-20261221-006): outcome classification, consecutive
// failure/skip counts, handled/resolved and paused no-false-alarm rules,
// GET /api/swarm/routine-health shape, payload size, latency and leak checks,
// the Swarm Monitor panel, and WCAG AA contrast in every theme pack.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const BrainStore = require('../lib/BrainStore');
const { deriveHeartbeatKeys } = require('../lib/agents');
const alertPolicy = require('../lib/alertPolicy');
const cadence = require('../lib/cadence');
const rh = require('../lib/routineHealth');

const { etWallToMs, buildCadence } = cadence;
const HOUR = 3600e3;
const DAY = 24 * HOUR;
const ROOT = path.join(__dirname, '..');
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
    const filename = (s.prefix || '') + st.replace('T', '-').replace(':', '-') + '-' + job + '.md';
    const docPath = '08 - QA-and-Monitoring/Heartbeats/Pool/' + agent + '/' + filename;
    heartbeats.push({ machine: 'Pool', subAgent: agent, date: st, type: job.replace(/-/g, ' '), filename, docPath });
    contents.set(docPath, s.content == null ? fm({ job, status: 'success' }) : s.content);
  }
  return { heartbeats, contents };
}
function daily(endMs, count, content) {
  const out = [];
  for (let i = count - 1; i >= 0; i--) out.push({ ms: endMs - i * DAY, content: typeof content === 'function' ? content(i) : content });
  return out;
}
function reg(nickname) { return { nickname, status: 'Active', heartbeats: BT + 'Heartbeats/Pool/' + nickname + '/' + BT }; }

function health({ registry, heartbeats, contents, now, routinePausesText = '', standing = [] }) {
  const cad = buildCadence({
    registry, registryText: '', heartbeats, standing, routinePausesText, retiredPolicy: { jobs: [], agents: [] },
    deriveKeys: r => deriveHeartbeatKeys(r, []), matchRetired: alertPolicy.matchRetired, now,
  });
  return rh.buildRoutineHealth({ cadence: cad, heartbeats, contents, registry, deriveKeys: r => deriveHeartbeatKeys(r, []), now });
}
function row(out, agent, job) {
  const a = out.agents.find(x => x.name === agent);
  return a && a.routines.find(r => r.job === job.replace(/-/g, ' '));
}

const NOW = et(2026, 12, 21, 10, 0);
const LAST = et(2026, 12, 21, 6, 0);

test('classifyRun: ok, failed, skipped, and cleared runs from real heartbeat formats', () => {
  const e = { filename: '2026-12-21-06-00-job.md' };
  assert.equal(rh.classifyRun(e, fm({ status: 'success' })).outcome, 'ok');
  assert.equal(rh.classifyRun(e, fm({ status: 'ok' })).outcome, 'ok');
  assert.equal(rh.classifyRun(e, fm({ status: 'noop' })).outcome, 'ok');
  assert.equal(rh.classifyRun(e, fm({ status: 'partial', errors: '"3 feeds FAILED"' })).outcome, 'ok', 'partial and reported feed failures are not run failures');
  assert.equal(rh.classifyRun(e, '# BJB daily health\n\n**Verdict: needs attention.** Three sources have FAILED.').outcome, 'ok');
  assert.equal(rh.classifyRun(e, '# Heartbeat\n\n- **Status:** OK\n- Gunny ping: skipped (nothing new)').outcome, 'ok');
  assert.equal(rh.classifyRun(e, fm({ status: 'success', delivery_status: 'skipped' })).outcome, 'ok', 'a skipped Slack post is not a skipped run');
  for (const s of ['fail', 'failure', 'error', 'errored', 'timeout', 'blocked-auth']) {
    assert.equal(rh.classifyRun(e, fm({ status: s })).outcome, 'failed', s);
  }
  assert.equal(rh.classifyRun({ filename: 'NEEDS-ATTENTION-2026-12-21-06-00-job.md' }, '# x').outcome, 'failed');
  assert.equal(rh.classifyRun(e, fm({ status: 'skipped' })).outcome, 'skipped');
  const monthly = rh.classifyRun(e, fm({ status: 'success', output_summary: 'Skipped monthly SEO/AEO review. Today is Monday (third Monday, not the first Monday).' }, '# Portfolio SEO/AEO Monthly Review (Skipped)'));
  assert.equal(monthly.outcome, 'skipped');
  assert.equal(monthly.scheduledSkip, true);
  const resolved = rh.classifyRun(e, fm({ status: 'failure', resolved: 'true', resolution_status: 'closed' }));
  assert.equal(resolved.outcome, 'failed');
  assert.equal(resolved.cleared, true);
  const handled = rh.classifyRun({ filename: 'HANDLED-2026-12-21-06-00-job.md' }, fm({ status: 'failure' }));
  assert.equal(handled.cleared, true);
  assert.equal(rh.classifyRun({ filename: 'HANDLED-NEEDS-ATTENTION-job.md' }, '# x').outcome, 'ok');
});

test('routine outcomes: ok, failed with consecutive count, skipped, stuck, paused', () => {
  const okS = series('alpha', 'nightly-sync', daily(LAST, 6));
  const failS = series('alpha', 'feed-check', daily(LAST, 6, (i) => fm({ status: i <= 2 ? 'failure' : 'success', errors: i <= 2 ? '"upstream 500"' : 'none' })));
  const skipS = series('alpha', 'digest-send', daily(LAST, 6, (i) => fm({ status: i <= 1 ? 'skipped' : 'success' })));
  const stuckS = series('alpha', 'morning-brief', daily(LAST - 4 * DAY, 6));
  const pauseS = series('alpha', 'inbox-aging', daily(LAST - 8 * DAY, 4));
  const heartbeats = [].concat(okS.heartbeats, failS.heartbeats, skipS.heartbeats, stuckS.heartbeats, pauseS.heartbeats);
  const contents = new Map([...okS.contents, ...failS.contents, ...skipS.contents, ...stuckS.contents, ...pauseS.contents]);
  const pauses = ['| Agent | Job | State | Since (ET) | Reason |', '|---|---|---|---|---|', '| alpha | inbox aging | Paused | 2026-12-10 | on purpose |'].join('\n');
  const out = health({ registry: [reg('alpha')], heartbeats, contents, now: NOW, routinePausesText: pauses });

  assert.equal(row(out, 'alpha', 'nightly-sync').outcome, 'ok');
  const f = row(out, 'alpha', 'feed-check');
  assert.equal(f.outcome, 'failed');
  assert.equal(f.consecutiveFailures, 3);
  assert.equal(f.flagged, true);
  assert.match(f.heartbeat, /feed-check\.md$/);
  const s = row(out, 'alpha', 'digest-send');
  assert.equal(s.outcome, 'skipped');
  assert.equal(s.consecutiveSkips, 2);
  assert.equal(s.flagged, true);
  const st = row(out, 'alpha', 'morning-brief');
  assert.equal(st.outcome, 'no_heartbeat', JSON.stringify(st));
  assert.equal(st.flagged, true);
  assert.match(st.note, /^No heartbeat since /);
  const p = row(out, 'alpha', 'inbox-aging');
  assert.equal(p.outcome, 'paused');
  assert.equal(p.flagged, false, 'a paused routine that is silent is not stuck');
  assert.deepEqual(out.flagged.map(r => r.job).sort(), ['digest send', 'feed check', 'morning brief']);
  assert.equal(out.summary.flagged, 3);
});

test('no false alarms: handled/resolved failures, scheduled skips, paused routines', () => {
  const resolvedS = series('alpha', 'cron-check', daily(LAST, 5, (i) => i === 0 ? fm({ status: 'failure', resolved: 'true', resolution_status: 'closed' }) : fm({ status: 'success' })));
  const handledSpecs = daily(LAST, 5);
  handledSpecs[handledSpecs.length - 1].prefix = 'HANDLED-';
  handledSpecs[handledSpecs.length - 1].content = fm({ status: 'fail' });
  const handledS = series('alpha', 'batch-run', handledSpecs);
  const schedS = series('alpha', 'monthly-review', daily(LAST, 4, (i) => i === 0
    ? fm({ job: 'monthly-review', status: 'success', output_summary: 'Skipped monthly review. Not the first Monday.', delivery_status: 'skipped' }, '# Monthly Review (Skipped)')
    : fm({ status: 'success' })));
  const heartbeats = [].concat(resolvedS.heartbeats, handledS.heartbeats, schedS.heartbeats);
  const contents = new Map([...resolvedS.contents, ...handledS.contents, ...schedS.contents]);
  const out = health({ registry: [reg('alpha')], heartbeats, contents, now: NOW });
  const r1 = row(out, 'alpha', 'cron-check');
  assert.equal(r1.outcome, 'ok');
  assert.equal(r1.cleared, true);
  assert.equal(r1.consecutiveFailures, 0);
  assert.equal(row(out, 'alpha', 'batch-run').outcome, 'ok');
  const r3 = row(out, 'alpha', 'monthly-review');
  assert.equal(r3.outcome, 'skipped');
  assert.equal(r3.flagged, false);
  assert.equal(r3.consecutiveSkips, 0);
  assert.equal(out.summary.flagged, 0);
  assert.equal(out.flagged.length, 0);
});

test('no false alarms: a failure cleared by a later run under a renamed slug', () => {
  const oldS = series('alpha', 'weekday-check', daily(LAST - 3 * DAY, 4, (i) => i === 0 ? fm({ status: 'blocked-auth' }) : fm({ status: 'success' })));
  const newS = series('alpha', 'weekday', [{ ms: LAST - 2 * DAY }, { ms: LAST - DAY }, { ms: LAST }]);
  const out = health({ registry: [reg('alpha')], heartbeats: oldS.heartbeats.concat(newS.heartbeats), contents: new Map([...oldS.contents, ...newS.contents]), now: NOW });
  const r = row(out, 'alpha', 'weekday-check');
  if (r) assert.equal(r.flagged, false, JSON.stringify(r));
  assert.equal(out.summary.flagged, 0, JSON.stringify(out.flagged));
});

test('notes are redacted and heartbeat bodies are not returned', () => {
  const s = series('alpha', 'feed-check', daily(LAST, 5, (i) => i === 0 ? fm({ status: 'failure', errors: '"auth failed token: abcdef123456789 and Bearer zyxwvutsrqponmlk"' }) : fm({ status: 'success' })));
  const out = health({ registry: [reg('alpha')], heartbeats: s.heartbeats, contents: s.contents, now: NOW });
  const text = JSON.stringify(out);
  assert.equal(row(out, 'alpha', 'feed-check').outcome, 'failed');
  assert.doesNotMatch(text, /abcdef123456789|zyxwvutsrqponmlk/);
});

test('WCAG AA: routine health panel passes the contrast script on every theme pack', () => {
  const res = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'routine-health-contrast.js')], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const css = fs.readFileSync(path.join(ROOT, 'public', 'routine-health.css'), 'utf8');
  assert.match(css, /@media \(max-width: 640px\)/, 'mobile stacked layout');
});

test('UI wiring: panel mounted on Swarm overview and agent page, text only, doc links', () => {
  const js = fs.readFileSync(path.join(ROOT, 'public', 'routine-health.js'), 'utf8');
  assert.doesNotMatch(js, /innerHTML|insertAdjacentHTML|outerHTML/);
  assert.match(js, /\/vault\/doc\?path=/);
  assert.match(js, /\/api\/swarm\/routine-health/);
  for (const v of ['views/swarm.ejs', 'views/agent-detail.ejs']) {
    const html = fs.readFileSync(path.join(ROOT, v), 'utf8');
    assert.match(html, /data-routine-health=/, v);
    assert.match(html, /\/routine-health\.js/, v);
    assert.match(html, /\/routine-health\.css/, v);
  }
});

test('spend polish: Jimmy only badge spacing and GPT-filter Grok Bot wording', () => {
  const css = fs.readFileSync(path.join(ROOT, 'public', 'spend.css'), 'utf8');
  assert.match(css, /\.spend-private \{[^}]*margin-right: \.4rem/);
  const js = fs.readFileSync(path.join(ROOT, 'public', 'spend.js'), 'utf8');
  assert.doesNotMatch(js, /Grok Bot usage is not in this snapshot/);
  assert.match(js, /account-wide/);
});

test('GET /api/swarm/routine-health: auth, shape, slim payload, latency, no leaks', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-rh-'));
  const dbPath = path.join(tmp, 'brain.db');
  const store = new BrainStore(dbPath);
  const now = Date.now();
  const put = (p, c) => store.putDoc(p, c, { updatedBy: 'test' });
  const regLine = (n) => '| ' + n + ' | ' + n.toLowerCase() + ' | Active | ' + BT + 'Heartbeats/Pool/' + n.toLowerCase() + '/' + BT + ' |';
  put('03 - Agents/Agent Registry.md', ['| Agent | Nickname | Status | Heartbeats |', '|---|---|---|---|', regLine('Alpha'), regLine('Bravo')].join('\n'));
  for (const [agent, job, bad] of [['alpha', 'nightly-sync', false], ['alpha', 'feed-check', true], ['bravo', 'site-checks', false]]) {
    for (let i = 6; i >= 0; i--) {
      const ms = now - 2 * HOUR - i * DAY;
      const st = stamp(ms).replace('T', '-').replace(':', '-');
      const fail = bad && i <= 1;
      put('08 - QA-and-Monitoring/Heartbeats/Pool/' + agent + '/' + st + '-' + job + '.md',
        fm({ job, agent, status: fail ? 'failure' : 'success', errors: fail ? '"password: hunter2secret upstream 500"' : 'none' }));
    }
  }
  if (store.close) store.close();

  const port = 18400 + Math.floor(Math.random() * 500);
  const env = Object.assign({}, process.env, {
    PORT: String(port), BRAIN_DB_PATH: dbPath, OVERCLAW_DATA_DIR: path.join(tmp, 'data'),
    OVERCLAW_ADMIN_USER: 'rh-admin', OVERCLAW_ADMIN_PASS: 'rh-admin-pass', VAULT_PATH: path.join(tmp, 'vault'),
  });
  const child = spawn(process.execPath, [path.join(ROOT, 'index.js')], { env, stdio: 'ignore' });
  const base = 'http://127.0.0.1:' + port;
  try {
    let up = false;
    for (let i = 0; i < 60 && !up; i++) {
      try { up = (await fetch(base + '/status')).ok; } catch { await new Promise(r => setTimeout(r, 250)); }
    }
    assert.ok(up, 'server started');
    const anon = await fetch(base + '/api/swarm/routine-health', { headers: { accept: 'application/json' } });
    assert.equal(anon.status, 401, 'signed out is rejected');
    const seeded = spawnSync(process.execPath, ['scripts/set-password.js', 'rh-admin'], { cwd: ROOT, input: 'rh-admin-pass\n', env });
    assert.equal(seeded.status, 0, String(seeded.stderr));
    const login = await fetch(base + '/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'rh-admin', password: 'rh-admin-pass' }), redirect: 'manual' });
    const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
    assert.ok(cookie);

    const t0 = Date.now();
    const res = await fetch(base + '/api/swarm/routine-health', { headers: { cookie } });
    const coldMs = Date.now() - t0;
    assert.equal(res.status, 200);
    assert.match(res.headers.get('cache-control') || '', /no-store/);
    const body = await res.text();
    const data = JSON.parse(body);
    assert.deepEqual(Object.keys(data.summary).sort(), ['cleared', 'ended', 'failed', 'flagged', 'no_heartbeat', 'ok', 'partial', 'paused', 'routines', 'skipped', 'stuck']);
    const alpha = data.agents.find(a => a.name === 'alpha');
    assert.ok(alpha, JSON.stringify(data).slice(0, 800));
    const feed = alpha.routines.find(r => r.job === 'feed check');
    assert.equal(feed.outcome, 'failed', JSON.stringify(alpha));
    assert.equal(feed.consecutiveFailures, 2);
    assert.equal(data.summary.flagged, 1);
    assert.doesNotMatch(body, /hunter2secret/);
    assert.doesNotMatch(body, /rh-admin-pass|Bearer |ghp_|github_pat_/);

    const t1 = Date.now();
    await (await fetch(base + '/api/swarm/routine-health', { headers: { cookie } })).text();
    const warmMs = Date.now() - t1;
    const cad = await (await fetch(base + '/api/swarm/cadence', { headers: { cookie } })).text();
    assert.ok(body.length < 20000, 'slim payload: ' + body.length);
    assert.ok(coldMs < 3000, 'cold latency ' + coldMs);
    assert.ok(warmMs < 1000, 'warm latency ' + warmMs);
    console.log('routine-health bytes=' + body.length + ' coldMs=' + coldMs + ' warmMs=' + warmMs + ' cadenceBytes=' + cad.length);

    const filtered = await (await fetch(base + '/api/swarm/routine-health?agent=bravo', { headers: { cookie } })).json();
    assert.ok(filtered.agents.every(a => a.name === 'bravo'));

    const post = await fetch(base + '/api/swarm/routine-health', { method: 'POST', headers: { cookie } });
    assert.ok(post.status === 404 || post.status === 405, 'read-only: POST ' + post.status);

    const html = await (await fetch(base + '/swarm', { headers: { cookie } })).text();
    assert.match(html, /data-routine-health=/);
  } finally {
    child.kill('SIGTERM');
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('weekday weekend gap is not stuck, a missed weekday is no heartbeat, a daily weekend miss stays flagged', () => {
  const weekdayTimes = [];
  for (const [mo, d] of [[12, 7], [12, 8], [12, 9], [12, 10], [12, 11], [12, 14], [12, 15], [12, 16], [12, 17], [12, 18]]) {
    weekdayTimes.push({ ms: et(2026, mo, d, 17, 55) });
  }
  const weekday = series('alpha', 'business-daily', weekdayTimes);
  const monday = health({ registry: [reg('alpha')], heartbeats: weekday.heartbeats, contents: weekday.contents, now: et(2026, 12, 21, 10, 0) });
  const monRow = row(monday, 'alpha', 'business-daily');
  assert.equal(monRow.outcome, 'ok', JSON.stringify(monRow));
  assert.equal(monRow.flagged, false);
  assert.equal(monday.summary.stuck, 0);
  assert.equal(monday.summary.no_heartbeat, 0);

  const missed = series('alpha', 'weekday-report', [
    { ms: et(2026, 12, 7, 9, 0) }, { ms: et(2026, 12, 8, 9, 0) }, { ms: et(2026, 12, 9, 9, 0) },
    { ms: et(2026, 12, 10, 9, 0) }, { ms: et(2026, 12, 11, 9, 0) }, { ms: et(2026, 12, 14, 9, 0) }, { ms: et(2026, 12, 15, 9, 0) },
  ]);
  const thu = health({ registry: [reg('alpha')], heartbeats: missed.heartbeats, contents: missed.contents, now: et(2026, 12, 17, 9, 31) });
  const missRow = row(thu, 'alpha', 'weekday-report');
  assert.equal(missRow.outcome, 'no_heartbeat', JSON.stringify(missRow));
  assert.equal(missRow.flagged, true);
  assert.match(missRow.note, /^No heartbeat since /);
  assert.doesNotMatch(missRow.note, /stuck/i);

  const dailyTimes = [];
  for (let i = 0; i < 6; i++) dailyTimes.push({ ms: et(2026, 12, 10, 8, 0) + i * DAY });
  const dailyRun = series('alpha', 'nightly-sync', dailyTimes);
  const afterWeekend = health({ registry: [reg('alpha')], heartbeats: dailyRun.heartbeats, contents: dailyRun.contents, now: et(2026, 12, 17, 8, 31) });
  const dailyRow = row(afterWeekend, 'alpha', 'nightly-sync');
  assert.equal(dailyRow.outcome, 'no_heartbeat', JSON.stringify(dailyRow));
  assert.equal(dailyRow.flagged, true);
});

test('declared on_demand Gunny brief replies are not flagged, while missed scheduled routines still are', () => {
  const alec = series('alec', 'gunny-brief', [15, 16, 17, 18, 19, 20, 21].map(d => ({ ms: et(2026, 12, d, 3, 45) })));
  const brad = series('brad', 'gunny-4am-brief', [17, 18, 19, 20, 21].map(d => ({ ms: et(2026, 12, d, 3, 46) })));
  const gunny = series('gunny', 'cos-morning-board-report', [14, 15, 16, 17, 18, 21, 22].map(d => ({ ms: et(2026, 12, d, 4, 35) })));
  const dailyMiss = series('alpha', 'nightly-sync', [16, 17, 18, 19, 20, 21].map(d => ({ ms: et(2026, 12, d, 8, 0) })));
  const weekdayMiss = series('alpha', 'weekday-report', [14, 15, 16, 17, 18, 21].map(d => ({ ms: et(2026, 12, d, 9, 0) })));
  const parts = [alec, brad, gunny, dailyMiss, weekdayMiss];
  const heartbeats = parts.flatMap(p => p.heartbeats);
  const contents = new Map(parts.flatMap(p => [...p.contents]));
  const registry = ['alec', 'brad', 'gunny', 'alpha'].map(reg);

  for (const now of [et(2026, 12, 23, 10, 30), et(2026, 12, 30, 10, 30)]) {
    const out = health({ registry, heartbeats, contents, now });
    for (const [agent, job] of [['alec', 'gunny-brief'], ['brad', 'gunny-4am-brief']]) {
      assert.equal(row(out, agent, job), undefined, agent + ' ' + job + ' should not be judged');
      assert.ok(!out.flagged.some(f => f.agent === agent && f.job === job.replace(/-/g, ' ')), agent + ' flagged');
    }
  }

  // Late after 2 intervals + 30 min: by Thu 12/24 6 AM the missed Wed runs are flagged.
  const wed = health({ registry, heartbeats, contents, now: et(2026, 12, 24, 6, 0) });
  const morning = row(wed, 'gunny', 'cos-morning-board-report');
  assert.equal(morning.outcome, 'no_heartbeat', JSON.stringify(morning));
  assert.equal(morning.flagged, true);
  const weekday = row(wed, 'alpha', 'weekday-report');
  assert.equal(weekday.outcome, 'no_heartbeat', JSON.stringify(weekday));
  assert.equal(weekday.flagged, true);
  const names = wed.flagged.map(f => f.agent + '/' + f.job).sort();
  assert.deepEqual(names, ['alpha/nightly sync', 'alpha/weekday report', 'gunny/cos morning board report']);

  const thu = health({ registry, heartbeats, contents, now: et(2026, 12, 24, 8, 31) });
  const daily = row(thu, 'alpha', 'nightly-sync');
  assert.equal(daily.outcome, 'no_heartbeat', JSON.stringify(daily));
  assert.equal(daily.flagged, true);
});
