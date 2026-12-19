'use strict';
// Demo mode (DEMO_MODE=true): sample data only, read-only, nothing sensitive reachable.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isAllowed } = require('../lib/demoMode');

test('allowlist: only GET/HEAD on known pages and read APIs', () => {
  assert.equal(isAllowed('GET', '/swarm'), true);
  assert.equal(isAllowed('GET', '/api/brain/doc'), true);
  assert.equal(isAllowed('HEAD', '/task-board'), true);
  for (const [m, p] of [
    ['POST', '/api/brain/doc'], ['PUT', '/api/brain/doc'], ['DELETE', '/api/brain/doc'],
    ['POST', '/auth/login'], ['POST', '/login'], ['GET', '/mcp'], ['POST', '/mcp'],
    ['GET', '/mcp/sse'], ['GET', '/api/agent/tasks'], ['GET', '/config'],
    ['GET', '/api/network/detect'], ['GET', '/api/security/summary'],
    ['GET', '/api/security/swarm-posture'], ['GET', '/debug-agents-data'],
    ['GET', '/api/overclaw-versions'], ['GET', '/status'], ['GET', '/logs'], ['GET', '/debug'],
    ['GET', '/spend'], ['GET', '/api/spend'],
  ]) assert.equal(isAllowed(m, p), false, m + ' ' + p);
});

test('demo server: sample data, read-only, blocked routes closed', async (t) => {
  const port = 18000 + Math.floor(Math.random() * 1000);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-demo-test-'));
  const env = { ...process.env, DEMO_MODE: 'true', DEMO_TMP_DIR: tmp, PORT: String(port), BIND_HOST: '127.0.0.1' };
  for (const k of ['MCP_API_KEY', 'OVERCLAW_ADMIN_USER', 'OVERCLAW_ADMIN_PASS']) delete env[k];
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'index.js')], { env, stdio: 'ignore' });
  t.after(() => { child.kill(); fs.rmSync(tmp, { recursive: true, force: true }); });
  const base = 'http://127.0.0.1:' + port;
  for (let i = 0; ; i++) {
    try { if ((await fetch(base + '/healthz')).ok) break; } catch {}
    if (i > 100) throw new Error('demo server did not start');
    await new Promise(r => setTimeout(r, 100));
  }
  const get = (p, h) => fetch(base + p, { redirect: 'manual', headers: h });

  const page = await get('/swarm', { accept: 'text/html' });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Demo data: Harbor Supply Co\./);

  const stats = await (await get('/api/brain/stats')).json();
  assert.ok(stats.documents > 100);

  const summary = await (await get('/api/swarm/summary')).json();
  assert.deepEqual(summary.agents.map(a => a.nickname).sort(), ['Anchor', 'Beacon', 'Ledger', 'Marlin', 'Skipper']);

  // Writes are refused, with or without credentials.
  for (const [m, p] of [['PUT', '/api/brain/doc?path=x.md'], ['POST', '/api/vault/task'], ['POST', '/auth/login'], ['POST', '/mcp'], ['POST', '/api/agent/tasks/x/claim']]) {
    const r = await fetch(base + p, { method: m, headers: { 'content-type': 'application/json', authorization: 'Bearer anything' }, body: '{"content":"x"}' });
    assert.equal(r.status, 403, m + ' ' + p);
  }
  assert.equal((await get('/api/brain/doc?path=x.md')).status, 404);

  // Routes that run commands or expose host state do not exist here.
  for (const p of ['/mcp', '/config', '/api/network/detect', '/api/security/summary', '/api/security/swarm-posture',
    '/debug-agents-data', '/api/overclaw-versions', '/status', '/logs', '/debug', '/api/agent/tasks']) {
    assert.equal((await get(p, { authorization: 'Bearer anything' })).status, 404, p);
  }

  // /login and /logout just send visitors home; /logout must not end the shared session.
  assert.equal((await get('/logout')).status, 302);
  assert.equal((await get('/api/brain/stats')).status, 200);
});
