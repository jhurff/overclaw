'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const {
  extractJsonBlock,
  linearForecast,
  computeOverage,
  buildSpendPayload,
  stripPrivateStreams,
} = require('../lib/spend');
const { isAllowed } = require('../lib/demoMode');

function snap(date, streams) {
  return `---\ntype: spend-snapshot\nschema: overclaw-spend/1\ndate: ${date}\n---\n\n# Spend\n\n\`\`\`json\n${JSON.stringify({ schema: 'overclaw-spend/1', date, as_of: date + 'T03:45:00-05:00', source_agent: 'luther', currency: 'USD', streams })}\n\`\`\`\n`;
}

function storeFrom(docs) {
  return {
    listDir() {
      return Object.keys(docs).map((name) => ({ name, path: '08 - QA-and-Monitoring/Spend/' + name }));
    },
    getDoc(p) {
      const name = p.split('/').pop();
      return docs[name] ? { content: docs[name] } : null;
    },
  };
}

const gcp = {
  id: 'gcp', label: 'GCP (Here2Fish)', entity: 'here2fish', visibility: 'internal', kind: 'usd', status: 'partial',
  period: { type: 'month', start: '2026-12-01', end: '2026-12-31', basis: 'ET' },
  as_of: '2026-12-19T03:19:00-05:00', source_agent: 'peter',
  actual_latest: { date: '2026-12-18', amount_usd: 4.91, partial: true },
  mtd_usd: 82.02,
  budget: { amount_usd: 200, period: 'month', label: 'Here2Fish monthly $200', source: 'peter' },
  forecast: { month_end_usd: 141, method: 'reported', reported_usd: 141 },
};

test('fenced json extracts and bad json is reported', () => {
  assert.equal(extractJsonBlock('```json\n{"schema":"overclaw-spend/1"}\n```').ok, true);
  assert.equal(extractJsonBlock('```json\n{nope}\n```').ok, false);
  assert.equal(extractJsonBlock('no block').ok, false);
});

test('linear forecast GCP 82.02 through 12/18 is 141.26', () => {
  assert.equal(linearForecast(gcp), 141.26);
});

test('overage rules for budget, cap, and grok usage', () => {
  assert.equal(computeOverage(gcp, 141.26).status, 'ok');
  assert.equal(computeOverage({ ...gcp, forecast: { month_end_usd: 190 } }, 190).status, 'watch');
  const siggy = {
    id: 'siggy_api', kind: 'usd', status: 'ok', mtd_usd: 11.24,
    actual_latest: { date: '2026-12-18', amount_usd: 1.81 },
    caps: [{ amount_usd: 2, period: 'day' }, { amount_usd: 50, period: 'month' }],
  };
  assert.equal(computeOverage(siggy, 20).status, 'watch');
  assert.equal(computeOverage({ id: 'grok_bot_usage', kind: 'usage_pct', status: 'ok', usage: { weekly_used_pct: 91.6 } }, null).status, 'watch');
});

test('missing folder and bad snapshot never throw', () => {
  const empty = buildSpendPayload({ listDir() { return []; }, getDoc() { return null; } }, {}, new Date('2026-12-19T15:00:00Z'));
  assert.equal(empty.status, 200);
  assert.equal(empty.body.ok, false);
  const bad = buildSpendPayload(storeFrom({ '2026-12-19.md': '```json\n{bad\n```' }), {}, new Date('2026-12-19T15:00:00Z'));
  assert.equal(bad.status, 200);
  assert.equal(bad.body.streams.length, 0);
});

