'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { canonicalAgent, agentKey, deriveHeartbeatKeys, buildHeartbeatHistory, parseHeartbeatFolder } = require('../lib/agents');
const BrainStore = require('../lib/BrainStore');
const feed = require('../lib/feed');

test('canonicalAgent strips a title suffix and lowercases', () => {
  assert.equal(canonicalAgent('agent-a · software engineer'), 'agent-a');
  assert.equal(canonicalAgent('Agent-B · Legal Analyst'), 'agent-b');
  assert.equal(canonicalAgent('agent-c • ops lead'), 'agent-c');
  assert.equal(canonicalAgent('agent-d â· legal analyst'), 'agent-d'); // mis-decoded middle dot
  assert.equal(canonicalAgent('  Agent-E  '), 'agent-e');
  assert.equal(canonicalAgent('agent-f'), 'agent-f');
  assert.equal(canonicalAgent(''), 'unknown');
  assert.equal(agentKey('Agent-A · Title'), 'agent-a');
});

test('writes store the canonical name and keep the original in *_raw', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-agent-'));
  const store = new BrainStore(path.join(dir, 'brain.db'));
  try {
    store.putDoc('05 - Research/Note.md', '# Note\n', { updatedBy: 'Agent-A · Software Engineer' });
    store.logActivity('Agent-A · Software Engineer', 'write', '05 - Research/Note.md');
    store.logActivity('agent-a', 'read', '05 - Research/Note.md');

    const doc = store.getDoc('05 - Research/Note.md');
    assert.equal(doc.updated_by, 'agent-a');
    const ver = store.db.prepare('SELECT saved_by, saved_by_raw FROM document_versions WHERE path=?').get('05 - Research/Note.md');
    assert.equal(ver.saved_by, 'agent-a');
    assert.equal(ver.saved_by_raw, 'Agent-A · Software Engineer');
    const acts = store.db.prepare('SELECT agent, agent_raw, op FROM brain_activity ORDER BY id').all();
    const write = acts.find(a => a.op === 'write');
    const read = acts.find(a => a.op === 'read');
    assert.equal(write.agent, 'agent-a');
    assert.equal(write.agent_raw, 'Agent-A · Software Engineer');
    assert.equal(read.agent, 'agent-a');
    assert.equal(read.agent_raw, null);

    const evs = feed.collectEvents(store);
    assert.ok(evs.every(e => e.agent === 'agent-a'));
    const range = feed.rangeQuery(store, { from: Date.now() - 3600e3, to: Date.now() + 1000, agent: 'agent-a' }, Date.now() + 1000);
    assert.ok(range.total >= 1);
    assert.ok(range.events.every(e => e.agent === 'agent-a'));
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('opening a store canonicalizes historical title-suffix rows and keeps the raw value', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-agent-mig-'));
  const dbPath = path.join(dir, 'brain.db');
  const first = new BrainStore(dbPath);
  try {
    // Write a raw row the way an older build would have, then reopen.
    first.db.prepare('INSERT INTO brain_activity(agent, op, path, ok, ts) VALUES (?,?,?,?,?)')
      .run('agent-a · software engineer', 'read', '05 - Research/Old.md', 1, Date.now());
    first.db.prepare('INSERT INTO documents(path, content, metadata, created_at, updated_at, updated_by, size_bytes) VALUES (?,?,?,?,?,?,?)')
      .run('05 - Research/Old.md', '# Old\n', '{}', Date.now(), Date.now(), 'Agent-A · Software Engineer', 7);
    first.db.prepare('INSERT INTO document_versions(path, version, content, saved_at, saved_by, change_note) VALUES (?,?,?,?,?,?)')
      .run('05 - Research/Old.md', 1, '# Old\n', Date.now(), 'Agent-A · Software Engineer', 'legacy');
    first.close();

    const store = new BrainStore(dbPath);
    try {
      const act = store.db.prepare('SELECT agent, agent_raw FROM brain_activity').get();
      assert.equal(act.agent, 'agent-a');
      assert.equal(act.agent_raw, 'agent-a · software engineer');
      const ver = store.db.prepare('SELECT saved_by, saved_by_raw FROM document_versions').get();
      assert.equal(ver.saved_by, 'agent-a');
      assert.equal(ver.saved_by_raw, 'Agent-A · Software Engineer');
      const doc = store.getDoc('05 - Research/Old.md');
      assert.equal(doc.updated_by, 'agent-a');
      const evs = feed.collectEvents(store);
      assert.ok(evs.some(e => e.agent === 'agent-a'));
      assert.ok(evs.every(e => e.agent !== 'agent-a · software engineer'));
    } finally { store.close(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('heartbeat keys use a per-agent folder when a shared-host rule has no nickname pin', () => {
  const rules = [
    { match: { requireNickname: 'agent-b', machineIncludes: ['grok bot'], typeIncludes: ['grok'] }, keys: ['Grok-Bot/agent-b'] },
    { match: { machineIncludes: ['grok bot'], typeIncludes: ['grok'] }, keys: ['Grok-Bot/agent-a', 'Grok-Bot'] },
    { match: { typeIncludes: ['cursor'] }, keys: ['Host-1/Cursor'] },
  ];
  assert.deepEqual(
    deriveHeartbeatKeys({ nickname: 'agent-a', machine: 'Grok-Bot', type: 'Grok Bot', status: 'Active' }, rules),
    ['Grok-Bot/agent-a']
  );
  // Registry machine names are often hyphenated (Grok-Bot).
  assert.deepEqual(
    deriveHeartbeatKeys({ nickname: 'agent-a', machine: 'Grok-Bot', type: 'Grok Bot', status: 'Active' }, rules),
    ['Grok-Bot/agent-a']
  );
  assert.deepEqual(
    deriveHeartbeatKeys({ nickname: 'agent-b', machine: 'Grok Bot', type: 'Grok Bot', status: 'Active' }, rules),
    ['Grok-Bot/agent-b']
  );
  assert.deepEqual(
    deriveHeartbeatKeys({ nickname: 'agent-d', machine: 'Host-1', type: 'Cursor', status: 'Active' }, rules),
    ['Host-1/Cursor']
  );
  // Live registry rows use `platform` and a `heartbeats` folder cell, not `machine`/`type`.
  assert.deepEqual(
    deriveHeartbeatKeys({ nickname: 'agent-a', platform: 'Grok Bot', status: 'Active' }, rules),
    ['Grok-Bot/agent-a']
  );
  assert.deepEqual(
    deriveHeartbeatKeys({ nickname: 'agent-a', platform: 'Grok Bot', heartbeats: '`Heartbeats/Grok-Bot/agent-a/`', status: 'Active' }, rules),
    ['Grok-Bot/agent-a']
  );
  assert.deepEqual(
    deriveHeartbeatKeys({ nickname: 'agent-e', platform: 'Other Host', heartbeats: '`Heartbeats/Codex/`', status: 'Active' }, rules),
    ['Codex']
  );
});

test('parseHeartbeatFolder reads a registry heartbeats cell', () => {
  assert.equal(parseHeartbeatFolder('`Heartbeats/Grok-Bot/agent-a/`'), 'Grok-Bot/agent-a');
  assert.equal(parseHeartbeatFolder('Heartbeats/Host-1/Cursor/'), 'Host-1/Cursor');
  assert.equal(parseHeartbeatFolder('`Heartbeats/Codex/`'), 'Codex');
  assert.equal(parseHeartbeatFolder(''), null);
  assert.equal(parseHeartbeatFolder('n/a'), null);
});

test('heartbeat history is built from the registry and drops inactive agents', () => {
  const registry = [
    { nickname: 'agent-a', platform: 'Grok Bot', heartbeats: '`Heartbeats/Grok-Bot/agent-a/`', status: 'Active' },
    { nickname: 'agent-b', platform: 'Grok Bot', heartbeats: '`Heartbeats/Grok-Bot/agent-b/`', status: 'Active' },
    { nickname: 'agent-c', platform: 'Grok Bot', heartbeats: '`Heartbeats/Grok-Bot/agent-c/`', status: 'Decommissioned' },
  ];
  const rules = [
    { match: { machineIncludes: ['grok bot'], typeIncludes: ['grok'] }, keys: ['Grok-Bot/agent-a', 'Grok-Bot'] },
  ];
  const now = new Date('2026-01-08T17:00:00Z');
  const heartbeats = [
    { machine: 'Grok-Bot', subAgent: 'agent-a', date: '2026-01-08T10:00:00' },
    { machine: 'Grok-Bot', subAgent: 'agent-a', date: '2026-01-08T11:00:00' },
    { machine: 'Grok-Bot', subAgent: 'agent-b', date: '2026-01-07T09:00:00' },
    { machine: 'Grok-Bot', subAgent: 'agent-c', date: '2026-01-08T12:00:00' },
  ];
  const history = buildHeartbeatHistory(registry, heartbeats, { days: 3, rules, now });
  assert.deepEqual(Object.keys(history).sort(), ['agent-a', 'agent-b']);
  assert.deepEqual(history['agent-a'].keys, ['Grok-Bot/agent-a']);
  assert.equal(history['agent-a'].counts[history['agent-a'].counts.length - 1], 2);
  assert.equal(history['agent-b'].counts.reduce((a, b) => a + b, 0), 1);
  assert.ok(!history['agent-c']);
  const withGlyph = buildHeartbeatHistory(
    [{ nickname: 'agent-a', platform: 'Grok Bot', heartbeats: '`Heartbeats/Grok-Bot/agent-a/`', status: 'x Active' }],
    heartbeats,
    { days: 3, rules, now }
  );
  assert.ok(withGlyph['agent-a']);
});
