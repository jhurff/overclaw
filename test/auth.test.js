'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { classify, safeNext, loginPath, sanitizeThemeId, LoginLimiter, isWriteMethod, canWrite, isBcryptHash, parseHashText, seedViewerFromEnv } = require('../lib/auth');

const ROOT = path.join(__dirname, '..');

function req(method, p) { return { method, path: p }; }

test('classify: pages and dashboard APIs are gated, agent routes keep their own auth', () => {
  for (const p of ['/swarm', '/activity', '/api/feed', '/api/swarm/summary', '/api/swarm/taskboard', '/api/swarm/heartbeats', '/api/overclaw-config', '/task-board', '/config', '/api/vault/task-board', '/version', '/settings/themes', '/spend', '/api/spend'])
    assert.equal(classify(req('GET', p)), 'gated', p);
  for (const p of ['/login', '/status', '/healthz', '/api/version', '/auth/login', '/logout'])
    assert.equal(classify(req('GET', p)), 'public', p);
  for (const p of ['/mcp', '/mcp/sse', '/api/brain/doc', '/api/agent/tasks'])
    assert.equal(classify(req('GET', p)), 'self', p);
  assert.equal(classify(req('POST', '/api/alerts/close-by-job')), 'self');
  assert.equal(classify(req('POST', '/api/gap/record')), 'legacy');
  assert.equal(classify(req('POST', '/api/vault/task-board/assign')), 'legacy');
  assert.equal(classify(req('GET', '/api/vault/notifications/agent-a')), 'legacy');
  assert.equal(classify(req('GET', '/api/gap/record')), 'gated');
  assert.equal(classify(req('POST', '/api/themes/active')), 'gated');
  assert.equal(classify(req('GET', '/api/themes/active')), 'public');
});

test('safeNext only allows same-site paths', () => {
  assert.equal(safeNext('/activity?agent=agent-a'), '/activity?agent=agent-a');
  assert.equal(safeNext('//evil.example/x'), '/swarm');
  assert.equal(safeNext('https://evil.example'), '/swarm');
  assert.equal(safeNext('/\\evil.example'), '/swarm');
  assert.equal(safeNext('/login?next=/x'), '/swarm');
  assert.equal(safeNext(''), '/swarm');
});

const knownTheme = (id) => id === 'galactic' || id === 'desert-camo' || id === 'matrix';

test('sanitizeThemeId only allows known pack ids', () => {
  assert.equal(sanitizeThemeId('galactic', knownTheme), 'galactic');
  assert.equal(sanitizeThemeId('Desert-Camo', knownTheme), 'desert-camo');
  assert.equal(sanitizeThemeId('not-a-pack', knownTheme), '');
  assert.equal(sanitizeThemeId('javascript:alert(1)', knownTheme), '');
  assert.equal(sanitizeThemeId('//evil.example', knownTheme), '');
  assert.equal(sanitizeThemeId('../matrix', knownTheme), '');
  assert.equal(sanitizeThemeId('matrix%0d%0a', knownTheme), '');
  assert.equal(sanitizeThemeId('x'.repeat(41), knownTheme), '');
});

test('safeNext keeps a valid theme query and drops an unsafe one', () => {
  assert.equal(safeNext('/swarm?theme=galactic', knownTheme), '/swarm?theme=galactic');
  assert.equal(safeNext('/swarm?foo=1&theme=desert-camo', knownTheme), '/swarm?foo=1&theme=desert-camo');
  assert.equal(safeNext('/swarm?theme=not-a-pack', knownTheme), '/swarm');
  assert.equal(safeNext('/swarm?theme=javascript:alert(1)', knownTheme), '/swarm');
  assert.equal(safeNext('/activity?agent=agent-a&theme=//evil.example', knownTheme), '/activity?agent=agent-a');
  assert.equal(safeNext('/swarm?theme=galactic%0d%0aSet-Cookie:x', knownTheme), '/swarm');
});

