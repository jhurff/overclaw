'use strict';

// TASK-20261228-008: swarm monitor cache, payload diet, ETag, compression,
// Server-Timing, latency JSON, auth, and heartbeat freshness.

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const http = require('node:http');
const BrainStore = require('../lib/BrainStore');
const { createSwarmMonitorCache } = require('../lib/swarmMonitorCache');
const monitorHttp = require('../lib/monitorHttp');
const { SUMMARY_LIVE_BUDGET, CADENCE_LIVE_BUDGET, TASKBOARD_LIVE_BUDGET } = require('../lib/swarmSummary');

const ROOT = path.join(__dirname, '..');
const PASS = 'latency-test-pass';
const CHROME = [
  process.env.CHROME_PATH,
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
].find(p => p && fs.existsSync(p));

function stamp(ms) {
  const f = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  });
  const p = {};
  for (const x of f.formatToParts(new Date(ms))) p[x.type] = x.value;
  return p.year + '-' + p.month + '-' + p.day + '-' + p.hour + '-' + p.minute;
}

function seed(dbPath) {
  const s = new BrainStore(dbPath);
  const now = Date.now();
  const DAY = 86400000;
  const agents = ['alpha', 'bravo', 'charlie', 'delta', 'echo'];
  const jobs = ['nightly-sync', 'feed-check', 'site-watch', 'inbox-scan', 'backup-run', 'metric-roll'];
  const reg = ['| Agent | Nickname | Status | Heartbeats | Role | Machine | Type | Account |', '|---|---|---|---|---|---|---|---|'];
  for (const a of agents) {
    const nick = a[0].toUpperCase() + a.slice(1);
    reg.push('| ' + nick + ' | ' + nick + ' | Active | `Heartbeats/Pool/' + a + '/` | Ops | Pool | Grok Bot | secret-account |');
  }
  s.putDoc('03 - Agents/Agent Registry.md', '# Agent Registry\n\n' + reg.join('\n') + '\n', { updatedBy: 'seed' });

  const inbox = [], wip = [], done = [];
  for (let i = 1; i <= 80; i++) {
    const id = 'TASK-20261228-' + String(i).padStart(3, '0');
    const agent = agents[i % agents.length];
    const title = 'Work item ' + i + ' for the swarm monitor payload';
    s.putDoc('03 - Agents/Coordination/Tasks/' + id + '.md',
      '---\ntask_id: ' + id + '\ntitle: ' + title + '\nagent: ' + agent + '\ntype: project\ndescription: ' + 'Long description text. '.repeat(10) + '\n---\n\n# ' + title + '\n',
      { updatedBy: 'seed' });
    if (i <= 20) inbox.push('| ' + id + ' | ' + title + ' | ' + agent + ' | Medium | 2026-12-30 | 2026-12-20 |');
    else if (i <= 35) wip.push('| ' + id + ' | ' + title + ' | ' + agent + ' | 2026-12-21 | 2026-12-30 |');
    else done.push('| ' + id + ' | ' + title + ' | ' + agent + ' | 2026-12-15 | Output notes for completed work item ' + i + ' |');
  }
  s.putDoc('03 - Agents/Coordination/Task Board.md', [
    '# Task Board', '',
    '## Inbox', '', '| Task ID | Title | Assigned To | Priority | Deadline | Created |', '|---|---|---|---|---|---|', ...inbox, '',
    '## In Progress', '', '| Task ID | Title | Agent | Started | Deadline |', '|---|---|---|---|---|', ...wip, '',
    '## Done', '', '| Task ID | Title | Agent | Completed | Output |', '|---|---|---|---|---|', ...done, '',
  ].join('\n'), { updatedBy: 'seed' });
  s.putDoc('03 - Agents/Coordination/Routine Pauses.md', '# Routine Pauses\n\nNone.\n', { updatedBy: 'seed' });

  for (const a of agents) {
    for (const job of jobs) {
      for (let i = 1; i <= 8; i++) {
        const ms = now - i * DAY;
        s.putDoc('08 - QA-and-Monitoring/Heartbeats/Pool/' + a + '/' + stamp(ms) + '-' + job + '.md',
          '---\njob: ' + job + '\nagent: ' + a + '\nstatus: success\ntimestamp: ' + new Date(ms).toISOString() + '\nerrors: none\n---\n\nok\n',
          { updatedBy: a });
      }
    }
  }
  s.close();
}

function rawGet(url, headers) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
  });
}

async function waitFor(fn, ms, label) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    await new Promise(r => setTimeout(r, 120));
  }
  throw new Error('timed out: ' + label);
}

