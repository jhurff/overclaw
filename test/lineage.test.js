'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const BrainStore = require('../lib/BrainStore');
const { LineageStore, backfillFromTasks, deriveChannel } = require('../lib/lineage');
const registerLineageRoutes = require('../lib/lineageRoutes');

function fresh() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-lineage-'));
  const brain = new BrainStore(path.join(dir, 'brain.db'));
  return { brain, store: new LineageStore(brain.db) };
}

test('relay hops share the root and executions trace back to the original words', () => {
  const { store } = fresh();
  const root = store.upsertInstruction({ id: 'ins-root', channel: 'voice', issued_by: 'jimmy', recipient: 'chief', raw_text: 'Ask Matt Courtney about the PR' }, { recordedBy: 'chief' });
  assert.equal(root.root_id, 'ins-root');
  const hop = store.upsertInstruction({ id: 'ins-hop', parent_id: 'ins-root', channel: 'relayed', issued_by: 'Chief · Chief of Staff', recipient: 'builder', raw_text: 'Jimmy wants the PR checked' }, { recordedBy: 'chief' });
  assert.equal(hop.root_id, 'ins-root');
  assert.equal(hop.issued_by, 'chief');
  const exe = store.upsertExecution({ id: 'exe-1', instruction_id: 'ins-hop', title: 'Check PR', agency_score: 2, agency_reason: 'Picked the repo from memory', assumptions: ['repo is overclaw', 'latest PR'] }, { recordedBy: 'builder' });
  assert.equal(exe.root_instruction_id, 'ins-root');
  assert.equal(exe.parent_id, 'ins-hop');
  assert.equal(exe.agent, 'builder');
  assert.equal(exe.inference_count, 2);
  assert.equal(exe.agency_label, 'Inferred');
  const sub = store.upsertExecution({ id: 'exe-2', parent_id: 'exe-1', title: 'Run tests' }, { recordedBy: 'builder' });
  assert.equal(sub.root_instruction_id, 'ins-root');
  const fr = store.addFriction({ execution_id: 'exe-1', kind: 'confusion', what: 'Transcript said Matt Courtney; no such contact', resolution: 'Asked which person', resolved_by: 'asked_jimmy' }, { recordedBy: 'builder' });
  assert.equal(fr.root_instruction_id, 'ins-root');

  assert.equal(store.tree('exe-2').root.id, 'ins-root');
  const t = store.tree('ins-hop');
  assert.equal(t.root.id, 'ins-root');
  assert.equal(t.counts.hops, 1);
  assert.equal(t.counts.executions, 2);
  const hopNode = t.tree.children[0];
  assert.equal(hopNode.record.id, 'ins-hop');
  assert.equal(hopNode.children[0].record.id, 'exe-1');
  assert.equal(hopNode.children[0].children[0].record.id, 'exe-2');
  assert.equal(hopNode.children[0].friction.length, 1);

  const s = store.summary({});
  assert.equal(s.byChannel.voice.total, 2);
  assert.deepEqual(s.byChannel.voice.distribution, [0, 0, 1, 0, 0, 0]);
  assert.equal(s.byChannel.voice.unscored, 1);
  assert.equal(s.friction.confusion, 1);
  assert.equal(store.listRoots({ channel: 'voice' }).length, 1);
  assert.equal(store.listRoots({ channel: 'typed' }).length, 0);
});

test('validation rejects bad channels, scores without reasons and orphan executions', () => {
  const { store } = fresh();
  assert.throws(() => store.upsertInstruction({ channel: 'email', raw_text: 'x' }, { recordedBy: 'a' }), /channel/);
  assert.throws(() => store.upsertInstruction({ channel: 'unknown', raw_text: 'x' }, { recordedBy: 'a' }), /channel/);
  assert.throws(() => store.upsertInstruction({ channel: 'typed' }, { recordedBy: 'a' }), /raw_text/);
  store.upsertInstruction({ id: 'i1', channel: 'typed', raw_text: 'Do it' }, { recordedBy: 'a' });
  assert.throws(() => store.upsertExecution({ title: 'x' }, { recordedBy: 'a' }), /root instruction/);
  assert.throws(() => store.upsertExecution({ instruction_id: 'i1', agency_score: 6, agency_reason: 'r' }, { recordedBy: 'a' }), /0-5/);
  assert.throws(() => store.upsertExecution({ instruction_id: 'i1', agency_score: 3 }, { recordedBy: 'a' }), /agency_reason/);
  store.upsertExecution({ id: 'e1', instruction_id: 'i1' }, { recordedBy: 'a' });
  assert.throws(() => store.addFriction({ execution_id: 'e1', kind: 'oops', what: 'x' }, { recordedBy: 'a' }), /kind/);
  assert.throws(() => store.addFriction({ execution_id: 'e1', kind: 'conflict', what: 'x', resolved_by: 'rule_applied' }, { recordedBy: 'a' }), /resolution/);
  assert.throws(() => store.upsertInstruction({ id: 'i9', channel: 'relayed', raw_text: 'x', parent_id: 'missing' }, { recordedBy: 'a' }), /not found/);
  store.upsertInstruction({ id: 'i0', channel: 'typed', raw_text: 'earlier' }, { recordedBy: 'a' });
  assert.throws(() => store.upsertInstruction({ id: 'i1', parent_id: 'i0' }, { recordedBy: 'a' }), /cannot change/);
});