test('loginPath preserves theme on the interstitial and in next', () => {
  assert.equal(
    loginPath('/swarm?theme=galactic', null, null, knownTheme),
    '/login?next=%2Fswarm%3Ftheme%3Dgalactic&theme=galactic',
  );
  assert.equal(
    loginPath('/swarm', 'desert-camo', null, knownTheme),
    '/login?next=%2Fswarm%3Ftheme%3Ddesert-camo&theme=desert-camo',
  );
  assert.equal(loginPath('/swarm', null, null, knownTheme), '/login?next=%2Fswarm');
  assert.equal(loginPath('/swarm?theme=not-a-pack', 'not-a-pack', null, knownTheme), '/login?next=%2Fswarm');
  assert.equal(loginPath('https://evil.example', 'galactic', null, knownTheme), '/login?next=%2Fswarm%3Ftheme%3Dgalactic&theme=galactic');
  const failed = loginPath('/swarm?theme=galactic', null, { error: 'Invalid username or password' }, knownTheme);
  assert.match(failed, /^\/login\?/);
  assert.match(failed, /theme=galactic/);
  assert.match(failed, /next=%2Fswarm%3Ftheme%3Dgalactic/);
  assert.doesNotMatch(failed, /evil/);
});


test('LoginLimiter blocks after max failures and resets after the window', () => {
  let t = 0;
  const l = new LoginLimiter({ max: 3, windowMs: 1000, now: () => t });
  const keys = ['ip:1', 'user:a'];
  for (let i = 0; i < 3; i++) { assert.equal(l.retryAfterSec(keys), 0); l.fail(keys); }
  assert.ok(l.retryAfterSec(keys) > 0);
  assert.ok(l.retryAfterSec(['user:a']) > 0, 'username key also blocks other IPs');
  t = 1001;
  assert.equal(l.retryAfterSec(keys), 0);
});

