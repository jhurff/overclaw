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
const CHROME = [
  '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/local/bin/google-chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find(p => fs.existsSync(p));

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
      ...process.env, PORT: String(port), BIND_HOST: '127.0.0.1', BRAIN_DB_PATH: dbPath, OVERCLAW_DATA_DIR: path.join(path.dirname(dbPath), 'data'),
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

    // Links: agent names open the agent page, rows open the document.
    const links = await page.evaluate(() => {
      const li = Array.from(document.querySelectorAll('#lf-root .lf-item'))
        .find(n => n.querySelector('.lf-agent').textContent === 'agent-a');
      return {
        agentHref: li.querySelector('a.lf-agent').getAttribute('href'),
        rowHref: li.dataset.href,
        targetHref: (li.querySelector('a.lf-target') || {}).href || '',
        rosterHref: document.querySelector('.agent-card[data-agent="agenta"] a.ac-name').getAttribute('href'),
      };
    });
    assert.equal(links.agentHref, '/agent?name=agent-a');
    assert.match(links.rowHref, /^\/brain\?path=05%20-%20Research%2F/);
    assert.ok(links.targetHref.includes('/brain?path='));
    assert.equal(links.rosterHref, '/agent?name=agent-a');

    // Reactor nodes are clickable: hovering one shows a pointer and a tooltip.
    const node = await page.evaluate(() => {
      const r = document.querySelector('#rx-root canvas.rx-canvas').getBoundingClientRect();
      const n = window.OCReactor._nodes().find(x => x.key === 'agenta' || x.key === 'agent-a');
      return n && { x: r.left + n.x, y: r.top + n.y };
    });
    assert.ok(node, 'agent-a node exists');
    await page.mouse.move(node.x, node.y);
    await page.waitForFunction(() => {
      const t = document.querySelector('#rx-root .rx-tip');
      return t && !t.hidden && /agent-a/.test(t.textContent);
    }, { timeout: 5000 });
    assert.equal(await page.evaluate(() => document.querySelector('#rx-root canvas.rx-canvas').style.cursor), 'pointer');

    // Time-range API and the timeline panel.
    assert.equal((await fetch(base + '/api/feed/range')).status, 401);
    const rng = await (await fetch(base + '/api/feed/range?from=' + (Date.now() - 3600e3), H)).json();
    assert.ok(rng.buckets.length > 0 && rng.total >= 3);
    assert.ok(rng.buckets.reduce((n, b) => n + b.total, 0) >= 3);
    const rb = await (await fetch(base + '/api/feed/range?agent=agent-b', H)).json();
    assert.ok(rb.events.length >= 1 && rb.events.every(e => e.agent === 'agent-b'));
    await page.waitForFunction(() => window.OCTimeline && window.OCTimeline._state().loaded && window.OCTimeline._state().total >= 3, { timeout: 20000 });
    await page.evaluate(() => window.OCTimeline.select(Date.now() - 3600e3, Date.now() + 1000));
    await page.waitForFunction(() => document.querySelectorAll('#rx-detail .tl-dlist li a.tl-dagent').length >= 3);
    const det = await page.evaluate(() => Array.from(document.querySelectorAll('#rx-detail .tl-dlist li')).map(li => ({
      agent: li.querySelector('a.tl-dagent').getAttribute('href'), href: li.dataset.href || '',
    })));
    assert.ok(det.some(d => d.agent === '/agent?name=agent-a'));
    assert.ok(det.some(d => d.href.startsWith('/brain?path=')));

    // Replay pushes history through the feed and the reactor; transport can skip; LIVE returns.
    await page.select('#rx-timeline select[aria-label="Replay speed"]', '300');
    const replayFrom = Date.now() - 10 * 60e3;
    const replayTo = Date.now() + 1000;
    await page.evaluate((a, b) => window.OCTimeline.replay(a, b), replayFrom, replayTo);
    await page.waitForFunction(() => /REPLAY|PAUSED/.test(document.querySelector('.lf-live').textContent)
      && /REPLAY/.test(document.querySelector('#rx-root .rx-state').textContent), { timeout: 5000 });
    await page.waitForFunction(() => window.OCReactor._debug().replayCount >= 1
      && document.querySelectorAll('#lf-root .lf-item').length >= 1, { timeout: 15000 });
    assert.ok(await page.$('#rx-timeline .tl-skip'));
    await page.waitForFunction(() => {
      const s = document.querySelector('#rx-root .rx-scrub');
      return s && !s.hidden && window.OCReactor._debug().scrub;
    }, { timeout: 5000 });
    await page.evaluate(() => window.OCTimeline.pause());
    const t0 = await page.evaluate(() => window.OCTimeline._state().t);
    await page.evaluate(() => window.OCTimeline.skip(-30e3));
    const tBack = await page.evaluate(() => window.OCTimeline._state().t);
    assert.ok(tBack <= t0 - 29e3, 'back 30s ' + t0 + ' -> ' + tBack);
    await page.evaluate(() => window.OCTimeline.skip(30e3));
    const tFwd = await page.evaluate(() => window.OCTimeline._state().t);
    assert.ok(tFwd >= tBack + 29e3, 'fwd 30s ' + tBack + ' -> ' + tFwd);

    // Scrubber: mouse grab pauses; live scrub seek streams crossed events onto the reactor.
    const mid = await page.evaluate(() => {
      const track = document.querySelector('#rx-root .rx-scrub-track');
      const r = track.getBoundingClientRect();
      return { x: r.left + r.width * 0.15, y: r.top + r.height / 2, a: window.OCTimeline._state().a, b: window.OCTimeline._state().b };
    });
    await page.mouse.move(mid.x, mid.y);
    await page.mouse.down();
    await page.mouse.up();
    const afterScrub = await page.evaluate(() => window.OCTimeline._state());
    assert.equal(afterScrub.playing, false, 'release scrub stays paused');
    assert.ok(afterScrub.t <= mid.a + (afterScrub.b - afterScrub.a) * 0.25, 'scrub moved playhead near start');

    // Seeded activity sits near "now" — scrub across the last minute so the reactor lights up.
    const scrubbed = await page.evaluate(() => {
      const st = window.OCTimeline._state();
      const before = window.OCReactor._debug().replayCount;
      window.OCTimeline.seek(st.b - 90e3, { pause: true, scrub: true });
      const midCount = window.OCReactor._debug().replayCount;
      window.OCTimeline.seek(st.b - 500, { pause: true, scrub: true });
      const after = window.OCReactor._debug().replayCount;
      return { before, midCount, after, playing: window.OCTimeline._state().playing, t: window.OCTimeline._state().t, b: st.b };
    });
    assert.equal(scrubbed.playing, false, 'scrub seek stays paused');
    assert.ok(scrubbed.after > scrubbed.midCount, 'forward scrub streams events onto the reactor');
    assert.ok(scrubbed.after >= 1, 'scrub left reactor activity to inspect');
    await page.click('#rx-root .rx-scrub-btn[aria-label="Play replay"]');
    await page.waitForFunction(() => window.OCTimeline._state().playing === true, { timeout: 3000 });

    await page.evaluate(() => window.OCTimeline.live());
    await page.waitForFunction(() => /LIVE/.test(document.querySelector('.lf-live').textContent)
      && !window.OCReactor._debug().replay && /LIVE/.test(document.querySelector('#rx-timeline .tl-mode').textContent), { timeout: 5000 });
    assert.equal(await page.evaluate(() => document.querySelector('#rx-root .rx-scrub').hidden), true);

    // Agent detail page: gated, shows tasks with document links.
    const lockedAgent = await fetch(base + '/agent?name=agent-a', { redirect: 'manual', headers: { accept: 'text/html' } });
    assert.equal(lockedAgent.status, 302);
    assert.match(lockedAgent.headers.get('location'), /^\/login\?next=%2Fagent/);
    const agentHtml = await (await fetch(base + '/agent?name=agent-a', H)).text();
    assert.match(agentHtml, /Demo task title/);
    assert.match(agentHtml, /\/brain\?path=03%20-%20Agents%2FCoordination%2FTasks%2FTASK-DEMO-1\.md/);
    assert.match(agentHtml, /Seed Note/);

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
    const actLinks = await page.evaluate(() => ({
      chip: document.querySelector('#feedBody a.ag-chip').getAttribute('href'),
      row: (document.querySelector('#feedBody tr[data-href]') || { dataset: {} }).dataset.href || '',
    }));
    assert.equal(actLinks.chip, '/agent?name=agent-b');
    assert.match(actLinks.row, /^\/brain\?path=/);
  } finally {
    if (browser) await browser.close();
    child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
