'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { redactText, safePreview, isSensitivePath, clipPreview, MASK } = require('../lib/redact');
const BrainStore = require('../lib/BrainStore');
const { payloadFor } = require('../lib/feed');

// Fake values are built at run time so no real-looking secret sits in the source.
const FAKE = {
  openai: 'sk-' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4',
  bearer: 'eyJhbGciOiJIUzI1NiJ9' + '.' + 'payloadpart123' + '.' + 'sigpart456',
  aws: 'AKIA' + 'ABCDEFGHIJKLMNOP',
  gh: 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6',
  slack: 'xoxb-' + '123456789012-abcdefghijkl',
  pass: 'hunter2' + 'hunter2',
};

function leaks(text) {
  return Object.values(FAKE).filter(v => text.includes(v));
}

test('redactText masks keys, bearer tokens, cookies, passwords, URL credentials and env values', () => {
  const input = [
    'api_key = ' + FAKE.openai,
    'Authorization: Bearer ' + FAKE.bearer,
    'Cookie: session=abc123def456; theme=dark',
    'password: ' + FAKE.pass,
    '"token": "' + FAKE.gh + '"',
    'AWS id ' + FAKE.aws,
    'webhook ' + FAKE.slack,
    'db postgres://admin:' + FAKE.pass + '@db.internal/app',
    'DATABASE_SECRET=' + FAKE.pass,
    '| API key | ' + FAKE.openai + ' |',
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END RSA PRIVATE KEY-----',
  ].join('\n');
  const { text, count } = redactText(input);
  assert.deepEqual(leaks(text), [], text);
  assert.ok(!text.includes('MIIEvQIB'));
  assert.ok(!/session=abc123/.test(text));
  assert.ok(count >= 8, 'count ' + count);
  assert.ok(text.includes(MASK));
});

test('redactText leaves ordinary prose alone', () => {
  const prose = 'The password policy was reviewed. We rotate tokens monthly.\nShip the demo on Friday.';
  const { text, count } = redactText(prose);
  assert.equal(text, prose);
  assert.equal(count, 0);
});

test('sensitive paths get no preview, ordinary paths do', () => {
  for (const p of ['.env', 'a/.env.production', 'keys/server.pem', 'x/id_rsa', '04 - Ops/API Keys.md', 'x/secrets.md', 'x/Token Notes.md']) {
    assert.equal(isSensitivePath(p), true, p);
  }
  for (const p of ['05 - Research/Live 1.md', '05 - Research/Other Note.md']) assert.equal(isSensitivePath(p), false, p);
});

test('safePreview redacts before it clips and reports truncation', () => {
  const long = Array.from({ length: 200 }, (_, i) => 'line ' + i + ' ' + 'x'.repeat(60)).join('\n') + '\napi_key = ' + FAKE.openai;
  const out = safePreview(long);
  assert.equal(out.truncated, true);
  assert.ok(out.text.length <= 3600);
  assert.deepEqual(leaks(out.text), []);
  const tail = safePreview('a\n'.repeat(5) + 'token = ' + FAKE.gh);
  assert.equal(tail.truncated, false);
  assert.ok(tail.redactions >= 1);
  assert.deepEqual(leaks(tail.text), []);
  const one = clipPreview('x'.repeat(10000));
  assert.equal(one.truncated, true);
  assert.ok(one.text.length <= 240);
});

test('payloadFor redacts writes, withholds sensitive paths and rejects bad ids', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-payload-'));
  const store = new BrainStore(path.join(dir, 'brain.db'));
  try {
    store.putDoc('05 - Research/Note.md', '# Note\n\napi_key = ' + FAKE.openai + '\n\nSafe line.', { updatedBy: 'agent-a', changeNote: 'first' });
    store.putDoc('05 - Research/Note.md', '# Note\n\napi_key = ' + FAKE.openai + '\n\nSafe line.\n\nAppended line with Authorization: Bearer ' + FAKE.bearer, { updatedBy: 'agent-a' });
    store.putDoc('04 - Ops/API Keys.md', 'login ' + FAKE.pass, { updatedBy: 'agent-a' });
    store.logActivity('agent-a', 'read', '05 - Research/Note.md');
    store.logActivity('agent-a', 'search', null);
    const ids = store.db.prepare('SELECT id, path, version FROM document_versions ORDER BY id').all();
    const created = payloadFor(store, 'v' + ids[0].id);
    assert.equal(created.kind, 'created');
    assert.equal(created.op, 'write');
    assert.equal(created.path, '05 - Research/Note.md');
    assert.deepEqual(leaks(JSON.stringify(created)), []);
    assert.ok(created.preview.redactions >= 1);
    const appended = payloadFor(store, 'v' + ids[1].id);
    assert.equal(appended.kind, 'append');
    assert.match(appended.delta.text, /Appended line/);
    assert.deepEqual(leaks(JSON.stringify(appended)), []);
    const withheld = payloadFor(store, 'v' + ids[2].id);
    assert.ok(withheld.withheld);
    assert.equal(withheld.preview, null);
    assert.equal(withheld.delta, null);
    assert.ok(!JSON.stringify(withheld).includes(FAKE.pass));
    const acts = store.db.prepare('SELECT id, op FROM brain_activity ORDER BY id').all();
    const read = payloadFor(store, 'a' + acts.find(a => a.op === 'read').id);
    assert.equal(read.op, 'read');
    assert.match(read.note, /as it is now/);
    assert.deepEqual(leaks(JSON.stringify(read)), []);
    const search = payloadFor(store, 'a' + acts.find(a => a.op === 'search').id);
    assert.equal(search.preview, null);
    for (const bad of [undefined, '', 'x1', 'v', 'v0abc', "v1'; DROP TABLE documents;--", 'v999999', 'a999999']) {
      assert.equal(payloadFor(store, bad), null, String(bad));
    }
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
