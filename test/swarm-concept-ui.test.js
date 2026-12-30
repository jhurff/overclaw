'use strict';

// Concept mode toggle + concept modal on /swarm.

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
  '| lex | Lex | AI Agent | host-1 | Active | builder |',
  '| bill | Bill | AI Agent | host-1 | Active | ops |',
  '',
].join('\n');

const BOARD = [
  '# Task Board', '', '## Inbox', '',
  '| Task ID | Title | Agent | Priority | Deadline | Created |', '|---|---|---|---|---|---|', '',
  '## In Progress', '',
  '| Task ID | Title | Agent | Started | Deadline |', '|---|---|---|---|---|',
  '| TASK-CX-1 | OverClaw concept mode | lex | 2026-01-01 | |',
  '| TASK-CX-2 | BJB claim outreach | bill | 2026-01-01 | |', '',
  '## Blocked', '', '| Task ID | Title | Agent | Blocked Since | Reason |', '|---|---|---|---|---|', '',
  '## Done', '', '| Task ID | Title | Agent | Completed | Output |', '|---|---|---|---|---|', '',
].join('\n');

function seed(dbPath) {
  const s = new BrainStore(dbPath);
  s.putDoc('03 - Agents/Agent Registry.md', REGISTRY, { updatedBy: 'seed' });
  s.putDoc('03 - Agents/Coordination/Task Board.md', BOARD, { updatedBy: 'seed' });
  s.putDoc(
    '03 - Agents/Coordination/Tasks/TASK-CX-1.md',
    '---\ntitle: OverClaw concept mode\nassigned_to: lex\n---\n\n# OverClaw concept mode\n',
    { updatedBy: 'lex' },
  );
  s.putDoc(
    '03 - Agents/Coordination/Tasks/TASK-CX-2.md',
    '---\ntitle: BJB claim outreach\nassigned_to: bill\n---\n\n# BJB claim outreach\n',
    { updatedBy: 'bill' },
  );
  s.putDoc('02 - Projects/BrightMove/Note.md', '# Note\nAEO\n', { updatedBy: 'lex' });
  s.close();
}

async function waitFor(fn, ms, label) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    await new Promise(r => setTimeout(r, 120));
  }
  throw new Error('timed out: ' + label + ' ' + (last && last.message ? last.message : ''));
}

