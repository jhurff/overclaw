'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const BrainStore = require('../lib/BrainStore');

const ROOT = path.join(__dirname, '..');
const PASS = require('crypto').randomBytes(12).toString('hex');
const CHROME = ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/local/bin/google-chrome']
  .find(p => fs.existsSync(p));

const REGISTRY = [
  '# Agent Registry', '',
  '| Nickname | Agent | Type | Machine | Status | Role |',
  '|---|---|---|---|---|---|',
  '| agent-a | A | AI Agent | host-1 | Active | builder |',
  '| agent-b | B | AI Agent | host-1 | Active | reader |',
  '| agent-c | C | AI Agent | host-2 | Active | idle one |',
  '',
].join('\n');

const BOARD = [
  '# Task Board', '',
  '## Inbox', '',
  '| Task ID | Title | Agent | Priority | Deadline | Created |',
  '|---|---|---|---|---|---|', '',
  '## In Progress', '',
  '| Task ID | Title | Agent | Started | Deadline |',
  '|---|---|---|---|---|',
  '| TASK-DEMO-1 | Demo task title | agent-a | 2026-01-01 | |', '',
  '## Blocked', '',
  '| Task ID | Title | Agent | Blocked Since | Reason |',
  '|---|---|---|---|---|', '',
  '## Done', '',
  '| Task ID | Title | Agent | Completed | Output |',
  '|---|---|---|---|---|', '',
].join('\n');

function seed(dbPath) {
  const s = new BrainStore(dbPath);
  s.putDoc('03 - Agents/Agent Registry.md', REGISTRY, { updatedBy: 'seed' });
  s.putDoc('03 - Agents/Coordination/Task Board.md', BOARD, { updatedBy: 'seed' });
  s.putDoc('05 - Research/Seed Note.md', '# Seed\n', { updatedBy: 'agent-a' });
  s.logActivity('agent-a', 'write', '05 - Research/Seed Note.md');
  s.logActivity('agent-b', 'read', '05 - Research/Seed Note.md');
  s.close();
}

async function waitFor(fn, ms, label) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error('timed out: ' + label + ' ' + (last && last.message ? last.message : ''));
}

