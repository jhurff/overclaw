'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const C = require('../lib/archiveClient');
const { makeStore, appWith } = require('./helpers/archive-fixtures');

const FAKE_GH = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
const FAKE_AWS = 'AKIA' + 'ABCDEFGHIJKLMNOP';

function folderWith(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-archive-src-'));
  const root = path.join(dir, 'proj');
  for (const [rel, body] of Object.entries(files)) {
    const p = path.join(root, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
  }
  return root;
}

test('secret scan: file names', () => {
  const rules = (p) => C.scanName(p).map(f => f.rule);
  assert.deepEqual(rules('app/.env'), ['name:dotenv']);
  assert.deepEqual(rules('app/.env.example'), []);
  assert.deepEqual(rules('home/.ssh/id_ed25519'), ['name:private-key-file', 'name:ssh-dir']);
  assert.deepEqual(rules('home/.ssh/id_ed25519.pub'), []);
  assert.ok(rules('k/server.pem').includes('name:key-material'));
  assert.ok(rules('gcp/my-service-account.json').includes('name:service-account-json'));
  assert.ok(rules('x/.npmrc').includes('name:netrc-npmrc-pgpass'));
  assert.ok(rules('x/.ocb-token').includes('name:token-file'));
  assert.deepEqual(rules('src/index.js'), []);
});

test('secret scan: content patterns report rule and line, never the value', () => {
  const f = C.scanText('a.txt', `hello\nconst t = "${FAKE_GH}";\nkey ${FAKE_AWS}\n-----BEGIN OPENSSH PRIVATE KEY-----\nok`);
  assert.deepEqual(f.map(x => [x.rule, x.line]), [['github-token', 2], ['aws-access-key-id', 3], ['private-key-block', 4]]);
  assert.ok(!JSON.stringify(f).includes(FAKE_GH));
  assert.deepEqual(C.scanText('b.md', 'password: see the vault\nAPI docs mention api_key fields'), []);
  assert.deepEqual(C.scanText('c.ini', 'aws_secret_access_key = "' + 'fakeFAKEfake' + '0000000000000000"').map(x => x.rule), ['generic-secret-assignment']);
});

test('secret scan: builtin walk skips binaries and finds names + contents', async () => {
  const root = folderWith({ 'src/a.js': `x = "${FAKE_GH}"`, '.env': 'A=1', 'img.bin': Buffer.from([0, 1, 2, 3]), 'ok.txt': 'fine' });
  const r = await C.builtinScan(root);
  assert.deepEqual(r.findings.map(f => f.rule + ' ' + f.file).sort(), ['github-token src/a.js', 'name:dotenv .env']);
});

test('manifest: relative paths, sizes and per-file sha256; symlinks recorded, not followed', async () => {
  const root = folderWith({ 'a/b.txt': 'hello', 'c.txt': 'x' });
  fs.symlinkSync('/etc/hostname', path.join(root, 'link'));
  const m = await C.buildManifest(root, { sourceHost: 'h' });
  assert.equal(m.root, 'proj');
  const byPath = Object.fromEntries(m.files.map(f => [f.path, f]));
  assert.equal(byPath['a/b.txt'].sha256, crypto.createHash('sha256').update('hello').digest('hex'));
  assert.equal(byPath['a/b.txt'].size, 5);
  assert.equal(byPath.link.type, 'symlink');
});

test('readToken: file first, never empty', () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'oc-tok-')), 'k');
  fs.writeFileSync(f, 'abc\n');
  assert.equal(C.readToken({ OVERCLAW_TOKEN_FILE: f, OVERCLAW_TOKEN: 'zzz' }), 'abc');
  assert.equal(C.readToken({ OVERCLAW_TOKEN: 'zzz' }), 'zzz');
  assert.throws(() => C.readToken({}), /No agent key/);
});

test('client keeps the key out of enumerable fields', () => {
  const c = new C.ArchiveClient({ url: 'http://x', agent: 'alpha', token: 'sekret-value' });
  assert.ok(!JSON.stringify(c).includes('sekret-value'));
});

const haveTools = C.haveCommand('zstd') && C.haveCommand('tar');