test('carry forward, entity filter, and private strip', () => {
  const neon = { id: 'neon_gpt', label: 'Neon', entity: 'get_practical_tech', visibility: 'internal', kind: 'usd', status: 'ok', mtd_usd: 0.38, period: { start: '2026-12-01' }, actual_latest: { date: '2026-12-18', amount_usd: null }, budget: { amount_usd: null }, forecast: { month_end_usd: 0.64 } };
  const docs = {
    '2026-12-18.md': snap('2026-12-18', [gcp, neon]),
    '2026-12-19.md': snap('2026-12-19', [gcp]),
  };
  const all = buildSpendPayload(storeFrom(docs), { days: 30, entity: 'all' }, new Date('2026-12-19T15:00:00-05:00'));
  assert.equal(all.status, 200);
  const carried = all.body.streams.find((s) => s.id === 'neon_gpt');
  assert.equal(carried.carried_from, '2026-12-18');
  assert.equal(carried.visibility, 'jimmy_only');
  const filtered = buildSpendPayload(storeFrom(docs), { entity: 'here2fish' }, new Date('2026-12-19T15:00:00-05:00'));
  assert.ok(filtered.body.streams.every((s) => s.entity === 'here2fish'));
  const stripped = stripPrivateStreams(all.body);
  assert.equal(stripped.streams.some((s) => s.id === 'neon_gpt'), false);
  assert.equal(JSON.stringify(stripped).includes('0.38'), false);
  assert.equal(buildSpendPayload(storeFrom(docs), { days: 0 }).status, 400);
  assert.equal(buildSpendPayload(storeFrom(docs), { entity: 'nope' }).status, 400);
});

test('demo allowlist refuses spend routes', () => {
  assert.equal(isAllowed('GET', '/spend'), false);
  assert.equal(isAllowed('GET', '/api/spend'), false);
});

test('spend routes: 401 signed out, 200 signed in, demo refuses', async (t) => {
  const port = 19000 + Math.floor(Math.random() * 500);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-spend-'));
  const env = {
    ...process.env,
    PORT: String(port),
    BIND_HOST: '127.0.0.1',
    BRAIN_DB_PATH: path.join(tmp, 'brain.db'),
    OVERCLAW_ADMIN_USER: 'spend-admin',
    OVERCLAW_ADMIN_PASS: 'spend-admin-pass',
  };
  delete env.DEMO_MODE;
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'index.js')], { env, stdio: 'ignore' });
  t.after(() => { child.kill(); fs.rmSync(tmp, { recursive: true, force: true }); });
  const base = 'http://127.0.0.1:' + port;
  for (let i = 0; ; i++) {
    try { if ((await fetch(base + '/healthz')).ok) break; } catch {}
    if (i > 80) throw new Error('server did not start');
    await new Promise((r) => setTimeout(r, 100));
  }
  const anon = await fetch(base + '/api/spend', { redirect: 'manual' });
  assert.equal(anon.status, 401);
  const seeded = spawnSync(process.execPath, ['scripts/set-password.js', 'spend-admin'], {
    cwd: path.join(__dirname, '..'),
    input: 'spend-admin-pass\n',
    env: { ...process.env, BRAIN_DB_PATH: env.BRAIN_DB_PATH },
  });
  assert.equal(seeded.status, 0, String(seeded.stderr));
  const login = await fetch(base + '/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'spend-admin', password: 'spend-admin-pass' }),
    redirect: 'manual',
  });
  const cookie = login.headers.get('set-cookie');
  assert.ok(cookie, 'login sets a session cookie');
  const authed = await fetch(base + '/api/spend', { headers: { cookie } });
  assert.equal(authed.status, 200);
  assert.match(authed.headers.get('cache-control') || '', /no-store/);
  const page = await fetch(base + '/spend', { headers: { cookie } });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /AI and cloud spend/);
});

test('spend UI: theme series colors, entity labels, and escaping (Roger review fixes)', () => {
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'spend.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'spend.css'), 'utf8');
  const ejs = fs.readFileSync(path.join(__dirname, '..', 'views', 'spend.ejs'), 'utf8');
  assert.doesNotMatch(js, /colors\s*=\s*\[\s*'#/, 'chart colors are not hardcoded');
  assert.match(js, /getPropertyValue\('--spend-series-' \+ n\)/);
  assert.match(js, /oc-theme-applied/);
  for (const t of ['matrix', 'galactic', 'desert-camo', 'highland', 'steam-railway', 'neutral', 'usa']) {
    assert.match(css, new RegExp('html\\[data-theme="' + t + '"\\]'), t + ' defines series colors');
  }
  assert.match(ejs, /data-entity="get_practical_tech">Get Practical Tech \(Jimmy only\)</);
  assert.match(ejs, /id="spend-legend"/);
  assert.match(js, /esc\(entityName\(row\.entity\)\)/);
  assert.match(js, /stroke="' \+ color \+ '"/);
  const contrast = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'spend-chart-contrast.js')], { encoding: 'utf8' });
  assert.equal(contrast.status, 0, contrast.stdout + contrast.stderr);
});