test('live feed panel, polling and roster status', { timeout: 120000, skip: !CHROME && 'Chrome is not installed' }, async () => {
  const puppeteer = require('puppeteer-core');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-feed-ui-'));
  const dbPath = path.join(dir, 'brain.db');
  seed(dbPath);
  const port = 20000 + Math.floor(Math.random() * 20000);
  const base = 'http://127.0.0.1:' + port;
  const child = spawn(process.execPath, ['index.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(port), BIND_HOST: '127.0.0.1', BRAIN_DB_PATH: dbPath,
      VAULT_PATH: path.join(dir, 'vault'), OPENCLAW_API_TOKEN: '', OPENCLAW_GATEWAY_URL: '',
      OVERCLAW_ADMIN_USER: 'test-admin', OVERCLAW_ADMIN_PASS: PASS, MCP_API_KEY: '',
    },
    stdio: 'ignore',
  });
  let browser;
  try {
    await waitFor(async () => (await fetch(base + '/status')).status === 200, 30000, 'server');
    assert.equal((await fetch(base + '/api/feed')).status, 401);
    const cookie = await waitFor(async () => {
      const r = await fetch(base + '/auth/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'test-admin', password: PASS }),
      });
      return r.ok ? (r.headers.get('set-cookie') || '').split(';')[0] : null;
    }, 10000, 'login');
    const H = { headers: { cookie } };
    const [cName, cValue] = cookie.split('=');

    const feed = await (await fetch(base + '/api/feed?limit=50', H)).json();
    assert.ok(Array.isArray(feed.events) && feed.events.length >= 2);
    assert.equal(typeof feed.serverTime, 'number');
    assert.ok(feed.stats.events15m >= 2);
    assert.equal(typeof feed.stats.opsToday, 'number');
    const future = await (await fetch(base + '/api/feed?since=' + (Date.now() + 60000), H)).json();
    assert.equal(future.events.length, 0);
    assert.equal((await fetch(base + '/api/swarm/summary', H)).status, 200);

    browser = await puppeteer.launch({
      executablePath: CHROME, headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
    });
    const page = await browser.newPage();
    await page.setCookie({ name: cName, value: cValue, url: base });
    await page.evaluateOnNewDocument(() => { try { localStorage.removeItem('oc-feed-chips'); } catch (e) {} });
    await page.setViewport({ width: 1280, height: 900 });
    await page.goto(base + '/swarm', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#lf-root .lf-item');

    // Reads are hidden by default; the seed write is shown with the badge layout.
    const first = await page.evaluate(() => {
      const li = document.querySelector('#lf-root .lf-item');
      return {
        agent: li.querySelector('.lf-agent').textContent,
        verb: li.querySelector('.lf-verb').textContent,
        target: li.querySelector('.lf-target').textContent,
        hasR2: !!li.querySelector('.lf-r2'),
        live: document.querySelector('.lf-live').textContent,
        readRows: Array.from(document.querySelectorAll('.lf-verb')).filter(n => n.textContent === 'read').length,
      };
    });
    assert.equal(first.agent, 'agent-a');
    assert.equal(first.verb, 'write');
    assert.equal(first.hasR2, true);
    assert.match(first.live, /LIVE/);
    assert.equal(first.readRows, 0);

    // The Reads chip reveals the raw read.
    await page.evaluate(() => {
      Array.from(document.querySelectorAll('.lf-chip')).find(b => b.textContent.startsWith('Reads')).click();
    });
    await page.waitForFunction(() => Array.from(document.querySelectorAll('.lf-verb')).some(n => n.textContent === 'read'));

    // Roster: a claimed task or recent brain activity means Working, otherwise Idle.
    await page.waitForSelector('.agent-card[data-agent="agentc"] .lf-state');
    await page.waitForFunction(() => {
      const s = k => (document.querySelector('.agent-card[data-agent="' + k + '"] .lf-state') || {}).textContent;
      return s('agenta') === 'Working' && s('agentb') === 'Working';
    });
    const roster = await page.evaluate(() => {
      const card = k => document.querySelector('.agent-card[data-agent="' + k + '"]');
      return {
        a: card('agenta').querySelector('.ac-live').textContent,
        b: card('agentb').querySelector('.ac-live').textContent,
        c: card('agentc').querySelector('.lf-state').textContent,
        cLine: card('agentc').querySelector('.ac-live').textContent,
      };
    });
    assert.match(roster.a, /Demo task title/);
    assert.match(roster.b, /read/);
    assert.equal(roster.c, 'Idle');
    assert.match(roster.cLine, /No recent activity/);

    // The reactor hero is drawn and knows the roster.
    await page.waitForFunction(() => window.OCReactor && window.OCReactor._debug().nodes >= 3);
    const rx0 = await page.evaluate(() => Object.assign(window.OCReactor._debug(), {
      canvas: !!document.querySelector('#rx-root canvas.rx-canvas'),
      count: document.querySelector('#rx-root .rx-count').textContent,
    }));
    assert.equal(rx0.canvas, true);
    assert.equal(rx0.running, true);

    // A new event shows up within one poll or two, at the top.
    const store = new BrainStore(dbPath);
    store.putDoc('05 - Research/Fresh Note.md', '# Fresh\n', { updatedBy: 'agent-c' });
    store.logActivity('agent-c', 'write', '05 - Research/Fresh Note.md');
    store.close();
    await page.waitForFunction(() => {
      const li = document.querySelector('#lf-root .lf-item');
      return li && li.querySelector('.lf-target').textContent.toUpperCase() === 'FRESH NOTE';
    }, { timeout: 12000 });
    const dupes = await page.evaluate(() => {
      const ids = Array.from(document.querySelectorAll('.lf-item')).map(n => n.dataset.id);
      return ids.length - new Set(ids).size;
    });
    assert.equal(dupes, 0);
    // ...and the reactor takes it in: a packet flies from agent-c into the core.
    await page.waitForFunction((before) => window.OCReactor._debug().processed > before
      && /agent-c/.test(document.querySelector('#rx-root .rx-tk-agent').textContent), { timeout: 12000 }, rx0.processed);
    await page.waitForFunction(() => {
      const c = document.querySelector('.agent-card[data-agent="agentc"] .lf-state');
      return c && c.textContent === 'Working';
    }, { timeout: 12000 });

    // /activity honors ?agent=
    await page.goto(base + '/activity?agent=agent-b', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.querySelectorAll('#feedBody tr').length > 0 && !document.querySelector('#feedBody .feed-empty'));
    const rows = await page.evaluate(() => ({
      selected: document.getElementById('agentFilter').value,
      agents: Array.from(document.querySelectorAll('#feedBody .ag-chip')).map(n => n.textContent.trim()),
    }));
    assert.equal(rows.selected, 'agent-b');
    assert.ok(rows.agents.length >= 1);
    assert.ok(rows.agents.every(t => t.includes('agent-b')));
  } finally {
    if (browser) await browser.close();
    child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
