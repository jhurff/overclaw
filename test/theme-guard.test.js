'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const { ThemeStore } = require('../lib/themePacks');
const registerThemeRoutes = require('../lib/themeRoutes');
const { createThemeAudit, actorFromRequest, auditFileFor } = require('../lib/themeAudit');

const QUIET = { log() {}, warn() {} };

function tempStore() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-theme-guard-'));
  const store = new ThemeStore({
    builtinDir: path.join(__dirname, '..', 'themes'),
    userDir: path.join(root, 'themes'),
    settingsPath: path.join(root, 'ui-settings.json'),
  });
  return { root, store };
}

/** Mount the routes behind a fake gate. `who` picks the caller for each request via x-test-who. */
async function serve(store, opts = {}) {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    const who = req.headers['x-test-who'] || 'anon';
    if (who === 'admin') { req.authUser = { username: 'jimmy', role: 'admin' }; req.authVia = 'session'; }
    else if (who === 'editor') { req.authUser = { username: 'ed', role: 'editor' }; req.authVia = 'session'; }
    else if (who === 'bearer') { req.authVia = 'bearer'; }
    next();
  });
  registerThemeRoutes(app, store, { logger: QUIET, ...opts });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const call = (who, method, url, body) => fetch(base + url, {
    method,
    headers: { 'Content-Type': 'application/json', 'x-test-who': who },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { call, close: () => server.close() };
}

test('only an admin session can change the saved default; everyone else gets 403 and nothing changes', async () => {
  const { store } = tempStore();
  store.setActive('highland');
  const s = await serve(store);
  try {
    for (const who of ['anon', 'editor', 'bearer']) {
      for (const [method, url, body] of [
        ['POST', '/api/themes/active', { id: 'matrix' }],
        ['POST', '/api/themes/reset', {}],
        ['DELETE', '/api/themes/highland', undefined],
      ]) {
        const r = await s.call(who, method, url, body);
        assert.equal(r.status, 403, who + ' ' + method + ' ' + url);
        const j = await r.json();
        assert.equal(j.error, 'Forbidden');
        assert.match(j.reason, /admin/);
      }
      assert.equal(store.savedId(), 'highland', who + ' must not change the default');
    }
    const ok = await s.call('admin', 'POST', '/api/themes/active', { id: 'usa' });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).id, 'usa');
    assert.equal(store.savedId(), 'usa');
  } finally { s.close(); }
});

test('reads stay open and per-browser previews are not writes', async () => {
  const { store } = tempStore();
  const s = await serve(store);
  try {
    assert.equal((await s.call('anon', 'GET', '/api/themes/active')).status, 200);
    assert.equal((await s.call('anon', 'GET', '/api/themes')).status, 200);
    assert.equal((await s.call('anon', 'GET', '/api/themes/usa')).status, 200);
  } finally { s.close(); }
});

test('every attempt is audited with the actor, the previous and the new default', async () => {
  const { root, store } = tempStore();
  store.setActive('highland');
  const s = await serve(store);
  try {
    await s.call('editor', 'POST', '/api/themes/active', { id: 'matrix' });
    await s.call('bearer', 'POST', '/api/themes/reset', {});
    await s.call('admin', 'POST', '/api/themes/active', { id: 'usa' });
    await s.call('admin', 'POST', '/api/themes/active', { id: 'usa' });
    await s.call('admin', 'POST', '/api/themes/active', { id: 'no-such-theme' });
    await s.call('admin', 'POST', '/api/themes/reset', {});

    const entries = await (await s.call('admin', 'GET', '/api/theme-audit')).json();
    assert.equal(entries.saved, 'matrix');
    const e = entries.entries;
    assert.equal(e.length, 6);
    assert.deepEqual([e[0].outcome, e[0].actor.user, e[0].actor.role, e[0].actor.via], ['denied', 'ed', 'editor', 'session']);
    assert.deepEqual([e[1].outcome, e[1].actor.user, e[1].actor.role, e[1].actor.via], ['denied', 'api-key', 'agent', 'bearer']);
    assert.deepEqual([e[2].outcome, e[2].action, e[2].from, e[2].to, e[2].changed, e[2].actor.user], ['ok', 'set-default', 'highland', 'usa', true, 'jimmy']);
    assert.deepEqual([e[3].outcome, e[3].changed, e[3].from, e[3].to], ['ok', false, 'usa', 'usa']);
    assert.equal(e[4].outcome, 'error');
    assert.deepEqual([e[5].action, e[5].from, e[5].to, e[5].changed], ['reset-default', 'usa', 'matrix', true]);
    for (const x of e) assert.match(x.at, /^\d{4}-\d{2}-\d{2}T/);

    // Persisted as JSON Lines next to the settings file, owner-only.
    const file = auditFileFor(path.join(root, 'ui-settings.json'));
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
    assert.equal(lines.length, 6);
    assert.doesNotThrow(() => lines.forEach(l => JSON.parse(l)));
    assert.equal(fs.statSync(file).mode & 0o077, 0);
  } finally { s.close(); }
});