test('updates keep fields that were not sent', () => {
  const { store } = fresh();
  store.upsertInstruction({ id: 'i1', channel: 'typed', raw_text: 'Ship it' }, { recordedBy: 'a' });
  store.upsertExecution({ id: 'e1', instruction_id: 'i1', title: 'Ship', agency_score: 1, agency_reason: 'format only' }, { recordedBy: 'a' });
  const e = store.upsertExecution({ id: 'e1', status: 'done' }, { recordedBy: 'a' });
  assert.equal(e.title, 'Ship');
  assert.equal(e.agency_score, 1);
  assert.equal(e.status, 'done');
  assert.ok(e.ended_at);
});

test('channel derivation for backfill only claims what the task file says', () => {
  assert.equal(deriveChannel({ requested_by: 'jimmy', source: 'jimmy-directed' }).channel, 'unknown');
  assert.equal(deriveChannel({ requested_by: 'jimmy', source: 't998u' }).channel, 'typed');
  assert.equal(deriveChannel({ requested_by: 'jimmy', source: 'chief-relay' }).channel, 'relayed');
  assert.equal(deriveChannel({ requested_by: 'chief' }).channel, 'relayed');
  assert.equal(deriveChannel({ requested_by: 'routine bks-bfs-weekly-articles' }).channel, 'routine');
  assert.equal(deriveChannel({ requested_by: 'jimmy', source: 'jimmy voice' }).channel, 'voice');
});

test('backfill imports recent task files without scores and is idempotent', () => {
  const { brain, store } = fresh();
  const today = new Date().toISOString().slice(0, 10);
  const id = 'TASK-' + today.replace(/-/g, '') + '-001';
  brain.putDoc('03 - Agents/Coordination/Tasks/' + id + '.md', `---\ntask_id: ${id}\ntitle: Fix the thing\nassigned_to: builder\nrequested_by: jimmy\nsource: t1u\nstatus: Done\ncreated: ${today}\nstarted: ${today} 09:00\ncompleted: ${today} 10:00\n---\n# body\n`, { updatedBy: 'test' });
  brain.putDoc('03 - Agents/Coordination/Tasks/TASK-20200101-001.md', '---\ntitle: old\ncreated: 2020-01-01\nassigned_to: builder\n---\n', { updatedBy: 'test' });
  const r1 = backfillFromTasks(store, brain, { days: 30 });
  assert.equal(r1.imported, 1);
  assert.equal(r1.rewritten, 0);
  const r2 = backfillFromTasks(store, brain, { days: 30 });
  assert.equal(r2.imported, 0);
  assert.equal(r2.rewritten, 1);
  const ins = store.getInstruction('task:' + id);
  assert.equal(ins.channel, 'typed');
  assert.equal(ins.raw_text, null);
  assert.equal(ins.origin, 'backfill');
  assert.ok(ins.inferred_fields.includes('channel'));
  const exe = store.getExecution('exec:task:' + id);
  assert.equal(exe.agency_score, null);
  assert.equal(exe.inference_count, null);
  assert.equal(exe.status, 'done');
  assert.equal(store.summary({}).all.total, 1);

  store.upsertInstruction({ id: 'relay:x', channel: 'relayed', raw_text: 'logged by hand', task_id: id }, { recordedBy: 'chief' });
  const r3 = backfillFromTasks(store, brain, { days: 30 });
  assert.equal(r3.imported, 0);
  assert.equal(store.getInstruction('task:' + id), null);
  assert.equal(store.getExecution('exec:task:' + id), null);
});