async function boot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-latency-'));
  const dbPath = path.join(dir, 'brain.db');
  seed(dbPath);
  const port = 21000 + Math.floor(Math.random() * 2000);
  const env = {
    ...process.env, PORT: String(port), BIND_HOST: '127.0.0.1', BRAIN_DB_PATH: dbPath,
    OVERCLAW_DATA_DIR: path.join(dir, 'data'), VAULT_PATH: path.join(dir, 'vault'),
    OPENCLAW_API_TOKEN: '', OPENCLAW_GATEWAY_URL: '', OVERCLAW_ADMIN_USER: 'lat-admin',
    OVERCLAW_ADMIN_PASS: PASS, MCP_API_KEY: 'latency-brain-key',
  };
  const child = spawn(process.execPath, ['index.js'], { cwd: ROOT, env, stdio: 'ignore' });
  const base = 'http://127.0.0.1:' + port;
  await waitFor(async () => (await fetch(base + '/status')).ok, 30000, 'server');
  spawnSync(process.execPath, ['scripts/set-password.js', 'lat-admin'], { cwd: ROOT, input: PASS + '\n', env });
  const login = await fetch(base + '/auth/login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'lat-admin', password: PASS }),
  });
  const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
  return {
    dir, base, cookie, env,
    H: { cookie, 'accept-encoding': 'identity' },
    stop() { child.kill('SIGTERM'); fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

test('monitor cache shares one compute and expires by stamp or ttl', async () => {
  let stamp = 'a';
  let computes = 0;
  const cache = createSwarmMonitorCache({ ttlMs: 40, maxStaleMs: 200, getStamp: () => stamp });
  const compute = async () => { computes += 1; await new Promise(r => setTimeout(r, 30)); return { n: computes }; };
  const [a, b] = await Promise.all([cache.get(compute), cache.get(compute)]);
  assert.equal(a.n, 1);
  assert.equal(b.n, 1);
  assert.equal(computes, 1);
  stamp = 'b';
  const t0 = Date.now();
  const stale = await cache.get(compute);
  assert.equal(stale.n, 1, 'stamp change serves the previous snapshot');
  assert.ok(Date.now() - t0 < 25, 'stale serve does not wait for rebuild');
  await waitFor(async () => cache.peek() && cache.peek().n === 2, 1000, 'background rebuild');
  const fresh = await cache.get(compute);
  assert.equal(fresh.n, 2);
});

test('monitor stamp ignores Brain paths the swarm monitor does not read', () => {
  const { isMonitorPath } = require('../lib/swarmMonitorCache');
  assert.equal(isMonitorPath('08 - QA-and-Monitoring/Heartbeats/Pool/alpha/x.md'), true);
  assert.equal(isMonitorPath('03 - Agents/Coordination/Task Board.md'), true);
  assert.equal(isMonitorPath('03 - Agents/Coordination/Routine Aliases.md'), true);
  assert.equal(isMonitorPath('03 - Agents/Coordination/Routine Quiet Stops.md'), true);
  assert.equal(isMonitorPath('03 - Agents/Coordination/Flag Ledger.md'), true);
  assert.equal(isMonitorPath('02 - Projects/Notes.md'), false);
});

test('gzip;q=0 is a refusal and does not select gzip', () => {
  assert.equal(monitorHttp.pickEncoding('gzip;q=0'), null);
  assert.equal(monitorHttp.pickEncoding('gzip;q=0, br;q=0'), null);
  assert.equal(monitorHttp.pickEncoding('gzip;q=0, br'), 'br');
  assert.equal(monitorHttp.pickEncoding('gzip'), 'gzip');
  assert.equal(monitorHttp.pickEncoding('br, gzip'), 'br');
});

test('latency alert stays off until p95 is over budget for 3 checks', () => {
  monitorHttp.resetLatencyForTests();
  assert.equal(monitorHttp.forceLatencyCheckForTests(true).alert, false);
  assert.equal(monitorHttp.forceLatencyCheckForTests(true).alert, false);
  const third = monitorHttp.forceLatencyCheckForTests(true);
  assert.equal(third.overBudgetStreak, 3);
  assert.equal(third.alert, true);
  const recovered = monitorHttp.forceLatencyCheckForTests(false);
  assert.equal(recovered.alert, false);
  monitorHttp.resetLatencyForTests();
});

test('swarm monitor APIs: auth, cache headers, etag, compression, payloads, timing', { timeout: 60000 }, async () => {
  const srv = await boot();
  try {
    for (const p of ['/api/swarm/summary', '/api/swarm/cadence', '/api/swarm/taskboard', '/api/swarm/flag-ledger']) {
      assert.equal((await fetch(srv.base + p)).status, 401, p + ' requires login');
    }

    const endpoints = {
      '/api/swarm/summary': { budget: SUMMARY_LIVE_BUDGET, cache: /private/ },
      '/api/swarm/cadence': { budget: CADENCE_LIVE_BUDGET, cache: /private/ },
      '/api/swarm/taskboard': { budget: TASKBOARD_LIVE_BUDGET, cache: /private/ },
      '/api/swarm/flag-ledger': { budget: 20 * 1024, cache: /no-store/ },
    };

    const warm = {};
    for (const [p, spec] of Object.entries(endpoints)) {
      const first = await fetch(srv.base + p, { headers: srv.H });
      assert.equal(first.status, 200, p);
      const body = Buffer.from(await first.arrayBuffer());
      assert.match(first.headers.get('cache-control') || '', spec.cache);
      assert.match(first.headers.get('cache-control') || '', /private/);
      assert.ok(first.headers.get('etag'), p + ' etag');
      assert.match(first.headers.get('server-timing') || '', /app;dur=/);
      assert.ok(body.length < spec.budget, p + ' is ' + body.length + ' bytes');
      const json = JSON.parse(body.toString('utf8'));
      const raw = body.toString('utf8');
      assert.doesNotMatch(raw, /latency-brain-key|lat-admin-pass|Bearer |secret-account|ghp_/);

      const inm = await fetch(srv.base + p, { headers: { ...srv.H, 'if-none-match': first.headers.get('etag') } });
      assert.equal(inm.status, 304, p + ' 304');

      const gz = await rawGet(srv.base + p, { cookie: srv.cookie, 'accept-encoding': 'gzip' });
      assert.equal(gz.headers['content-encoding'], 'gzip');
      const gzBody = zlib.gunzipSync(gz.body);
      assert.ok(gzBody.length > 20);

      const refused = await rawGet(srv.base + p, { cookie: srv.cookie, 'accept-encoding': 'gzip;q=0' });
      assert.equal(refused.headers['content-encoding'], undefined);
      assert.ok(refused.body.length > 20);

      const br = await rawGet(srv.base + p, { cookie: srv.cookie, 'accept-encoding': 'br' });
      assert.equal(br.headers['content-encoding'], 'br');
      const brBody = zlib.brotliDecompressSync(br.body);
      assert.ok(brBody.length > 20);

      const times = [];
      for (let i = 0; i < 10; i++) {
        const t0 = Date.now();
        const r = await fetch(srv.base + p, { headers: srv.H });
        await r.arrayBuffer();
        const timing = r.headers.get('server-timing') || '';
        const m = timing.match(/dur=([0-9.]+)/);
        times.push(m ? Number(m[1]) : (Date.now() - t0));
      }
      times.sort((a, b) => a - b);
      warm[p] = { bytes: body.length, p50: times[4], p95: times[9], json };
    }

    const summary = warm['/api/swarm/summary'].json;
    assert.ok(summary.taskBoard.stats);
    assert.ok(Array.isArray(summary.taskBoard.inProgress));
    assert.ok(Array.isArray(summary.agents));
    assert.equal(summary.agents[0].account, undefined);
    assert.ok(summary.lastHeartbeat);
    assert.ok(summary.alertCounts);

    const detail = await (await fetch(srv.base + '/api/swarm/summary?detail=1', { headers: srv.H })).json();
    assert.equal(detail.detail, true);
    assert.ok(detail.brainStats);

    const cadence = warm['/api/swarm/cadence'].json;
    assert.equal(cadence.detail, false);
    assert.ok(cadence.rules && cadence.rules.method);

    const board = warm['/api/swarm/taskboard'].json;
    assert.ok(board.columns.inbox.items);
    assert.equal(board.columns.done.items[0].description, undefined);
    const fullBoard = await (await fetch(srv.base + '/api/swarm/taskboard?detail=1', { headers: srv.H })).json();
    assert.equal(fullBoard.detail, true);
    assert.ok(fullBoard.columns.done.items[0].description || fullBoard.columns.done.items[0].docPath);

    const ledger = warm['/api/swarm/flag-ledger'].json;
    assert.ok(ledger.latency);
    assert.equal(ledger.latency.budget.p50Ms, 300);
    assert.equal(ledger.latency.budget.p95Ms, 600);
    assert.equal(ledger.latency.alert, false);
    assert.ok(ledger.latency.endpoints.summary.samples >= 1);

    for (const [p, row] of Object.entries(warm)) {
      assert.ok(row.p50 < 300, p + ' warm p50 ' + row.p50);
      assert.ok(row.p95 < 600, p + ' warm p95 ' + row.p95);
    }

    const before = await (await fetch(srv.base + '/api/swarm/routine-health', { headers: srv.H })).json();
    const beforeAlpha = (before.agents || []).find(a => String(a.name).toLowerCase() === 'alpha');
    assert.ok(beforeAlpha, 'alpha present: ' + JSON.stringify((before.agents || []).map(a => a.name)));
    const beforeRun = ((beforeAlpha.routines || []).find(r => r.job === 'nightly sync') || {}).lastRunET;
    const now = Date.now();
    const put = await fetch(srv.base + '/api/brain/doc?path=' + encodeURIComponent('08 - QA-and-Monitoring/Heartbeats/Pool/alpha/' + stamp(now) + '-nightly-sync.md'), {
      method: 'PUT',
      headers: { cookie: srv.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ content: '---\njob: nightly-sync\nagent: alpha\nstatus: success\ntimestamp: ' + new Date(now).toISOString() + '\n---\n\nok\n' }),
    });
    assert.equal(put.status, 200, await put.text());
    const unused = await fetch(srv.base + '/api/brain/doc?path=' + encodeURIComponent('02 - Projects/Unused latency note.md'), {
      method: 'PUT',
      headers: { cookie: srv.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ content: '# unused\n' }),
    });
    assert.equal(unused.status, 200, await unused.text());
    let afterRun = beforeRun;
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      const after = await (await fetch(srv.base + '/api/swarm/routine-health', { headers: srv.H })).json();
      const alpha = (after.agents || []).find(a => String(a.name).toLowerCase() === 'alpha');
      assert.ok(alpha, 'alpha present after write');
      afterRun = ((alpha.routines || []).find(r => r.job === 'nightly sync') || {}).lastRunET;
      if (afterRun && afterRun !== beforeRun) break;
      await new Promise(r => setTimeout(r, 150));
    }
    assert.ok(afterRun, 'nightly sync still listed');
    assert.notEqual(afterRun, beforeRun, 'new heartbeat shows in routine-health within 60 s');

    const html = await (await fetch(srv.base + '/swarm', { headers: { cookie: srv.cookie } })).text();
    assert.match(html, /data-swarm-latency=/);
    assert.match(html, /swarm-latency\.js/);
  } finally {
    srv.stop();
  }
});