test('deleting the active user pack is audited as a default change', async () => {
  const { store } = tempStore();
  store.importJson({ id: 'harbor', name: 'Harbor', tokens: { '--oc-bg': '#001122', '--oc-text': '#ffffff', '--oc-accent': '#66ccff', '--oc-bg-card': '#112233', '--oc-border': '#334455', '--oc-theme-color': '#001122' } });
  store.setActive('harbor');
  const s = await serve(store);
  try {
    assert.equal((await s.call('admin', 'DELETE', '/api/themes/harbor')).status, 200);
    const j = await (await s.call('admin', 'GET', '/api/theme-audit')).json();
    const last = j.entries[j.entries.length - 1];
    assert.deepEqual([last.action, last.from, last.to, last.changed], ['remove-theme', 'harbor', 'matrix', true]);
  } finally { s.close(); }
});

test('an audit write failure never blocks the change', async () => {
  const { root, store } = tempStore();
  // Make the audit path a directory so appendFileSync fails.
  const file = auditFileFor(path.join(root, 'ui-settings.json'));
  fs.mkdirSync(file, { recursive: true });
  const warns = [];
  const s = await serve(store, { logger: { log() {}, warn: (m) => warns.push(m) } });
  try {
    const r = await s.call('admin', 'POST', '/api/themes/active', { id: 'usa' });
    assert.equal(r.status, 200);
    assert.equal(store.savedId(), 'usa');
    assert.ok(warns.some(w => /could not write/.test(w)));
  } finally { s.close(); }
});

test('guard: false keeps the old open behavior for embedders and tests', async () => {
  const { store } = tempStore();
  const s = await serve(store, { guard: false });
  try {
    assert.equal((await s.call('anon', 'POST', '/api/themes/active', { id: 'usa' })).status, 200);
  } finally { s.close(); }
});

test('actorFromRequest records safe fields only and honors forwarding only from loopback', () => {
  const req = {
    authUser: { username: 'jimmy', role: 'admin' }, authVia: 'session',
    socket: { remoteAddress: '127.0.0.1' },
    headers: { cookie: 'brain_session=secret', authorization: 'Bearer secret', 'x-forwarded-for': '100.64.0.9, 10.0.0.1', 'user-agent': 'UA\nline', 'tailscale-user-login': 'j@example.com' },
  };
  const a = actorFromRequest(req);
  assert.equal(a.user, 'jimmy');
  assert.equal(a.forwardedFor, '100.64.0.9');
  assert.equal(a.tailscaleUser, 'j@example.com');
  assert.equal(a.userAgent, 'UA line');
  assert.ok(!JSON.stringify(a).includes('secret'));
  const spoof = actorFromRequest({ ...req, socket: { remoteAddress: '203.0.113.5' } });
  assert.equal(spoof.forwardedFor, undefined);
  assert.equal(spoof.tailscaleUser, undefined);
});

test('the audit file rotates past 1 MiB and tail skips torn lines', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-theme-audit-'));
  const file = path.join(root, 'theme-audit.jsonl');
  const audit = createThemeAudit({ file, logger: QUIET });
  fs.writeFileSync(file, 'x'.repeat(1024 * 1024 + 10));
  audit.record({ action: 'set-default', outcome: 'ok' });
  assert.ok(fs.existsSync(file + '.1'));
  fs.appendFileSync(file, '{"torn":\n');
  audit.record({ action: 'reset-default', outcome: 'ok' });
  const t = audit.tail(10);
  assert.deepEqual(t.map(x => x.action), ['set-default', 'reset-default']);
});
