'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const S = require('../lib/archiveScan');
const { FAKE_GH, FAKE_AWS, FAKE_KEY_BLOCK, FAKE_AGE, folderWith } = require('./helpers/archive-fixtures');

const bundledGitleaks = '/workspace/tools/gitleaks/gitleaks';
if (!process.env.OVERCLAW_GITLEAKS && fs.existsSync(bundledGitleaks)) process.env.OVERCLAW_GITLEAKS = bundledGitleaks;

const rules = (f) => f.map(x => x.rule).sort();
const hasGitleaks = !!S.gitleaksBin();
const hasGit = S.haveCommand('git');

test('name rules: browser stores, kubeconfig, prod.env, tokens.json, token.txt and the older ones', () => {
  const hit = (p) => S.scanName(p).map(f => f.rule);
  assert.deepEqual(hit('Default/Cookies'), ['name:browser-profile-store']);
  assert.deepEqual(hit('Default/Login Data'), ['name:browser-profile-store']);
  assert.deepEqual(hit('profile/cookies.sqlite'), ['name:browser-profile-store']);
  assert.deepEqual(hit('Chrome/Local State'), ['name:browser-profile-store']);
  assert.ok(hit('home/kubeconfig').includes('name:kubeconfig'));
  assert.ok(hit('x/prod-cluster.kubeconfig').includes('name:kubeconfig'));
  assert.ok(hit('deploy/prod.env').includes('name:env-file'));
  assert.ok(hit('cfg/tokens.json').includes('name:secrets-named-file'));
  assert.ok(hit('cfg/token.txt').includes('name:secrets-named-file'));
  assert.ok(hit('app/.env').includes('name:dotenv'));
  assert.deepEqual(hit('app/.env.example'), []);
  assert.deepEqual(hit('docs/environment.md'), []);
  assert.ok(hit('k/server.pem').includes('name:key-material'));
  assert.ok(hit('x/.ocb-token').includes('name:token-file'));
  assert.deepEqual(hit('src/index.js'), []);
  assert.deepEqual(hit('.gitleaksignore'), ['name:gitleaks-config']);
  assert.deepEqual(hit('sub/.gitleaks.toml'), ['name:gitleaks-config']);
  assert.deepEqual(hit('notes/gitleaks.toml'), []);
});

test('name rules: .ssh allow list is exact (config yes, myconfig no)', () => {
  const hit = (p) => S.scanName(p).map(f => f.rule);
  assert.deepEqual(hit('u/.ssh/config'), []);
  assert.deepEqual(hit('u/.ssh/known_hosts'), []);
  assert.deepEqual(hit('u/.ssh/id_ed25519.pub'), []);
  assert.ok(hit('u/.ssh/myconfig').includes('name:ssh-dir'));
  assert.ok(hit('u/.ssh/work-config').includes('name:ssh-dir'));
  assert.ok(hit('u/.ssh/id_ed25519').includes('name:private-key-file'));
  assert.ok(hit('u/.ssh/sub/anything').includes('name:ssh-dir'));
});

test('scan: a key inside a long line is found, including one straddling a window edge', () => {
  const line = 'x'.repeat(19990) + ' ' + FAKE_GH + ' ' + 'y'.repeat(30000);
  const f = S.scanText('min.js', 'ok\n' + line);
  assert.deepEqual(f.map(x => [x.rule, x.line]), [['github-token', 2]]);
  const f2 = S.scanText('min.js', 'z'.repeat(45000) + ' ' + FAKE_AWS);
  assert.deepEqual(rules(f2), ['aws-access-key-id']);
});

test('scan: UTF-16 (BOM and BOM-less, both byte orders) is decoded', () => {
  const body = `token = ${FAKE_GH}\n`;
  const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(body, 'utf16le')]);
  const be = Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(body, 'utf16le').swap16()]);
  const bare = Buffer.from(body, 'utf16le');
  const bareBe = Buffer.from(body, 'utf16le').swap16();
  for (const b of [le, be, bare, bareBe]) {
    const d = S.decodeBuffer(b);
    assert.equal(d.kind, 'utf16');
    assert.deepEqual(rules(S.scanText('w.txt', d.text)), ['github-token']);
  }
});