test('backfill remaps a known agent alias and constructor remaps existing rows', () => {
  const { brain, store } = fresh();
  const today = new Date().toISOString().slice(0, 10);
  const id = 'TASK-' + today.replace(/-/g, '') + '-002';
  brain.putDoc('03 - Agents/Coordination/Tasks/' + id + '.md', `---\ntask_id: ${id}\ntitle: Old assignee string\nassigned_to: grok-bot-peter\nrequested_by: jimmy\nsource: t2u\nstatus: Done\ncreated: ${today}\n---\n`, { updatedBy: 'test' });
  const r = backfillFromTasks(store, brain, { days: 30 });
  assert.equal(r.imported, 1);
  const exe = store.getExecution('exec:task:' + id);
  assert.equal(exe.agent, 'peter');
  // A row written before the alias existed is remapped when the store opens.
  store.db.prepare("UPDATE lineage_executions SET agent = 'grok-bot-peter' WHERE id = ?").run(exe.id);
  const { store: again } = { store: new (require('../lib/lineage').LineageStore)(brain.db) };
  assert.equal(again.getExecution(exe.id).agent, 'peter');
  assert.equal(store.summary({}).byAgent.peter.total, 1);
  assert.equal(store.summary({}).byAgent['grok-bot-peter'], undefined);
});

test('summary friction counts follow the channel filter; unknown values are rejected', () => {
  const { store } = fresh();
  store.upsertInstruction({ id: 'i-voice', channel: 'voice', raw_text: 'said one thing' }, { recordedBy: 'owner' });
  store.upsertInstruction({ id: 'i-typed', channel: 'typed', raw_text: 'typed one thing' }, { recordedBy: 'owner' });
  store.upsertExecution({ id: 'e-voice', instruction_id: 'i-voice', title: 'voice work' }, { recordedBy: 'builder' });
  store.upsertExecution({ id: 'e-typed', instruction_id: 'i-typed', title: 'typed work' }, { recordedBy: 'builder' });
  store.addFriction({ execution_id: 'e-voice', kind: 'confusion', what: 'misheard' }, { recordedBy: 'builder' });
  store.addFriction({ execution_id: 'e-typed', kind: 'conflict', what: 'two asks' }, { recordedBy: 'builder' });
  const all = store.summary({});
  assert.equal(all.friction.confusion, 1);
  assert.equal(all.friction.conflict, 1);
  const voice = store.summary({ channel: 'voice' });
  assert.equal(voice.all.total, 1);
  assert.equal(voice.friction.confusion, 1);
  assert.equal(voice.friction.conflict, 0);
  assert.equal(voice.instructionsByChannel.voice, 1);
  assert.equal(voice.instructionsByChannel.typed, undefined);
  assert.throws(() => store.summary({ channel: 'email' }), /channel must be one of/);
  assert.throws(() => store.listRoots({ channel: 'foo' }), /channel must be one of/);
  assert.throws(() => store.listFriction({ channel: 'bar' }), /channel must be one of/);
});

test('delete removes exact ids and their children and leaves everything else', () => {
  const { store } = fresh();
  store.upsertInstruction({ id: 'keep-root', channel: 'typed', raw_text: 'keep' }, { recordedBy: 'a' });
  store.upsertExecution({ id: 'keep-exe', instruction_id: 'keep-root' }, { recordedBy: 'a' });
  store.addFriction({ id: 'keep-frc', execution_id: 'keep-exe', kind: 'conflict', what: 'keep me' }, { recordedBy: 'a' });
  store.upsertInstruction({ id: 'qa-root', channel: 'voice', raw_text: 'test root' }, { recordedBy: 'a' });
  store.upsertInstruction({ id: 'qa-hop', parent_id: 'qa-root', channel: 'relayed', raw_text: 'test hop' }, { recordedBy: 'a' });
  store.upsertExecution({ id: 'qa-exe', instruction_id: 'qa-hop' }, { recordedBy: 'a' });
  store.upsertExecution({ id: 'qa-sub', parent_id: 'qa-exe' }, { recordedBy: 'a' });
  store.addFriction({ id: 'qa-frc-1', execution_id: 'qa-exe', kind: 'conflict', what: 't1' }, { recordedBy: 'a' });
  store.addFriction({ id: 'qa-frc-2', execution_id: 'qa-sub', kind: 'confusion', what: 't2' }, { recordedBy: 'a' });
  assert.throws(() => store.deleteRecords(['qa-root*']), /each id must/);
  const out = store.deleteRecords(['qa-root', 'qa-hop', 'qa-exe', 'qa-sub', 'qa-frc-1', 'qa-frc-2']);
  assert.deepEqual(out.deleted.instructions, ['qa-hop', 'qa-root']);
  assert.deepEqual(out.deleted.executions, ['qa-exe', 'qa-sub']);
  assert.deepEqual(out.deleted.friction, ['qa-frc-1', 'qa-frc-2']);
  assert.equal(out.missing.length, 0);
  assert.ok(store.getInstruction('keep-root'));
  assert.ok(store.getExecution('keep-exe'));
  assert.equal(store.listFriction({}).length, 1);
  assert.equal(store.listFriction({})[0].id, 'keep-frc');
  const again = store.deleteRecords(['qa-root']);
  assert.deepEqual(again.missing, ['qa-root']);
  assert.equal(again.deleted.instructions.length, 0);
});