function start(dbPath, port, extra = {}) {
  const child = spawn(process.execPath, ['index.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(port), BIND_HOST: '127.0.0.1', BRAIN_DB_PATH: dbPath, OVERCLAW_DATA_DIR: path.join(path.dirname(dbPath), 'data'),
      VAULT_PATH: path.join(path.dirname(dbPath), 'vault'), OPENCLAW_API_TOKEN: '', OPENCLAW_GATEWAY_URL: '',
      OVERCLAW_ADMIN_USER: '', OVERCLAW_ADMIN_PASS: '', ...extra,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', d => { log += d; });
  child.stderr.on('data', d => { log += d; });
  child.log = () => log.slice(-1500);
  return child;
}

async function up(base, child) {
  const end = Date.now() + 20000;
  while (Date.now() < end) {
    if (child.exitCode != null) throw new Error('server exited\n' + child.log());
    try { if ((await fetch(base + '/status')).ok) return; } catch {}
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error('server did not start\n' + child.log());
}

test('login gate: fails closed, set-password CLI, sessions, agent key, rate limit, logout', { timeout: 90000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-auth-'));
  const dbPath = path.join(dir, 'brain.db');
  const key = crypto.randomBytes(16).toString('hex');
  const pass = crypto.randomBytes(12).toString('hex');
  const port = 20000 + Math.floor(Math.random() * 20000);
  const base = 'http://127.0.0.1:' + port;
  const child = start(dbPath, port, { MCP_API_KEY: key });
  const st = async (u, o = {}) => fetch(base + u, { redirect: 'manual', ...o });
  try {
    await up(base, child);

    // No user yet: everything gated stays locked and the login page says so.
    const locked = await st('/swarm', { headers: { accept: 'text/html' } });
    assert.equal(locked.status, 302);
    assert.equal(locked.headers.get('location'), '/login?next=%2Fswarm');

    const preview = await st('/swarm?theme=galactic', { headers: { accept: 'text/html' } });
    assert.equal(preview.status, 302);
    assert.equal(preview.headers.get('location'), '/login?next=%2Fswarm%3Ftheme%3Dgalactic&theme=galactic');
    const loginPreview = await fetch(base + preview.headers.get('location'));
    assert.equal(loginPreview.status, 200);
    const loginHtml = await loginPreview.text();
    assert.match(loginHtml, /var serverId = "galactic"/);
    assert.match(loginHtml, /name="theme-color"[^>]*content="#05060A"/);
    assert.match(loginHtml, /name="next" value="\/swarm\?theme=galactic"/);

    const badTheme = await st('/swarm?theme=javascript:alert(1)', { headers: { accept: 'text/html' } });
    assert.equal(badTheme.status, 302);
    assert.equal(badTheme.headers.get('location'), '/login?next=%2Fswarm');
    const unknownTheme = await st('/swarm?theme=not-a-pack', { headers: { accept: 'text/html' } });
    assert.equal(unknownTheme.status, 302);
    const unknownLoc = unknownTheme.headers.get('location');
    assert.match(unknownLoc, /^\/login\?/);
    assert.doesNotMatch(unknownLoc, /javascript|https?:|\/\//);
    const unknownHtml = await (await fetch(base + unknownLoc)).text();
    assert.doesNotMatch(unknownHtml, /var serverId = "not-a-pack"/);
    assert.equal((await st('/api/feed')).status, 401);
    assert.match(await (await fetch(base + '/login')).text(), /isn't configured yet/);
    const early = await st('/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'agent-a', password: 'x' }) });
    assert.equal(early.status, 503);
    assert.equal((await st('/healthz')).status, 200);
    assert.equal((await st('/api/version')).status, 200);

    // CLI: rejects short passwords, then writes only a hash.
    const env = { ...process.env, BRAIN_DB_PATH: dbPath };
    const bad = spawnSync(process.execPath, ['scripts/set-password.js', 'agent-a'], { cwd: ROOT, input: 'short\n', env });
    assert.equal(bad.status, 1);
    const ok = spawnSync(process.execPath, ['scripts/set-password.js', 'agent-a'], { cwd: ROOT, input: pass + '\n', env });
    assert.equal(ok.status, 0, String(ok.stderr));
    assert.doesNotMatch(String(ok.stdout) + String(ok.stderr), new RegExp(pass));
    const BrainStore = require('../lib/BrainStore');
    const s = new BrainStore(dbPath);
    const row = s.getUserByUsername('agent-a');
    s.close();
    assert.match(row.password_hash, /^\$2[aby]\$12\$/);

    // Agent bearer key still works on agent routes and on dashboard APIs.
    const H = { headers: { Authorization: 'Bearer ' + key, 'X-Agent-Name': 'agent-b' } };
    assert.equal((await st('/api/brain/stats', H)).status, 200);
    assert.equal((await st('/mcp', H)).status, 200);
    assert.equal((await st('/api/feed', H)).status, 200);
    assert.equal((await st('/api/brain/stats')).status, 401);
    assert.equal((await st('/mcp')).status, 401);
    assert.equal((await st('/api/feed', { headers: { Authorization: 'Bearer wrong' } })).status, 401);

    // Form login redirects back to the requested page and sets a hardened cookie.
    const form = await st('/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ username: 'agent-a', password: pass, next: '/activity?agent=agent-b' }).toString(),
    });
    assert.equal(form.status, 303);
    assert.equal(form.headers.get('location'), '/activity?agent=agent-b');
    const sc = form.headers.get('set-cookie');
    assert.match(sc, /HttpOnly/); assert.match(sc, /SameSite=Lax/); assert.doesNotMatch(sc, /Secure/);
    const cookie = sc.split(';')[0];
    assert.equal((await st('/swarm', { headers: { cookie } })).status, 200);
    assert.equal((await st('/api/feed', { headers: { cookie } })).status, 200);
    assert.equal((await st('/login', { headers: { cookie } })).status, 302);

    // HTTPS via a loopback proxy gets the Secure flag.
    const viaProxy = await st('/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-Proto': 'https' },
      body: JSON.stringify({ username: 'agent-a', password: pass }),
    });
    assert.match(viaProxy.headers.get('set-cookie'), /Secure/);

    // Open redirects are refused.
    const evil = await st('/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ username: 'agent-a', password: pass, next: '//evil.example' }).toString(),
    });
    assert.equal(evil.headers.get('location'), '/swarm');

    // Logout ends the session.
    const out = await st('/logout', { headers: { cookie } });
    assert.equal(out.status, 303);
    assert.equal((await st('/api/feed', { headers: { cookie } })).status, 401);

    // Rate limit: repeated failures get 429, even with the right password afterwards.
    const codes = [];
    for (let i = 0; i < 9; i++) {
      codes.push((await st('/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'agent-a', password: 'nope' + i }) })).status);
    }
    assert.deepEqual(codes.slice(0, 8), [401, 401, 401, 401, 401, 401, 401, 401]);
    assert.equal(codes[8], 429);
    const blocked = await st('/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'agent-a', password: pass }) });
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get('retry-after')) > 0);

    // --delete removes the login and the app is locked again.
    const del = spawnSync(process.execPath, ['scripts/set-password.js', '--delete', 'agent-a'], { cwd: ROOT, env });
    assert.equal(del.status, 0);
    assert.match(await (await fetch(base + '/login')).text(), /isn't configured yet/);
  } finally {
    child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('write helpers and bcrypt hash parsing', () => {
  assert.equal(isWriteMethod('POST'), true);
  assert.equal(isWriteMethod('put'), true);
  assert.equal(isWriteMethod('PATCH'), true);
  assert.equal(isWriteMethod('DELETE'), true);
  assert.equal(isWriteMethod('GET'), false);
  assert.equal(isWriteMethod('HEAD'), false);
  assert.equal(isWriteMethod('OPTIONS'), false);
  assert.equal(canWrite('admin'), true);
  assert.equal(canWrite('editor'), true);
  assert.equal(canWrite('viewer'), false);
  assert.equal(canWrite(''), false);
  assert.equal(canWrite(undefined), false);
  assert.equal(isBcryptHash('$2b$12$' + 'a'.repeat(53)), true);
  assert.equal(isBcryptHash('password-not-a-hash'), false);
  assert.equal(isBcryptHash('$2b$12$short'), false);
  assert.equal(parseHashText("# comment\nOVERCLAW_VIEWER_PASSWORD_HASH='$2b$12$" + 'a'.repeat(53) + "'\n"), '$2b$12$' + 'a'.repeat(53));
  assert.equal(parseHashText('$2a$10$' + 'b'.repeat(53)), '$2a$10$' + 'b'.repeat(53));
});

test('seedViewerFromEnv creates a viewer from a hash, never from a password, and leaves an existing user alone', () => {
  const bcrypt = require('bcrypt');
  const BrainStore = require('../lib/BrainStore');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-viewer-seed-'));
  const store = new BrainStore(path.join(dir, 'brain.db'));
  try {
    const pass = crypto.randomBytes(16).toString('hex');
    const hash = bcrypt.hashSync(pass, 10);
    assert.equal(seedViewerFromEnv(store, {}).reason, 'unset');
    assert.equal(seedViewerFromEnv(store, { OVERCLAW_VIEWER_USER: 'x', OVERCLAW_VIEWER_PASSWORD_HASH: 'not-a-hash' }).reason, 'bad-username');
    assert.equal(seedViewerFromEnv(store, { OVERCLAW_VIEWER_USER: 'qa-viewer', OVERCLAW_VIEWER_PASSWORD_HASH: pass }).reason, 'bad-hash');
    assert.equal(store.getUserByUsername('qa-viewer'), undefined);
    const created = seedViewerFromEnv(store, { OVERCLAW_VIEWER_USER: 'qa-viewer', OVERCLAW_VIEWER_PASSWORD_HASH: hash });
    assert.deepEqual(created, { ok: true, reason: 'created' });
    const row = store.getUserByUsername('qa-viewer');
    assert.equal(row.role, 'viewer');
    assert.equal(row.password_hash, hash);
    const again = seedViewerFromEnv(store, { OVERCLAW_VIEWER_USER: 'qa-viewer', OVERCLAW_VIEWER_PASSWORD_HASH: '$2b$10$' + 'c'.repeat(53) });
    assert.deepEqual(again, { ok: true, reason: 'exists' });
    assert.equal(store.getUserByUsername('qa-viewer').password_hash, hash);

    const file = path.join(dir, 'viewer.hash');
    const other = bcrypt.hashSync(crypto.randomBytes(16).toString('hex'), 10);
    fs.writeFileSync(file, 'OVERCLAW_VIEWER_PASSWORD_HASH="' + other + '"\n', { mode: 0o600 });
    const fromFile = seedViewerFromEnv(store, { OVERCLAW_VIEWER_USER: 'qa-viewer-2', OVERCLAW_VIEWER_PASSWORD_HASH_FILE: file });
    assert.deepEqual(fromFile, { ok: true, reason: 'created' });
    assert.equal(store.getUserByUsername('qa-viewer-2').role, 'viewer');
    assert.equal(store.getUserByUsername('qa-viewer-2').password_hash, other);
    assert.equal(seedViewerFromEnv(store, { OVERCLAW_VIEWER_USER: 'qa-viewer-3', OVERCLAW_VIEWER_PASSWORD_HASH_FILE: path.join(dir, 'missing') }).reason, 'hash-file');
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('viewer login can read pages and APIs, is denied on writes, and can still preview a theme', { timeout: 60000 }, async () => {
  const bcrypt = require('bcrypt');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-viewer-http-'));
  const dbPath = path.join(dir, 'brain.db');
  const viewerPass = crypto.randomBytes(16).toString('hex');
  const adminPass = crypto.randomBytes(16).toString('hex');
  const hash = bcrypt.hashSync(viewerPass, 10);
  const hashFile = path.join(dir, 'viewer.hash');
  fs.writeFileSync(hashFile, hash + '\n', { mode: 0o600 });
  const port = 20000 + Math.floor(Math.random() * 20000);
  const base = 'http://127.0.0.1:' + port;
  const child = start(dbPath, port, {
    OVERCLAW_VIEWER_USER: 'qa-viewer',
    OVERCLAW_VIEWER_PASSWORD_HASH_FILE: hashFile,
    OVERCLAW_ADMIN_USER: 'qa-admin',
    OVERCLAW_ADMIN_PASS: adminPass,
  });
  const st = async (u, o = {}) => fetch(base + u, { redirect: 'manual', ...o });
  try {
    await up(base, child);
    // Wait for the async admin seed as well as the sync viewer seed.
    const end = Date.now() + 15000;
    let login;
    while (Date.now() < end) {
      login = await st('/auth/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'qa-viewer', password: viewerPass }),
      });
      if (login.status === 200) break;
      await new Promise(r => setTimeout(r, 150));
    }
    assert.equal(login.status, 200, child.log());
    const body = await login.json();
    assert.equal(body.role, 'viewer');
    assert.equal(body.username, 'qa-viewer');
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const H = { headers: { cookie } };

    assert.equal((await st('/swarm', H)).status, 200);
    assert.equal((await st('/api/feed', H)).status, 200);
    assert.equal((await st('/api/feed/payload?id=v1', H)).status, 404);
    assert.equal((await st('/agent?name=agent-a', H)).status, 200);
    assert.equal((await st('/api/themes', H)).status, 200);
    const before = await (await fetch(base + '/api/themes/active')).json();

    const preview = await st('/swarm?theme=usa', H);
    assert.equal(preview.status, 200);
    const html = await preview.text();
    assert.match(html, /var serverId = "usa"/);
    assert.doesNotMatch(html, /This login is read-only/);

    const deny = async (method, url, extra = {}) => {
      const r = await st(url, { method, headers: { cookie, 'Content-Type': 'application/json', ...(extra.headers || {}) }, body: extra.body || JSON.stringify({ id: 'matrix' }) });
      assert.equal(r.status, 403, method + ' ' + url);
      const j = await r.json();
      assert.equal(j.error, 'Forbidden');
      assert.equal(j.reason, 'This login is read-only');
      return j;
    };
    await deny('POST', '/api/themes/active');
    await deny('POST', '/api/themes/reset');
    await deny('POST', '/api/themes/import', { body: JSON.stringify({ pack: { id: 'x' } }) });
    await deny('DELETE', '/api/themes/desert-camo');
    await deny('POST', '/api/overclaw-config', { body: JSON.stringify({}) });
    await deny('POST', '/api/vault/task-board/assign', { body: JSON.stringify({}) });
    await deny('PUT', '/api/projects/1', { body: JSON.stringify({}) });
    await deny('PATCH', '/api/overclaw-config', { body: JSON.stringify({}) });

    const after = await (await fetch(base + '/api/themes/active')).json();
    assert.equal(after.id, before.id);

    // Logout still works (public POST/GET).
    const out = await st('/logout', H);
    assert.equal(out.status, 303);
    assert.equal((await st('/api/feed', H)).status, 401);

    // Log back in, then confirm an admin can still write the same route.
    const again = await st('/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'qa-viewer', password: viewerPass }),
    });
    assert.equal(again.status, 200);

    let adminLogin;
    const aEnd = Date.now() + 15000;
    while (Date.now() < aEnd) {
      adminLogin = await st('/auth/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'qa-admin', password: adminPass }),
      });
      if (adminLogin.status === 200) break;
      await new Promise(r => setTimeout(r, 150));
    }
    assert.equal(adminLogin.status, 200, child.log());
    const adminCookie = adminLogin.headers.get('set-cookie').split(';')[0];
    const write = await st('/api/themes/active', {
      method: 'POST',
      headers: { cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'desert-camo' }),
    });
    assert.equal(write.status, 200, await write.text());
    const set = await (await fetch(base + '/api/themes/active')).json();
    assert.equal(set.id, 'desert-camo');
    // Put the default back so this test does not leak a changed preference into other assertions on this server.
    const reset = await st('/api/themes/active', {
      method: 'POST',
      headers: { cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: before.id }),
    });
    assert.equal(reset.status, 200);

    // Every change to the saved default is on record with who made it.
    const trail = await (await st('/api/theme-audit', { headers: { cookie: adminCookie } })).json();
    const ok = trail.entries.filter(e => e.outcome === 'ok' && e.action === 'set-default');
    assert.ok(ok.length >= 2, JSON.stringify(trail));
    assert.equal(ok[ok.length - 2].to, 'desert-camo');
    assert.equal(ok[ok.length - 2].actor.user, 'qa-admin');
    assert.equal(ok[ok.length - 2].actor.role, 'admin');
    assert.equal(ok[ok.length - 2].actor.via, 'session');
    assert.equal(ok[ok.length - 1].to, before.id);
    // A signed-out caller cannot read it.
    assert.equal((await st('/api/theme-audit')).status, 401);
  } finally {
    child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('viewer Brain reads work; viewer PUT, DELETE, move and restore are 403; editor and bearer writes succeed', { timeout: 60000 }, async () => {
  const bcrypt = require('bcrypt');
  const BrainStore = require('../lib/BrainStore');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-brain-write-'));
  const dbPath = path.join(dir, 'brain.db');
  const viewerPass = crypto.randomBytes(12).toString('hex');
  const editorPass = crypto.randomBytes(12).toString('hex');
  const adminPass = crypto.randomBytes(12).toString('hex');
  const key = crypto.randomBytes(16).toString('hex');
  const hashFile = path.join(dir, 'viewer.hash');
  fs.writeFileSync(hashFile, bcrypt.hashSync(viewerPass, 10) + '\n', { mode: 0o600 });
  const port = 20000 + Math.floor(Math.random() * 20000);
  const base = 'http://127.0.0.1:' + port;
  const child = start(dbPath, port, {
    MCP_API_KEY: key,
    OVERCLAW_VIEWER_USER: 'qa-viewer',
    OVERCLAW_VIEWER_PASSWORD_HASH_FILE: hashFile,
    OVERCLAW_ADMIN_USER: 'qa-admin',
    OVERCLAW_ADMIN_PASS: adminPass,
  });
  const st = async (u, o = {}) => fetch(base + u, { redirect: 'manual', ...o });
  try {
    await up(base, child);
    const store = new BrainStore(dbPath);
    store.createUser({ id: 'editor-1', username: 'qa-editor', passwordHash: bcrypt.hashSync(editorPass, 10), role: 'editor' });
    store.putDoc('03 - Agents/Coordination/Flag Ledger.md', '# Flag Ledger\n', { updatedBy: 'seed' });
    if (store.close) store.close();

    const login = async (username, password) => {
      const end = Date.now() + 15000;
      let res;
      while (Date.now() < end) {
        res = await st('/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password }) });
        if (res.status === 200) return res;
        await new Promise(r => setTimeout(r, 150));
      }
      throw new Error('login failed for ' + username + ' ' + (res && res.status) + '\n' + child.log());
    };
    const viewerCookie = (await login('qa-viewer', viewerPass)).headers.get('set-cookie').split(';')[0];
    const editorCookie = (await login('qa-editor', editorPass)).headers.get('set-cookie').split(';')[0];
    const doc = '/api/brain/doc?path=' + encodeURIComponent('03 - Agents/Coordination/Flag Ledger.md');

    const read = await st(doc, { headers: { cookie: viewerCookie } });
    assert.equal(read.status, 200, await read.text());

    const deny = async (method, url, body) => {
      const r = await st(url, { method, headers: { cookie: viewerCookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
      assert.equal(r.status, 403, method + ' ' + url + ' ' + await r.text());
    };
    await deny('PUT', doc, { content: '| Id | Outcome | Reason | By |\n| 1 | false | viewer | viewer |\n' });
    await deny('DELETE', doc);
    await deny('POST', '/api/brain/move', { from: '03 - Agents/Coordination/Flag Ledger.md', to: '03 - Agents/Coordination/Flag Ledger moved.md' });
    await deny('POST', '/api/brain/restore', { path: '03 - Agents/Coordination/Flag Ledger.md', version: 1 });

    const editorPut = await st(doc, {
      method: 'PUT',
      headers: { cookie: editorCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: '# Flag Ledger\n\nedited by editor\n' }),
    });
    assert.equal(editorPut.status, 200, await editorPut.text());

    const bearerPut = await st(doc, {
      method: 'PUT',
      headers: { Authorization: 'Bearer ' + key, 'X-Agent-Name': 'luther', 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: '# Flag Ledger\n\nedited by agent\n' }),
    });
    assert.equal(bearerPut.status, 200, await bearerPut.text());

    const still = await st(doc, { headers: { cookie: viewerCookie } });
    assert.equal(still.status, 200);
    assert.match((await still.json()).content, /edited by agent/);
  } finally {
    child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