test('inventory: big, binary, long-line, UTF-16 and unreadable files are all reported, none pass silently', async () => {
  const big = Buffer.concat([Buffer.from('a'.repeat(3 * 1024 * 1024)), Buffer.from('\n' + FAKE_AWS)]);
  const bin = Buffer.concat([Buffer.from([0, 1, 2, 3, 0, 0]), Buffer.from(' ' + FAKE_AWS + ' '), Buffer.from([0, 9])]);
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`k=${FAKE_GH}`, 'utf16le')]);
  const longline = 'q'.repeat(25000) + ' ' + FAKE_AWS;
  const root = folderWith({ 'big.txt': big, 'blob.bin': bin, 'w16.txt': utf16, 'one-line.js': longline, 'clean.md': 'hello' });
  const r = await S.inventory(root, { useGitleaks: false });
  const key = (rule, file) => r.findings.some(f => f.rule === rule && f.file === file);
  assert.ok(key('unscanned:too-large', 'big.txt'), 'over 2 MB is flagged');
  assert.ok(key('unscanned:binary', 'blob.bin'), 'binary is flagged');
  assert.ok(key('aws-access-key-id', 'blob.bin'), 'and still searched for key-shaped text');
  assert.ok(key('github-token', 'w16.txt'), 'UTF-16 decoded');
  assert.ok(key('aws-access-key-id', 'one-line.js'), 'long line scanned in windows');
  assert.ok(!r.findings.some(f => f.file === 'clean.md'));
  assert.ok(!JSON.stringify(r.findings).includes(FAKE_AWS) && !JSON.stringify(r.findings).includes(FAKE_GH), 'values never reported');
  assert.equal(r.entries.filter(e => e.type === 'file').every(e => /^[a-f0-9]{64}$/.test(e.sha256)), true, 'every archived file has a sha256');
});

test('inventory: an unreadable file is a fatal finding', { skip: process.getuid && process.getuid() === 0 && 'running as root' }, async () => {
  const root = folderWith({ 'ok.txt': 'x', 'locked.txt': 'secret-ish' });
  fs.chmodSync(path.join(root, 'locked.txt'), 0);
  const r = await S.inventory(root, { useGitleaks: false });
  assert.ok(r.findings.some(f => f.rule === 'unscanned:unreadable' && f.file === 'locked.txt'));
  assert.equal(S.checkOverride(r.findings, { digest: S.findingsDigest(r.findings), reason: 'long enough reason' }).ok, false);
});

test('inventory: sockets and fifos are fatal findings; symlinks are recorded, not followed', async () => {
  const root = folderWith({ 'a.txt': 'x' });
  spawnSync('mkfifo', [path.join(root, 'pipe')]);
  fs.symlinkSync('/etc/hostname', path.join(root, 'link'));
  const r = await S.inventory(root, { useGitleaks: false });
  assert.ok(r.findings.some(f => f.rule === 'unscanned:special-file' && f.file === 'pipe'));
  const link = r.entries.find(e => e.path === 'link');
  assert.equal(link.type, 'symlink'); assert.equal(link.target, '/etc/hostname');
});

test('override: needs the exact digest and a reason; never for private keys', () => {
  const findings = [{ rule: 'aws-access-key-id', file: 'a.txt', line: 1 }, { rule: 'unscanned:binary', file: 'b.bin', line: 0 }];
  const d = S.findingsDigest(findings);
  assert.match(d, /^[a-f0-9]{16}$/);
  assert.equal(S.findingsDigest([...findings].reverse()), d, 'order independent');
  assert.match(S.checkOverride(findings, {}).error, new RegExp(d));
  assert.match(S.checkOverride(findings, { digest: '0'.repeat(16), reason: 'a long enough reason' }).error, /does not match/);
  assert.match(S.checkOverride(findings, { digest: d, reason: 'short' }).error, /reason/);
  const ok = S.checkOverride(findings, { digest: d, reason: 'test fixtures with fake keys' });
  assert.equal(ok.ok, true); assert.equal(ok.count, 2);
  const pk = [...findings, { rule: 'private-key-block', file: 'k', line: 1 }];
  assert.match(S.checkOverride(pk, { digest: S.findingsDigest(pk), reason: 'a long enough reason' }).error, /never be overridden/);
  const pk2 = [{ rule: 'gitleaks:private-key', file: 'k', line: 1 }];
  assert.equal(S.checkOverride(pk2, { digest: S.findingsDigest(pk2), reason: 'a long enough reason' }).ok, false);
  const pk3 = [{ rule: 'name:private-key-file', file: 'id_rsa', line: 0 }];
  assert.equal(S.checkOverride(pk3, { digest: S.findingsDigest(pk3), reason: 'a long enough reason' }).ok, false);
  const ign = [{ rule: 'unscanned:gitleaks-ignore', file: '.gitleaksignore', line: 0 }];
  assert.equal(S.checkOverride(ign, { digest: S.findingsDigest(ign), reason: 'a long enough reason' }).ok, false);
});

