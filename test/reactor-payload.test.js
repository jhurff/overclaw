'use strict';

// Swarm Reactor: payload endpoint, details modal, 3D scene smoke test, and the agent page.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const BrainStore = require('../lib/BrainStore');
const { contrast, parseColor, composite, AA_TEXT } = require('../lib/contrast');

const ROOT = path.join(__dirname, '..');
const PASS = require('crypto').randomBytes(12).toString('hex');
const CHROME = ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/local/bin/google-chrome']
  .find(p => fs.existsSync(p));
const THEMES = ['neutral', 'matrix', 'usa', 'desert-camo', 'galactic', 'steam-railway', 'highland'];

// Built at run time so no real-looking secret sits in the source.
const SECRET_KEY = 'sk-' + 'Zy9x8W7v6U5t4S3r2Q1p0O9n8M7l';
const SECRET_PASS = 'correct' + 'horse' + 'battery';
const SECRET_BEARER = 'eyJhbGciOiJIUzI1NiJ9' + '.' + 'claimspart99' + '.' + 'sigpart77';
const SECRETS = [SECRET_KEY, SECRET_PASS, SECRET_BEARER];

const REGISTRY = [
  '# Agent Registry', '',
  '| Nickname | Agent | Type | Machine | Status | Role |',
  '|---|---|---|---|---|---|',
  '| agent-a | A | AI Agent | host-1 | Active | builder |',
  '| agent-b | B | AI Agent | host-1 | Active | reader |',
  '| agent-idle | C | AI Agent | host-2 | Active | idle one |',
  '| agent-quiet | D | AI Agent | host-2 | Active | never seen |',
  '',
].join('\n');

const BOARD = [
  '# Task Board', '', '## Inbox', '',
  '| Task ID | Title | Agent | Priority | Deadline | Created |', '|---|---|---|---|---|---|', '',
  '## In Progress', '',
  '| Task ID | Title | Agent | Started | Deadline |', '|---|---|---|---|---|',
  '| TASK-DEMO-1 | Demo task title | agent-a | 2026-01-01 | |', '',
  '## Blocked', '', '| Task ID | Title | Agent | Blocked Since | Reason |', '|---|---|---|---|---|', '',
  '## Done', '', '| Task ID | Title | Agent | Completed | Output |', '|---|---|---|---|---|', '',
].join('\n');