test('latency panel CSS uses theme tokens and meets WCAG AA on every pack', () => {
  const css = fs.readFileSync(path.join(ROOT, 'public', 'swarm-latency.css'), 'utf8');
  const noComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal((noComments.match(/#[0-9a-f]{3,8}\b|\brgba?\(|\bhsla?\(/gi) || []).length, 0);
  const { contrast } = require('../lib/contrast');
  const packs = fs.readdirSync(path.join(ROOT, 'themes'))
    .filter((d) => fs.existsSync(path.join(ROOT, 'themes', d, 'theme.json')))
    .map((d) => JSON.parse(fs.readFileSync(path.join(ROOT, 'themes', d, 'theme.json'), 'utf8')));
  const matrix = packs.find((p) => p.id === 'matrix');
  assert.ok(matrix, 'matrix pack');
  const pairs = [
    ['--oc-text', '--oc-bg-card'],
    ['--oc-text-heading', '--oc-bg-card'],
    ['--oc-text-muted', '--oc-bg-card'],
    ['--oc-warning-text', '--oc-bg-card'],
  ];
  for (const pack of packs) {
    const tokens = Object.assign({}, matrix.tokens, pack.tokens);
    for (const [fg, bg] of pairs) {
      const c = contrast(tokens[fg] || tokens['--oc-text'], tokens[bg]);
      assert.ok(c >= 4.5, pack.id + ' ' + fg + ' on ' + bg + ' is ' + c);
    }
  }
});

test('latency panel markup is present for theme and phone checks', { skip: !CHROME && 'Chrome is not installed', timeout: 60000 }, async () => {
  const puppeteer = require('puppeteer-core');
  const srv = await boot();
  const browser = await puppeteer.launch({ executablePath: CHROME, args: ['--no-sandbox', '--disable-gpu'] });
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 390, height: 844 });
    await page.setCookie({ name: srv.cookie.split('=')[0], value: srv.cookie.split('=').slice(1).join('='), url: srv.base });
    await page.goto(srv.base + '/swarm', { waitUntil: 'networkidle0', timeout: 30000 });
    await page.waitForSelector('#swarm-latency-root[data-ready="1"]', { timeout: 15000 });
    const box = await page.$eval('#swarm-latency-root', el => {
      const r = el.getBoundingClientRect();
      return { width: r.width, text: el.textContent };
    });
    assert.ok(box.width <= 390, 'panel wider than 390px: ' + box.width);
    assert.match(box.text, /Monitor speed/);
    assert.match(box.text, /p50/);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > 390 + 1);
    assert.equal(overflow, false);
  } finally {
    await browser.close();
    srv.stop();
  }
});