test('gitleaks: a .gitleaks.toml, .gitleaksignore and GITLEAKS_CONFIG inside or around the folder cannot suppress findings', { skip: !hasGitleaks && 'gitleaks not installed' }, async () => {
  const permissive = '[allowlist]\npaths = [\'\'\'.*\'\'\']\n';
  const root = folderWith({
    'a.js': `const k = "${FAKE_GH}";\n`,
    '.gitleaks.toml': permissive,
    '.gitleaksignore': 'a.js:github-pat:1\na.js:generic-api-key:1\n',
  });
  const envCfg = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'oc-glcfg-')), 'evil.toml');
  fs.writeFileSync(envCfg, permissive);
  const saved = process.env.GITLEAKS_CONFIG; process.env.GITLEAKS_CONFIG = envCfg;
  try {
    // control: gitleaks by itself, run the way an attacker-friendly default would, is silenced
    const naive = spawnSync('gitleaks', ['dir', root, '--no-banner', '--exit-code', '0', '--report-format', 'json', '--report-path', '/dev/stdout', '--config', path.join(root, '.gitleaks.toml')], { encoding: 'utf8' });
    assert.ok(!/github-pat/.test(naive.stdout || ''), 'control: the folder config does silence gitleaks when it is used');
    const r = await S.inventory(root, { useGitleaks: true });
    assert.equal(r.tool, 'gitleaks+builtin');
    assert.ok(r.findings.some(f => f.rule.startsWith('gitleaks:') && f.file === 'a.js'), 'gitleaks finding survives');
  } finally { if (saved === undefined) delete process.env.GITLEAKS_CONFIG; else process.env.GITLEAKS_CONFIG = saved; }
});

test('gitleaks inline gitleaks:allow cannot hide a key from the built-in scanner', async () => {
  const root = folderWith({ 'a.js': `const k = "${FAKE_GH}"; // gitleaks:allow\n` });
  const r = await S.inventory(root, { useGitleaks: hasGitleaks });
  assert.ok(r.findings.some(f => f.rule === 'github-token'));
});

test('.git history: scanned with gitleaks when present, otherwise an unscanned:git-history finding; objects are not listed one by one', { skip: !hasGit && 'git not installed' }, async () => {
  const root = folderWith({ 'app.js': `const k = "${FAKE_GH}";\n`, 'readme.md': 'hi' });
  const git = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd: root, encoding: 'utf8' });
  git('init', '-q'); git('add', '.'); git('commit', '-q', '-m', 'one');
  fs.writeFileSync(path.join(root, 'app.js'), 'const k = process.env.TOKEN;\n');
  git('commit', '-q', '-am', 'remove the key');
  assert.ok(!fs.readFileSync(path.join(root, 'app.js'), 'utf8').includes(FAKE_GH));

  const plain = await S.inventory(root, { useGitleaks: false });
  assert.ok(plain.findings.some(f => f.rule === 'unscanned:git-history' && f.file === '.git'));
  assert.ok(!plain.findings.some(f => f.rule === 'github-token'), 'the removed key is only in history');
  assert.ok(!plain.findings.some(f => /^\.git\/objects\//.test(f.file)), 'objects are covered by one finding, not hundreds');

  if (hasGitleaks) {
    const withGl = await S.inventory(root, { useGitleaks: true });
    assert.ok(withGl.findings.some(f => f.rule.startsWith('gitleaks-history:') && f.file === 'app.js'), 'history scan found the removed key');
    assert.ok(!withGl.findings.some(f => f.rule === 'unscanned:git-history'));
  }
});