function seed(dbPath) {
  const s = new BrainStore(dbPath);
  s.putDoc('03 - Agents/Agent Registry.md', REGISTRY, { updatedBy: 'seed' });
  s.putDoc('03 - Agents/Coordination/Task Board.md', BOARD, { updatedBy: 'seed' });
  s.putDoc('05 - Research/Seed Note.md', '# Seed\n', { updatedBy: 'agent-a' });
  s.logActivity('agent-a', 'write', '05 - Research/Seed Note.md');
  s.logActivity('agent-b', 'read', '05 - Research/Seed Note.md');
  // agent-idle was last active three days ago: nothing in the last 24 hours.
  s.putDoc('05 - Research/Idle Note.md', '# Idle\n\nOld work.\n', { updatedBy: 'agent-idle' });
  s.logActivity('agent-idle', 'write', '05 - Research/Idle Note.md');
  const old = Date.now() - 3 * 24 * 3600e3;
  s.db.prepare('UPDATE document_versions SET saved_at = ? WHERE path = ?').run(old, '05 - Research/Idle Note.md');
  s.db.prepare("UPDATE brain_activity SET ts = ? WHERE agent = 'agent-idle'").run(old);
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-reactor-'));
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
    dir, dbPath, base, child, cookie, H: { headers: { cookie } },
    stop() { child.kill(); fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

test('payload endpoint is login gated, validates ids and never returns a secret', { timeout: 60000 }, async () => {
  const srv = await boot();
  try {
    const w = new BrainStore(srv.dbPath);
    w.putDoc('05 - Research/Leaky.md', '# Leaky\n\napi_key = ' + SECRET_KEY + '\npassword: ' + SECRET_PASS + '\nAuthorization: Bearer ' + SECRET_BEARER + '\n\nSafe line.', { updatedBy: 'agent-a' });
    w.putDoc('04 - Ops/API Keys.md', 'login ' + SECRET_PASS, { updatedBy: 'agent-a' });
    const ids = w.db.prepare('SELECT id, path FROM document_versions WHERE path IN (?, ?)').all('05 - Research/Leaky.md', '04 - Ops/API Keys.md');
    w.close();
    const leaky = ids.find(r => r.path === '05 - Research/Leaky.md').id;
    const keys = ids.find(r => r.path === '04 - Ops/API Keys.md').id;

    assert.equal((await fetch(srv.base + '/api/feed/payload?id=v' + leaky)).status, 401);
    for (const bad of ['', 'zzz', 'v', 'v99999999', "v1;drop", '../etc/passwd']) {
      const r = await fetch(srv.base + '/api/feed/payload?id=' + encodeURIComponent(bad), srv.H);
      assert.equal(r.status, 404, bad);
    }
    const r = await fetch(srv.base + '/api/feed/payload?id=v' + leaky, srv.H);
    assert.equal(r.status, 200);
    const raw = await r.text();
    for (const s of SECRETS) assert.ok(!raw.includes(s), 'secret leaked: ' + s.slice(0, 6));
    const body = JSON.parse(raw);
    assert.equal(body.path, '05 - Research/Leaky.md');
    assert.match(body.preview.text, /Safe line/);
    assert.ok(body.preview.redactions >= 3);
    const k = await (await fetch(srv.base + '/api/feed/payload?id=v' + keys, srv.H)).text();
    assert.ok(!k.includes(SECRET_PASS));
    assert.ok(JSON.parse(k).withheld);
  } finally { srv.stop(); }
});

test('agent page never renders blank: busy, idle, never seen and unknown agents', { timeout: 60000 }, async () => {
  const srv = await boot();
  try {
    const get = async (n) => {
      const r = await fetch(srv.base + '/agent?name=' + encodeURIComponent(n), srv.H);
      return { status: r.status, html: await r.text() };
    };
    const busy = await get('agent-a');
    assert.equal(busy.status, 200);
    assert.match(busy.html, /Brain activity, last 24 hours/);
    assert.ok(busy.html.includes('Seed Note'));

    const idle = await get('agent-idle');
    assert.equal(idle.status, 200);
    assert.match(idle.html, /Brain activity, last 7 days/);
    assert.match(idle.html, /Nothing in the last 24 hours/);
    assert.ok(idle.html.includes('Idle Note'));

    const quiet = await get('agent-quiet');
    assert.equal(quiet.status, 200);
    assert.match(quiet.html, /id="ad-empty-activity"/);
    assert.match(quiet.html, /href="\/swarm"/);
    assert.match(quiet.html, /href="\/agents"/);

    const unknown = await get('nobody-here');
    assert.equal(unknown.status, 200);
    assert.match(unknown.html, /id="ad-empty-activity"/);
    assert.ok(unknown.html.length > 2000);

    const noName = await fetch(srv.base + '/agent', { ...srv.H, redirect: 'manual' });
    assert.equal(noName.status, 302);
    assert.equal(noName.headers.get('location'), '/agents');
  } finally { srv.stop(); }
});

function ratioFor(fg, bg) {
  const f = parseColor(fg);
  const b = parseColor(bg);
  if (!f || !b) return null;
  return contrast(composite(f, b), b);
}

test('reactor 3D scene, packet details modal, redaction, focus trap and agent page in every theme', {
  timeout: 240000, skip: !CHROME && 'Chrome is not installed',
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
    page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
    const payloadBodies = [];
    page.on('response', async r => { if (r.url().includes('/api/feed/payload')) { try { payloadBodies.push(await r.text()); } catch (e) { /* page closed */ } } });
    await page.setCookie({ name: cName, value: cValue, url: srv.base });
    await page.setViewport({ width: 1280, height: 900 });
    await page.goto(srv.base + '/swarm', { waitUntil: 'domcontentloaded' });
    await waitFor(() => page.evaluate(() => !!(window.OCReactor && window.OCReactor._debug && window.OCPayload)), 20000, 'reactor');

    // 3D scene: a camera, a canvas that can be focused, and a view control.
    const dbg = await page.evaluate(() => window.OCReactor._debug());
    assert.ok(dbg.camera && typeof dbg.camera.yaw === 'number' && typeof dbg.camera.pitch === 'number');
    assert.equal(await page.$eval('.rx-canvas', c => c.tabIndex), 0);
    assert.ok(await page.$('.rx-ctl .rx-ctl-btn'));
    const yaw0 = await page.evaluate(() => window.OCReactor._debug().camera.yaw);
    await page.waitForFunction(y => Math.abs(window.OCReactor._debug().camera.yaw - y) > 0.01, { timeout: 8000 }, yaw0);

    // A leaky write, then wait for its package to land in the list.
    const w = new BrainStore(srv.dbPath);
    w.putDoc('05 - Research/Leaky Live.md', '# Leaky Live\n\nHello team.\n\napi_key = ' + SECRET_KEY + '\npassword: ' + SECRET_PASS + '\nAuthorization: Bearer ' + SECRET_BEARER + '\n\nSafe closing line.', { updatedBy: 'agent-a', changeNote: 'live' });
    w.logActivity('agent-a', 'write', '05 - Research/Leaky Live.md');
    w.close();
    const btnSel = '.rx-tray-btn';
    await waitFor(() => page.evaluate(() => [...document.querySelectorAll('.rx-tray-btn')].some(b => /leaky live/i.test(b.textContent))), 20000, 'package in list');

    // Keyboard route: focus the list button, press Enter.
    await page.evaluate(() => {
      const b = [...document.querySelectorAll('.rx-tray-btn')].find(x => /leaky live/i.test(x.textContent));
      b.focus();
    });
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => window.OCPayload.isOpen(), { timeout: 5000 });
    await waitFor(() => page.evaluate(() => /Safe closing line/.test(document.querySelector('.pl-modal').innerText)), 8000, 'payload text');

    const open = await page.evaluate(() => {
      const d = document.querySelector('.pl-modal');
      return {
        role: d.getAttribute('role'), modal: d.getAttribute('aria-modal'), labelled: !!document.getElementById(d.getAttribute('aria-labelledby')),
        text: d.innerText, paused: window.OCReactor._debug().paused,
        pathLink: [...d.querySelectorAll('a.pl-link')].map(a => a.getAttribute('href')),
        inertSiblings: [...document.body.children].filter(n => n.hasAttribute('inert')).length,
      };
    });
    assert.equal(open.role, 'dialog');
    assert.equal(open.modal, 'true');
    assert.ok(open.labelled);
    assert.equal(open.paused, true);
    assert.ok(open.inertSiblings > 0);
    assert.match(open.text, /agent-a/i);
    assert.match(open.text, /Leaky Live\.md/);
    assert.match(open.text, /Brain write/);
    assert.ok(open.pathLink.some(h => h.includes('/brain') && decodeURIComponent(h).includes('Leaky Live.md')), open.pathLink.join(','));
    for (const s of SECRETS) {
      assert.ok(!open.text.includes(s), 'secret in modal');
      assert.ok(payloadBodies.every(b => !b.includes(s)), 'secret on the wire');
    }
    assert.match(open.text, /\[redacted\]/);

    // Focus is trapped.
    for (let i = 0; i < 9; i++) {
      await page.keyboard.press('Tab');
      assert.equal(await page.evaluate(() => document.querySelector('.pl-modal').contains(document.activeElement)), true, 'tab ' + i);
    }
    await page.keyboard.down('Shift');
    for (let i = 0; i < 4; i++) {
      await page.keyboard.press('Tab');
      assert.equal(await page.evaluate(() => document.querySelector('.pl-modal').contains(document.activeElement)), true, 'shift-tab ' + i);
    }
    await page.keyboard.up('Shift');

    // Modal text meets WCAG AA against its own backgrounds in this theme.
    const sweep = async (label) => {
      const items = await page.evaluate(() => {
        const out = [];
        const eff = (el) => {
          for (let n = el; n; n = n.parentElement) {
            const c = getComputedStyle(n).backgroundColor;
            if (c && !/rgba?\(0, 0, 0, 0\)|transparent/.test(c)) return c;
          }
          return 'rgb(255, 255, 255)';
        };
        for (const el of document.querySelectorAll('.pl-modal, .pl-modal *')) {
          if (el.hidden || el.closest('[hidden]') || el.offsetParent === null) continue;
          const has = [...el.childNodes].some(n => n.nodeType === 3 && n.textContent.trim());
          if (!has) continue;
          out.push({ cls: el.className || el.tagName, fg: getComputedStyle(el).color, bg: eff(el), text: el.textContent.trim().slice(0, 24) });
        }
        return out;
      });
      assert.ok(items.length > 8);
      const bad = items.map(i => ({ ...i, r: ratioFor(i.fg, i.bg) })).filter(i => i.r == null || i.r + 1e-9 < AA_TEXT);
      assert.deepEqual(bad.map(b => `${label} ${b.cls} "${b.text}" ${b.r && b.r.toFixed(2)}`), []);
    };
    await sweep('neutral');

    // Escape closes, focus returns, the scene resumes.
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !window.OCPayload.isOpen(), { timeout: 3000 });
    const closed = await page.evaluate(() => ({
      paused: window.OCReactor._debug().paused, inert: document.querySelectorAll('[inert]').length,
      focusIsPackage: document.activeElement && document.activeElement.classList.contains('rx-tray-btn'),
    }));
    assert.equal(closed.paused, false);
    assert.equal(closed.inert, 0);
    assert.equal(closed.focusIsPackage, true);

    // Clicking a package on the canvas selects it (pause and details).
    await page.evaluate(() => window.OCReactor.select && window.OCReactor.pause());
    assert.equal(await page.evaluate(() => window.OCReactor._debug().paused), true);
    await page.evaluate(() => window.OCReactor.resume());
    assert.equal(await page.evaluate(() => window.OCReactor._debug().paused), false);
    await page.click(btnSel);
    await page.waitForFunction(() => window.OCPayload.isOpen(), { timeout: 5000 });
    await page.click('.pl-backdrop', { offset: { x: 4, y: 4 } });
    await page.waitForFunction(() => !window.OCPayload.isOpen(), { timeout: 3000 });

    // Every theme: modal contrast, and the agent page has real content.
    for (const t of THEMES) {
      await page.goto(srv.base + '/swarm?theme=' + t, { waitUntil: 'domcontentloaded' });
      await waitFor(() => page.evaluate(() => !!(window.OCReactor && window.OCReactor._debug && window.OCPayload)), 20000, 'reactor ' + t);
      await waitFor(() => page.evaluate(() => document.querySelectorAll('.rx-tray-btn').length > 0), 20000, 'list ' + t);
      await page.click('.rx-tray-btn');
      await page.waitForFunction(() => window.OCPayload.isOpen(), { timeout: 5000 });
      await new Promise(r => setTimeout(r, 400));
      await sweep(t);
      await page.keyboard.press('Escape');

      for (const name of ['agent-a', 'agent-idle', 'agent-quiet']) {
        const resp = await page.goto(srv.base + '/agent?name=' + name + '&theme=' + t, { waitUntil: 'networkidle2' });
        assert.equal(resp.status(), 200);
        const shape = await page.evaluate(() => {
          const m = document.querySelector('main') || document.body;
          const r = m.getBoundingClientRect();
          const h1 = document.querySelector('.ad-name');
          return { len: m.innerText.trim().length, h: r.height, name: h1 ? h1.getBoundingClientRect().height : 0, vis: h1 ? getComputedStyle(h1).visibility : '' };
        });
        assert.ok(shape.len > 80, `${t} ${name} text ${shape.len}`);
        assert.ok(shape.h > 200, `${t} ${name} height ${shape.h}`);
        assert.ok(shape.name > 10 && shape.vis === 'visible', `${t} ${name} heading`);
      }
    }

    function modalFit() {
      return page.evaluate(() => {
        const modal = document.querySelector('.pl-modal');
        const foot = document.querySelector('.pl-foot');
        const resume = foot && [...foot.querySelectorAll('button, a')].find(b => /Resume/i.test(b.textContent));
        const r = modal.getBoundingClientRect();
        const f = foot ? foot.getBoundingClientRect() : { top: 0, bottom: 0, height: 0 };
        const b = resume ? resume.getBoundingClientRect() : { top: 0, bottom: 0, height: 0, left: 0, right: 0 };
        const vw = window.innerWidth, vh = window.innerHeight;
        return {
          left: r.left, right: r.right, top: r.top, bottom: r.bottom, vw, vh,
          resume: { top: b.top, bottom: b.bottom, left: b.left, right: b.right, height: b.height },
          footBottom: f.bottom,
          resumeVisible: !!resume && b.height >= 32 && b.top >= 0 && b.bottom <= vh + 0.5 && b.left >= 0 && b.right <= vw + 0.5,
          modalFits: r.left >= 0 && r.right <= vw + 0.5 && r.top >= 0 && r.bottom <= vh + 0.5,
        };
      });
    }

    // Desktop: the action row stays on screen even when the payload is long.
    await page.setViewport({ width: 1280, height: 900 });
    await page.goto(srv.base + '/swarm', { waitUntil: 'domcontentloaded' });
    await waitFor(() => page.evaluate(() => document.querySelectorAll('.rx-tray-btn').length > 0), 20000, 'desktop list');
    await page.click('.rx-tray-btn');
    await page.waitForFunction(() => window.OCPayload.isOpen(), { timeout: 5000 });
    await new Promise(r => setTimeout(r, 400));
    const desk = await modalFit();
    assert.ok(desk.modalFits && desk.resumeVisible, 'desktop modal ' + JSON.stringify(desk));
    await page.keyboard.press('Escape');

    // Narrow screens: the package list and modal still fit, and Resume is not clipped.
    await page.setViewport({ width: 390, height: 800, isMobile: true });
    await page.goto(srv.base + '/swarm', { waitUntil: 'domcontentloaded' });
    await waitFor(() => page.evaluate(() => document.querySelectorAll('.rx-tray-btn').length > 0), 20000, 'mobile list');
    await page.click('.rx-tray-btn');
    await page.waitForFunction(() => window.OCPayload.isOpen(), { timeout: 5000 });
    await new Promise(r => setTimeout(r, 400));
    const fit = await modalFit();
    assert.ok(fit.modalFits && fit.resumeVisible, 'mobile modal ' + JSON.stringify(fit));
    // Focus trap still holds on a short screen, including the pinned Resume button.
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press('Tab');
      assert.equal(await page.evaluate(() => document.querySelector('.pl-modal').contains(document.activeElement)), true, 'mobile tab ' + i);
    }
    await page.keyboard.press('Escape');

    // Reduced motion: no auto rotation.
    await page.setViewport({ width: 1280, height: 900 });
    await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
    await page.goto(srv.base + '/swarm', { waitUntil: 'domcontentloaded' });
    await waitFor(() => page.evaluate(() => !!(window.OCReactor && window.OCReactor._debug)), 20000, 'reactor rm');
    const rm = await page.evaluate(() => window.OCReactor._debug());
    assert.equal(rm.reduced, true);
    const y1 = rm.camera.yaw;
    await new Promise(r => setTimeout(r, 1500));
    assert.equal(await page.evaluate(() => window.OCReactor._debug().camera.yaw), y1);

    assert.deepEqual(errors.filter(e => !/favicon/.test(e)), []);
  } finally {
    if (browser) await browser.close();
    srv.stop();
  }
});
