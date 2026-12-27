'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { slug, ArchiveStore } = require('../lib/archive');

const ROOT = path.join(__dirname, '..');

test('archive slug trims dashes without a backtracking regex', () => {
  assert.equal(slug('  My Folder!! '), 'my-folder');
  assert.equal(slug('--a--b--'), 'a-b');
  assert.equal(slug('-'.repeat(50000) + 'x'), 'x');
  assert.equal(slug('!!!'), 'archive');
  assert.equal(slug('abcdefgh-ijk', 9), 'abcdefgh');
});

test('archive paths stay inside the agent folder', () => {
  const store = Object.create(ArchiveStore.prototype);
  store.cfg = { root: fs.mkdtempSync(path.join(os.tmpdir(), 'oc-arch-root-')) };
  assert.equal(store.agentDir('alpha'), path.join(path.resolve(store.cfg.root), 'alpha'));
  for (const bad of ['..', '../x', '/etc', 'Alpha', '', 'a/b']) {
    assert.throws(() => store.agentDir(bad), /bad agent/);
  }
  assert.throws(() => store.uploadDir('alpha', '../../x'), /bad upload id/);
});

test('dashboard rate limit never counts agent-key callers', { timeout: 60000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-rl-'));
  const key = crypto.randomBytes(16).toString('hex');
  const port = 20000 + Math.floor(Math.random() * 20000);
  const base = 'http://127.0.0.1:' + port;
  const child = spawn(process.execPath, ['index.js'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(port), BIND_HOST: '127.0.0.1', BRAIN_DB_PATH: path.join(dir, 'brain.db'),
      OVERCLAW_DATA_DIR: path.join(dir, 'data'), VAULT_PATH: path.join(dir, 'vault'), OPENCLAW_API_TOKEN: '',
      OPENCLAW_GATEWAY_URL: '', OVERCLAW_ADMIN_USER: '', OVERCLAW_ADMIN_PASS: '', MCP_API_KEY: key,
    },
    stdio: 'ignore',
  });
  const post = (headers) => fetch(base + '/api/gap/record', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: '{}',
  }).then(r => r.status);
  try {
    const end = Date.now() + 20000;
    while (Date.now() < end) {
      try { if ((await fetch(base + '/status')).ok) break; } catch {}
      await new Promise(r => setTimeout(r, 150));
    }
    for (let i = 0; i < 130; i++) assert.equal(await post({ Authorization: 'Bearer ' + key, 'X-Agent-Name': 'alpha' }), 400);
    const anon = [];
    for (let i = 0; i < 121; i++) anon.push(await post({}));
    assert.equal(anon.filter(s => s === 400).length, 120);
    assert.equal(anon[120], 429);
    assert.equal(await post({ Authorization: 'Bearer ' + key, 'X-Agent-Name': 'alpha' }), 400);
  } finally {
    child.kill();
  }
});