test('lineage code never touches alerts, heartbeats or notifiers', () => {
  for (const f of ['lineage.js', 'lineageRoutes.js']) {
    const src = fs.readFileSync(path.join(__dirname, '..', 'lib', f), 'utf8');
    const requires = [...src.matchAll(/require\(['"]([^'"]+)['"]\)/g)].map((m) => m[1]);
    for (const r of requires) assert.ok(!/alert|webhook|notif|heartbeat|feed/i.test(r), f + ' requires ' + r);
  }
});

test('write API needs the key and X-Agent-Name; reads return the tree', async () => {
  const { brain, store } = fresh();
  const app = express();
  app.use(express.json());
  const KEY = 'test-key';
  const auth = (req, res, next) => (req.headers.authorization === 'Bearer ' + KEY ? next() : res.status(401).json({ error: 'Unauthorized' }));
  app.set('view engine', 'ejs');
  registerLineageRoutes(app, { store, brainStore: brain, agentAuth: auth, logger: { log() {}, warn() {} } });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const post = (url, body, headers) => fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  try {
    let r = await post('/api/agent/lineage/instructions', { channel: 'typed', raw_text: 'hi' }, {});
    assert.equal(r.status, 401);
    r = await post('/api/agent/lineage/instructions', { channel: 'typed', raw_text: 'hi' }, { Authorization: 'Bearer ' + KEY });
    assert.equal(r.status, 400);
    r = await post('/api/agent/lineage/instructions', { id: 'i1', channel: 'typed', raw_text: 'hi' }, { Authorization: 'Bearer ' + KEY, 'X-Agent-Name': 'Builder · Software Engineer' });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).instruction.recorded_by, 'builder');
    r = await post('/api/agent/lineage/executions', { id: 'e1', instruction_id: 'i1', agency_score: 0, agency_reason: 'did exactly that' }, { Authorization: 'Bearer ' + KEY, 'X-Agent-Name': 'builder' });
    assert.equal(r.status, 200);
    r = await fetch(base + '/api/agent/lineage/executions/e1', { method: 'PATCH', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + KEY, 'X-Agent-Name': 'builder' }, body: JSON.stringify({ status: 'done' }) });
    assert.equal((await r.json()).execution.status, 'done');
    r = await post('/api/agent/lineage/friction', { execution_id: 'e1', kind: 'contradiction', what: 'Ask conflicts with D-024', resolution: 'Followed the rule', resolved_by: 'rule_applied', rule_ref: 'D-024' }, { Authorization: 'Bearer ' + KEY, 'X-Agent-Name': 'builder' });
    assert.equal(r.status, 200);
    r = await post('/api/agent/lineage/executions', { instruction_id: 'nope' }, { Authorization: 'Bearer ' + KEY, 'X-Agent-Name': 'builder' });
    assert.equal(r.status, 404);
    const tree = await (await fetch(base + '/api/lineage/tree?root=i1')).json();
    assert.equal(tree.counts.executions, 1);
    assert.equal(tree.counts.friction, 1);
    const fr = await (await fetch(base + '/api/lineage/friction?kind=contradiction')).json();
    assert.equal(fr.friction.length, 1);
    const sum = await (await fetch(base + '/api/lineage/summary?channel=typed')).json();
    assert.equal(sum.byChannel.typed.distribution[0], 1);
    r = await fetch(base + '/api/lineage/summary?channel=email');
    assert.equal(r.status, 400);
    r = await post('/api/agent/lineage/delete', { ids: ['e1'] }, { Authorization: 'Bearer ' + KEY, 'X-Agent-Name': 'builder' });
    assert.equal(r.status, 400); // confirm missing
    r = await post('/api/agent/lineage/delete', { ids: ['e1', 'i1'], confirm: true }, { Authorization: 'Bearer ' + KEY, 'X-Agent-Name': 'builder' });
    assert.equal(r.status, 200);
    const deleted = await r.json();
    assert.deepEqual(deleted.deleted.executions, ['e1']);
    assert.deepEqual(deleted.deleted.instructions, ['i1']);
    assert.equal((await fetch(base + '/api/lineage/tree?root=i1')).status, 404);
  } finally {
    server.close();
  }
});