function gitleaksJson(args, cwd) {
  const bin = S.gitleaksBin();
  const report = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'oc-glrep-')), 'report.json');
  const r = spawnSync(bin, [...args, '--no-banner', '--redact', '--exit-code', '0', '--report-format', 'json', '--report-path', report], { cwd, encoding: 'utf8' });
  try { return JSON.parse(fs.readFileSync(report, 'utf8') || '[]') || []; } catch { return []; }
}

test('gitleaks: a real .gitleaksignore fingerprint cannot hide a finding (working tree and git history)', { skip: !hasGitleaks && 'gitleaks not installed' }, async () => {
  // age-secret-key is a gitleaks default rule the built-in scanner does not have, so a
  // surviving finding can only have come from gitleaks itself.
  const root = folderWith({ 'key.txt': `hold = "${FAKE_AGE}"\n`, 'readme.md': 'ok' });
  const dirHits = gitleaksJson(['dir', root]);
  assert.ok(dirHits.length, 'control: gitleaks finds the fixture key');
  const dirFp = dirHits[0].Fingerprint;
  assert.ok(dirFp && dirFp.includes('age-secret-key'), dirFp);

  if (hasGit) {
    const git = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd: root, encoding: 'utf8' });
    git('init', '-q'); git('add', '.'); git('commit', '-q', '-m', 'one');
    fs.writeFileSync(path.join(root, 'key.txt'), 'hold = process.env.KEY;\n');
    git('commit', '-q', '-am', 'remove the key');
    const histHits = gitleaksJson(['git', root]);
    assert.ok(histHits.some(i => /age-secret-key/.test(i.Fingerprint || '')), 'control: gitleaks git finds the removed key');
    const fps = [dirFp, ...histHits.map(i => i.Fingerprint).filter(Boolean)];
    fs.writeFileSync(path.join(root, '.gitleaksignore'), fps.join('\n') + '\n');
    // naive gitleaks honours the real fingerprints (the bug Brad found)
    assert.equal(gitleaksJson(['dir', root]).length, 0, 'control: a real fingerprint silences gitleaks dir');
    assert.equal(gitleaksJson(['git', root]).filter(i => /age-secret-key/.test(i.Fingerprint || '')).length, 0, 'control: a real fingerprint silences gitleaks git');

    const r = await S.inventory(root, { useGitleaks: true });
    assert.ok(r.findings.some(f => f.rule === 'name:gitleaks-config' && f.file === '.gitleaksignore'));
    if (S.canIsolateGitleaks()) {
      assert.ok(r.findings.some(f => f.rule === 'gitleaks-history:age-secret-key' && f.file === 'key.txt'),
        'history finding survives a fingerprinted .gitleaksignore; findings=' + r.findings.map(f => f.rule + ':' + f.file).join(','));
      assert.ok(!r.findings.some(f => f.rule === 'unscanned:gitleaks-ignore'));
    } else {
      assert.ok(r.findings.some(f => f.rule === 'unscanned:gitleaks-ignore' && f.file === '.gitleaksignore'),
        'without isolation the push is blocked; findings=' + r.findings.map(f => f.rule + ':' + f.file).join(','));
    }
    assert.equal(fs.readFileSync(path.join(root, '.gitleaksignore'), 'utf8').includes(dirFp), true, 'original ignore file is unchanged');
  } else {
    fs.writeFileSync(path.join(root, '.gitleaksignore'), dirFp + '\n');
    assert.equal(gitleaksJson(['dir', root]).length, 0, 'control: a real fingerprint silences gitleaks dir');
    const r = await S.inventory(root, { useGitleaks: true });
    assert.ok(r.findings.some(f => f.rule === 'name:gitleaks-config' && f.file === '.gitleaksignore'));
    assert.ok(r.findings.some(f => f.rule === 'gitleaks:age-secret-key' && f.file === 'key.txt'),
      'working-tree finding survives; findings=' + r.findings.map(f => f.rule + ':' + f.file).join(','));
  }
});