async function boot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-cx-'));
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
  await waitFor(async () => (await fetch(base + '/status')).status === 200, 30000, 'server');
  const cookie = await waitFor(async () => {
    const r = await fetch(base + '/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'test-admin', password: PASS }),
    });
    return r.ok ? (r.headers.get('set-cookie') || '').split(';')[0] : null;
  }, 10000, 'login');
  return {
    dir, base, child, cookie,
    stop() { child.kill(); fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

test('concept mode toggle puts concepts on the ring and opens the detail modal', {
  timeout: 90000, skip: !CHROME && 'Chrome is not installed',
}, async () => {
  const puppeteer = require('puppeteer-core');
  const srv = await boot();
  let browser;
  try {
    browser = await puppeteer.launch({
      executablePath: CHROME, headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
    });
    const [cName, cValue] = srv.cookie.split('=');
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push('pageerror: ' + e.message));
    await page.setCookie({ name: cName, value: cValue, url: srv.base });
    await page.setViewport({ width: 1280, height: 900 });
    await page.evaluateOnNewDocument(() => { try { localStorage.setItem('oc-reactor-mode', 'agents'); } catch (e) { /* ignore */ } });
    await page.goto(srv.base + '/swarm', { waitUntil: 'domcontentloaded' });
    await waitFor(() => page.evaluate(() => !!(window.OCReactor && window.OCConcepts && window.OCConceptModal)), 20000, 'reactor');

    assert.equal(await page.evaluate(() => window.OCReactor.mode()), 'agents');
    assert.ok(await page.$('.rx-mode button[aria-pressed="true"]'));

    await page.click('.rx-mode button:nth-child(2)');
    await waitFor(() => page.evaluate(() => window.OCReactor.mode() === 'concepts'), 5000, 'mode concepts');
    const dbg = await page.evaluate(() => window.OCReactor._debug());
    assert.equal(dbg.mode, 'concepts');
    assert.ok(dbg.concepts >= 2, 'expected concept bags, got ' + dbg.concepts);
    assert.ok(dbg.nodes >= 2, 'expected concept nodes, got ' + dbg.nodes);

    const keys = await page.evaluate(() => window.OCReactor._nodes().map(n => n.key));
    assert.ok(keys.includes('overclaw') || keys.includes('boatjobboard') || keys.includes('brightmove'), keys.join(','));

    // Empty 5s feed polls must not wipe/rebuild the ring (that reset every node to angle 0).
    // The ring continuously rotates by design. Freeze that animation so only a
    // change caused by the empty poll can affect this comparison.
    await page.evaluate(() => window.OCReactor.pause());
    const { before, after } = await page.evaluate(() => {
      const read = () => window.OCReactor._nodes().map(n => ({ key: n.key, x: n.x, y: n.y }));
      const before = read();
      const snap = window.OCFeed.snapshot();
      window.dispatchEvent(new CustomEvent('oc-feed', {
        detail: { events: [], stats: snap.stats, initial: false, serverTime: Date.now() },
      }));
      return { before, after: read() };
    });
    const redrawn = await page.evaluate(() => new Promise(resolve => {
      requestAnimationFrame(() => requestAnimationFrame(() => {
        resolve(window.OCReactor._nodes().map(n => ({ key: n.key, x: n.x, y: n.y })));
      }));
    }));
    assert.deepEqual(redrawn.map(n => n.key), before.map(n => n.key));
    redrawn.forEach((n, i) => {
      assert.ok(Math.hypot(n.x - before[i].x, n.y - before[i].y) < 0.5, 'node moved after empty poll: ' + n.key);
    });
    await page.evaluate(() => window.OCReactor.resume());
    assert.deepEqual(after.map(n => n.key), before.map(n => n.key));
    after.forEach((n, i) => {
      assert.ok(Math.hypot(n.x - before[i].x, n.y - before[i].y) < 0.5, 'node moved on empty poll: ' + n.key);
    });

    await page.evaluate(() => {
      const n = window.OCReactor._nodes().find(x => x.key === 'overclaw') || window.OCReactor._nodes()[0];
      // Drive the same path the canvas click uses.
      const bag = n && n.key;
      window.OCReactor.setMode('concepts');
      const btn = document.querySelector('.rx-mode button:nth-child(2)');
      // Open via the public modal with a synthetic bag from live nodes.
      const nodes = window.OCReactor._nodes();
      const hit = nodes.find(x => x.key === 'overclaw') || nodes[0];
      const evs = (window.OCFeed.snapshot().events || []).filter(e => (e.concept || (window.OCConcepts.forEvent(e).id)) === hit.key);
      const agents = {};
      evs.forEach(e => { if (e.agent) agents[e.agent] = (agents[e.agent] || 0) + 1; });
      window.OCConceptModal.open({
        id: hit.key, label: hit.name, count: evs.length,
        agents: Object.keys(agents).map(k => ({ key: k, count: agents[k] })),
        events: evs.slice(0, 20),
      }, { opener: btn });
      return bag;
    });
    await page.waitForFunction(() => !!document.querySelector('.cx-modal') && !document.querySelector('.cx-backdrop[hidden]'), { timeout: 5000 });
    const modal = await page.evaluate(() => {
      const d = document.querySelector('.cx-modal');
      return { role: d.getAttribute('role'), text: d.innerText, agents: document.querySelectorAll('.cx-agent').length };
    });
    assert.equal(modal.role, 'dialog');
    assert.ok(modal.agents >= 1, 'agents listed');
    assert.match(modal.text, /agent|lex|bill/i);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => {
      const b = document.querySelector('.cx-backdrop');
      return !b || b.hidden;
    }, { timeout: 3000 });

    assert.deepEqual(errors.filter(e => !/favicon/.test(e)), []);
  } finally {
    if (browser) await browser.close();
    srv.stop();
  }
});