test('end to end: CLI push, list, restore with a synthetic folder against a local server', { skip: !haveTools && 'tar/zstd not installed' }, async () => {
  const { store, root } = makeStore({ quota: 50 * 1024 * 1024 });
  const srv = await appWith(store, (req) => (req.headers.authorization === 'Bearer test-agent-key' ? { type: 'agent', name: req.headers['x-agent-name'] } : null));
  const url = `http://127.0.0.1:${srv.address().port}`;
  const keyFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'oc-key-')), 'key');
  fs.writeFileSync(keyFile, 'test-agent-key');
  const src = folderWith({ 'notes/a.md': '# hi\n', 'data/big.bin': crypto.randomBytes(300 * 1024), 'readme.txt': 'synthetic' });
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-work-'));
  const cli = path.join(__dirname, '..', 'scripts', 'overclaw-archive');
  const env = { ...process.env, OVERCLAW_URL: url, OVERCLAW_AGENT: 'alpha', OVERCLAW_TOKEN_FILE: keyFile, OVERCLAW_TOKEN: '' };
  const run = (args) => new Promise((resolve) => {
    const p = require('child_process').spawn(process.execPath, [cli, ...args], { env });
    let out = ''; let err = '';
    p.stdout.on('data', d => { out += d; }); p.stderr.on('data', d => { err += d; });
    p.on('close', code => resolve({ code, out, err }));
  });
  try {
    // A planted secret blocks the push by default (exit 3) and the value is never printed.
    fs.writeFileSync(path.join(src, 'notes', 'oops.txt'), `token ${FAKE_GH}\n`);
    let r = await run(['push', src, '--work-dir', work, '--no-gitleaks']);
    assert.equal(r.code, 3, r.err);
    assert.match(r.err, /github-token\s+notes\/oops\.txt:1/);
    assert.ok(!(r.out + r.err).includes(FAKE_GH));
    assert.ok(!(r.out + r.err).includes('test-agent-key'));
    fs.unlinkSync(path.join(src, 'notes', 'oops.txt'));

    r = await run(['push', src, '--work-dir', work, '--no-gitleaks', '--delete-local']);
    assert.equal(r.code, 0, r.err);
    const pushed = JSON.parse(r.out.trim().split('\n').pop());
    assert.equal(fs.existsSync(src), false, 'deleted only after server sha confirm');
    assert.ok(fs.existsSync(path.join(root, 'alpha', pushed.id + '.tar.zst')));
    assert.ok(!(r.out + r.err).includes('test-agent-key'));

    r = await run(['list']);
    assert.equal(r.code, 0, r.err);
    assert.ok(r.out.includes(pushed.id));

    const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-restore-'));
    r = await run(['restore', pushed.id, dest]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.err, /Verified 3 files against the manifest/);
    assert.equal(fs.readFileSync(path.join(dest, 'proj', 'readme.txt'), 'utf8'), 'synthetic');

    // A corrupted stored archive fails the restore and leaves no file behind.
    const stored = path.join(root, 'alpha', pushed.id + '.tar.zst');
    const b = fs.readFileSync(stored); b[b.length - 5] ^= 0xff; fs.writeFileSync(stored, b);
    const dest2 = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-restore-'));
    r = await run(['restore', pushed.id, dest2, '--no-extract']);
    assert.notEqual(r.code, 0);
    assert.deepEqual(fs.readdirSync(dest2), []);
  } finally { srv.close(); }
});

test('end to end: --delete-local is ignored when the server refuses the commit', { skip: !haveTools && 'tar/zstd not installed' }, async () => {
  const { store, state } = makeStore({ quota: 50 * 1024 * 1024 });
  const srv = await appWith(store, (req) => ({ type: 'agent', name: req.headers['x-agent-name'] }));
  const keyFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'oc-key-')), 'key');
  fs.writeFileSync(keyFile, 'k');
  const src = folderWith({ 'a.txt': 'x'.repeat(1000) });
  state.free = 10 * 1024 ** 3; // under the floor
  const r = await new Promise((resolve) => {
    const p = require('child_process').spawn(process.execPath, [path.join(__dirname, '..', 'scripts', 'overclaw-archive'), 'push', src, '--no-gitleaks', '--delete-local', '--work-dir', fs.mkdtempSync(path.join(os.tmpdir(), 'oc-w-'))], {
      env: { ...process.env, OVERCLAW_URL: `http://127.0.0.1:${srv.address().port}`, OVERCLAW_AGENT: 'alpha', OVERCLAW_TOKEN_FILE: keyFile },
    });
    let stderr = '';
    p.stderr.on('data', d => { stderr += d; });
    p.on('close', status => resolve({ status, stderr }));
  });
  srv.close();
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /507/);
  assert.ok(fs.existsSync(path.join(src, 'a.txt')), 'local folder kept');
});

test('secret scan: gitleaks findings are added to the built-in ones when installed', { skip: !C.haveCommand('gitleaks', ['version']) && 'gitleaks not installed' }, async () => {
  const root = folderWith({ 'a.js': `const k = "${FAKE_GH}";` });
  const r = await C.secretScan(root);
  assert.equal(r.tool, 'gitleaks+builtin');
  assert.ok(r.findings.some(f => f.rule.startsWith('gitleaks:')));
  assert.ok(r.findings.some(f => f.rule === 'github-token'));
  assert.ok(!JSON.stringify(r).includes(FAKE_GH));
});