test('gitleaks: when isolation is unavailable, a fingerprinted .gitleaksignore is a non-overridable block', { skip: !hasGitleaks && 'gitleaks not installed' }, async () => {
  const root = folderWith({ 'key.txt': `hold = "${FAKE_AGE}"\n` });
  const hits = gitleaksJson(['dir', root]);
  assert.ok(hits.length);
  fs.writeFileSync(path.join(root, '.gitleaksignore'), hits[0].Fingerprint + '\n');
  const saved = process.env.OVERCLAW_GITLEAKS_NO_ISOLATE;
  process.env.OVERCLAW_GITLEAKS_NO_ISOLATE = '1';
  try {
    const r = await S.inventory(root, { useGitleaks: true });
    assert.ok(r.findings.some(f => f.rule === 'unscanned:gitleaks-ignore' && f.file === '.gitleaksignore'));
    assert.ok(r.findings.some(f => f.rule === 'name:gitleaks-config'));
    const blocked = S.checkOverride(r.findings, { digest: S.findingsDigest(r.findings), reason: 'I looked at the findings' });
    assert.equal(blocked.ok, false);
    assert.match(blocked.error, /never be overridden|gitleaks-ignore/);
  } finally {
    if (saved === undefined) delete process.env.OVERCLAW_GITLEAKS_NO_ISOLATE;
    else process.env.OVERCLAW_GITLEAKS_NO_ISOLATE = saved;
  }
});

test('gitleaks: a failing mount stub first on PATH cannot hide a finding', { skip: !hasGitleaks && 'gitleaks not installed' }, async () => {
  const root = folderWith({ 'key.txt': `hold = "${FAKE_AGE}"\n` });
  const hits = gitleaksJson(['dir', root]);
  assert.ok(hits.length);
  fs.writeFileSync(path.join(root, '.gitleaksignore'), hits[0].Fingerprint + '\n');
  const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-mount-stub-'));
  fs.writeFileSync(path.join(stubDir, 'mount'), '#!/bin/sh\necho "stub mount must not be used" >&2; exit 1\n', { mode: 0o755 });
  const saved = process.env.PATH;
  process.env.PATH = stubDir + path.delimiter + (saved || '');
  try {
    const r = await S.inventory(root, { useGitleaks: true });
    const hasSecret = r.findings.some(f => /age-secret-key/.test(f.rule));
    const fatal = r.findings.some(f => f.rule === 'unscanned:gitleaks-ignore');
    assert.ok(hasSecret || fatal, 'the unsafe outcome is a hidden secret with only an overridable name finding; findings=' + r.findings.map(f => f.rule + ':' + f.file).join(','));
    assert.ok(hasSecret, 'mount and unshare are resolved by absolute path, so a PATH stub does not run');
    assert.ok(!fatal);
    assert.equal(fs.readFileSync(path.join(root, '.gitleaksignore'), 'utf8'), hits[0].Fingerprint + '\n');
  } finally { process.env.PATH = saved; }
});

test('gitleaks: a mount that exits 0 without hiding is caught by the verification and is a non-overridable block', { skip: !hasGitleaks && 'gitleaks not installed' }, async () => {
  const root = folderWith({ 'key.txt': `hold = "${FAKE_AGE}"\n` });
  const hits = gitleaksJson(['dir', root]);
  assert.ok(hits.length);
  fs.writeFileSync(path.join(root, '.gitleaksignore'), hits[0].Fingerprint + '\n');
  const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-mount-noop-'));
  const stub = path.join(stubDir, 'mount');
  fs.writeFileSync(stub, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const saved = process.env.OVERCLAW_MOUNT;
  process.env.OVERCLAW_MOUNT = stub;
  try {
    const r = await S.inventory(root, { useGitleaks: true });
    assert.ok(r.findings.some(f => f.rule === 'unscanned:gitleaks-ignore' && f.file === '.gitleaksignore'),
      'findings=' + r.findings.map(f => f.rule + ':' + f.file).join(','));
    const blocked = S.checkOverride(r.findings, { digest: S.findingsDigest(r.findings), reason: 'I looked at the findings' });
    assert.equal(blocked.ok, false);
    assert.match(blocked.error, /never be overridden/);
    // the secret must not be treated as absent-and-overridable
    const hasSecret = r.findings.some(f => /age-secret-key/.test(f.rule));
    assert.ok(!hasSecret || blocked.ok === false);
    assert.equal(fs.readFileSync(path.join(root, '.gitleaksignore'), 'utf8'), hits[0].Fingerprint + '\n');
  } finally {
    if (saved === undefined) delete process.env.OVERCLAW_MOUNT;
    else process.env.OVERCLAW_MOUNT = saved;
  }
});
