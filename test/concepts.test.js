'use strict';

// Concept grouping for the Swarm Reactor concept mode (public/concepts.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const concepts = require('../lib/concepts');
const feed = require('../lib/feed');
const BrainStore = require('../lib/BrainStore');
const fs = require('fs');
const os = require('os');
const path = require('path');

test('known product keywords map to byte-sized concepts', () => {
  assert.equal(concepts.forEvent({
    type: 'brain_write', detail: '03 - Agents/Coordination/Tasks/TASK-1.md',
    summary: 'Claimed OverClaw cadence follow-ups', target: 'TASK-1',
  }).id, 'overclaw');
  assert.equal(concepts.forEvent({
    type: 'task_update', summary: 'BJB claim outreach', target: 'TASK-2',
  }).label, 'BoatJobBoard');
  assert.equal(concepts.forEvent({
    type: 'brain_write', detail: '02 - Projects/BrightMove/AEO.md', target: 'AEO',
  }).id, 'brightmove');
  assert.equal(concepts.forEvent({
    type: 'heartbeat', target: 'overclaw-actions-cache-cleanup', summary: 'Check-in',
  }).id, 'overclaw');
  assert.equal(concepts.forEvent({
    type: 'heartbeat', target: 'morning-status', detail: '08 - QA-and-Monitoring/Heartbeats/lex/x.md',
  }).id, 'check-ins');
});

test('project folder becomes a concept when no alias matches', () => {
  const c = concepts.forEvent({
    type: 'brain_write', detail: '02 - Projects/Enterprise Architecture.md', target: 'Enterprise Architecture',
  });
  assert.equal(c.id, 'project-enterprise-architecture');
  assert.match(c.label, /Enterprise Architecture/i);
});

test('group ranks concepts by activity and lists agents', () => {
  const groups = concepts.group([
    { type: 'task_update', agent: 'lex', summary: 'OverClaw reactor', target: 'T1', ts: 3, id: 'a' },
    { type: 'brain_write', agent: 'luther', summary: 'overclaw deploy', target: 'README', ts: 2, id: 'b' },
    { type: 'task_update', agent: 'bill', summary: 'BJB gigs', target: 'T2', ts: 1, id: 'c' },
    { type: 'heartbeat', agent: 'spike', target: 'host-health', detail: '08 - QA-and-Monitoring/Heartbeats/x.md', ts: 4, id: 'd' },
  ]);
  assert.ok(groups.length >= 2);
  const top = groups[0];
  assert.equal(top.id, 'overclaw');
  assert.equal(top.count, 2);
  assert.deepEqual(top.agents.map(a => a.key).sort(), ['lex', 'luther']);
  const bjb = groups.find(g => g.id === 'boatjobboard');
  assert.ok(bjb);
  assert.equal(bjb.agents[0].key, 'bill');
});

test('collectEvents stamps concept fields on feed events', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-concepts-'));
  const store = new BrainStore(path.join(dir, 'brain.db'));
  try {
    store.putDoc('02 - Projects/BrightMove/Note.md', '# Note\n\nAEO wave.\n', { updatedBy: 'steve' });
    store.putDoc(
      '03 - Agents/Coordination/Tasks/TASK-CONCEPT-1.md',
      '---\ntitle: OverClaw concept mode\nassigned_to: lex\n---\n\n# OverClaw concept mode\n',
      { updatedBy: 'lex' },
    );
    const evs = feed.collectEvents(store);
    const write = evs.find(e => e.detail && e.detail.includes('BrightMove'));
    const task = evs.find(e => e.type === 'task_update' && e.target === 'TASK-CONCEPT-1');
    assert.ok(write);
    assert.equal(write.concept, 'brightmove');
    assert.equal(write.conceptLabel, 'BrightMove');
    assert.ok(task);
    assert.equal(task.concept, 'overclaw');
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
