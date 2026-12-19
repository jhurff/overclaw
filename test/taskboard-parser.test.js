'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const VaultReader = require('../lib/VaultReader');
const { applyTaskTypes, taskDocRel } = require('../lib/taskClassification');
const { flagStuckTask } = require('../lib/taskFlags');

const {
  parseMarkdownTable,
  splitMarkdownTableRow,
  unwikilink,
  extractLink,
} = VaultReader;

const BOARD = '03 - Agents/Coordination/Task Board.md';

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'overclaw-board-'));
}

function writeVault(vault, rel, content) {
  const abs = path.join(vault, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

function taskDoc(id, extraFm, body) {
  return [
    '---',
    'task_id: ' + id,
    extraFm,
    '---',
    '',
    body || '',
    '',
  ].join('\n');
}

test('splitMarkdownTableRow keeps escaped and piped wikilinks in one cell', () => {
  const escaped = '| [[03 - Agents/Coordination/Tasks/TASK-20261219-004\\|TASK-20261219-004]] | Some title | lex | High | 2026-12-22 | luther |';
  assert.deepEqual(splitMarkdownTableRow(escaped), [
    '[[03 - Agents/Coordination/Tasks/TASK-20261219-004|TASK-20261219-004]]',
    'Some title',
    'lex',
    'High',
    '2026-12-22',
    'luther',
  ]);

  const piped = '| [[03 - Agents/Coordination/Tasks/TASK-20261219-005|TASK-20261219-005]] | Piped title | sam | Medium | | 2026-12-18 |';
  assert.deepEqual(splitMarkdownTableRow(piped), [
    '[[03 - Agents/Coordination/Tasks/TASK-20261219-005|TASK-20261219-005]]',
    'Piped title',
    'sam',
    'Medium',
    '',
    '2026-12-18',
  ]);

  const plain = '| [[03 - Agents/Coordination/Tasks/TASK-20261219-006]] | Plain title | lex | Low | | 2026-12-18 |';
  assert.deepEqual(splitMarkdownTableRow(plain)[0], '[[03 - Agents/Coordination/Tasks/TASK-20261219-006]]');

  const escapedText = '| TASK-20261219-007 | needs review \\| still open | lex | High | | 2026-12-18 |';
  assert.equal(splitMarkdownTableRow(escapedText)[1], 'needs review | still open');
});

test('wikilink helpers unescape pipes and extract targets', () => {
  assert.equal(
    unwikilink('[[03 - Agents/Coordination/Tasks/TASK-20261219-004\\|TASK-20261219-004]]'),
    'TASK-20261219-004'
  );
  assert.equal(unwikilink('[[Tasks/TASK-20261219-005|Shown title]]'), 'Shown title');
  assert.equal(unwikilink('[[Tasks/TASK-20261219-006]]'), 'Tasks/TASK-20261219-006');
  assert.equal(
    extractLink('[[03 - Agents/Coordination/Tasks/TASK-20261219-004\\|TASK-20261219-004]]'),
    '03 - Agents/Coordination/Tasks/TASK-20261219-004'
  );
  assert.equal(
    extractLink('[[03 - Agents/Coordination/Tasks/TASK-20261219-005|TASK-20261219-005]]'),
    '03 - Agents/Coordination/Tasks/TASK-20261219-005'
  );
  assert.equal(
    extractLink('[TASK-20261219-006](Tasks/TASK-20261219-006.md)'),
    'Tasks/TASK-20261219-006.md'
  );
});

test('parseMarkdownTable skips separators and parses mixed wikilink rows', () => {
  const rows = parseMarkdownTable([
    '| Task ID | Title | Agent | Priority | Deadline | Created |',
    '|---|---|---|---|---|---|',
    '| [[03 - Agents/Coordination/Tasks/TASK-20261219-004\\|TASK-20261219-004]] | Some title | lex | High | 2026-12-22 | luther |',
  ]);
  assert.equal(rows.length, 2);
  assert.equal(rows[1][0], '[[03 - Agents/Coordination/Tasks/TASK-20261219-004|TASK-20261219-004]]');
  assert.equal(rows[1][1], 'Some title');
});

test('escaped-pipe Task Board rows populate id, title, agent, priority, link, and docPath', async () => {
  const vault = tmpDir();
  writeVault(vault, BOARD, [
    '# Task Board',
    '',
    '## 📥 Inbox',
    '',
    '| Task ID | Title | Agent | Priority | Deadline | Created |',
    '|---|---|---|---|---|---|',
    '| [[03 - Agents/Coordination/Tasks/TASK-20261219-004\\|TASK-20261219-004]] | Some title | lex | High | 2026-12-22 | luther |',
    '| [[03 - Agents/Coordination/Tasks/TASK-20261219-005|TASK-20261219-005]] | Piped title | sam | Medium | | 2026-12-18 |',
    '| [[03 - Agents/Coordination/Tasks/TASK-20261219-006]] | Plain title | lex | Low | | 2026-12-18 |',
    '| TASK-20261219-007 | needs review \\| still open | lex | High | | 2026-12-18 |',
    '',
  ].join('\n'));

  for (const id of ['TASK-20261219-004', 'TASK-20261219-005', 'TASK-20261219-006', 'TASK-20261219-007']) {
    writeVault(vault, '03 - Agents/Coordination/Tasks/' + id + '.md', taskDoc(id, 'title: "' + id + '"\ntype: project', 'body'));
  }

  const reader = new VaultReader(vault);
  const board = await reader.getTaskBoard();
  const byId = Object.fromEntries(board.inbox.map(t => [t.taskId, t]));

  const escaped = byId['TASK-20261219-004'];
  assert.ok(escaped, 'escaped-pipe row is parsed');
  assert.equal(escaped.title, 'Some title');
  assert.equal(escaped.agent, 'lex');
  assert.equal(escaped.priority, 'High');
  assert.equal(escaped.link, '03 - Agents/Coordination/Tasks/TASK-20261219-004');
  assert.equal(escaped.docPath, '03 - Agents/Coordination/Tasks/TASK-20261219-004.md');
  assert.doesNotMatch(escaped.title, /\]\]/);
  assert.equal(escaped.deadline, '2026-12-22');

  const piped = byId['TASK-20261219-005'];
  assert.equal(piped.title, 'Piped title');
  assert.equal(piped.agent, 'sam');
  assert.equal(piped.priority, 'Medium');
  assert.equal(piped.link, '03 - Agents/Coordination/Tasks/TASK-20261219-005');
  assert.equal(piped.docPath, '03 - Agents/Coordination/Tasks/TASK-20261219-005.md');

  const plain = byId['TASK-20261219-006'];
  assert.equal(plain.title, 'Plain title');
  assert.equal(plain.agent, 'lex');
  assert.equal(plain.priority, 'Low');
  assert.equal(plain.link, '03 - Agents/Coordination/Tasks/TASK-20261219-006');
  assert.equal(plain.docPath, '03 - Agents/Coordination/Tasks/TASK-20261219-006.md');

  const textPipe = byId['TASK-20261219-007'];
  assert.equal(textPipe.title, 'needs review | still open');
  assert.equal(textPipe.agent, 'lex');
  assert.equal(textPipe.priority, 'High');
});

test('stuck count stays accurate when escaped-pipe in-progress rows are present', async () => {
  const vault = tmpDir();
  writeVault(vault, BOARD, [
    '# Task Board',
    '',
    '## 🔄 In Progress',
    '',
    '| Task ID | Title | Agent | Started | Deadline |',
    '|---|---|---|---|---|',
    '| [[03 - Agents/Coordination/Tasks/TASK-20261219-010\\|TASK-20261219-010]] | Fresh escaped row | lex | 2026-12-18 | 2026-12-30 |',
    '| [[03 - Agents/Coordination/Tasks/TASK-20261219-011\\|TASK-20261219-011]] | Stale escaped row | sam | 2026-12-01 | — |',
    '| [TASK-20261219-012](Tasks/TASK-20261219-012.md) | Fresh markdown row | lex | 2026-12-18 | 2026-12-30 |',
    '',
  ].join('\n'));

  for (const id of ['TASK-20261219-010', 'TASK-20261219-011', 'TASK-20261219-012']) {
    writeVault(vault, '03 - Agents/Coordination/Tasks/' + id + '.md', taskDoc(id, 'title: "' + id + '"\ntype: project', 'body'));
  }

  const reader = new VaultReader(vault);
  const board = await reader.getTaskBoard();
  assert.equal(board.inProgress.length, 3);

  const now = Date.parse('2026-12-19T17:00:00Z');
  board.inProgress.forEach(t => flagStuckTask(t, now, 5));
  const stuck = board.inProgress.filter(t => t.isStuck);

  const fresh = board.inProgress.find(t => t.taskId === 'TASK-20261219-010');
  const stale = board.inProgress.find(t => t.taskId === 'TASK-20261219-011');
  assert.equal(fresh.title, 'Fresh escaped row');
  assert.equal(fresh.agent, 'lex');
  assert.equal(fresh.created, '2026-12-18');
  assert.equal(fresh.deadline, '2026-12-30');
  assert.equal(fresh.isStuck, undefined);
  assert.equal(stale.title, 'Stale escaped row');
  assert.equal(stale.agent, 'sam');
  assert.equal(stale.created, '2026-12-01');
  assert.equal(stale.isStuck, true);
  assert.equal(stuck.length, 1);
  assert.equal(stuck[0].taskId, 'TASK-20261219-011');
});

test('boardSection done is excluded from standing.active', async () => {
  const vault = tmpDir();
  const today = new Date().toISOString().slice(0, 10);
  writeVault(vault, BOARD, [
    '# Task Board',
    '',
    '## 🔄 In Progress',
    '',
    '| Task ID | Title | Agent | Started | Deadline |',
    '|---|---|---|---|---|',
    '| [[03 - Agents/Coordination/Tasks/TASK-20261219-020\\|TASK-20261219-020]] | daily swarm security watch | west | ' + today + ' | — |',
    '',
    '## ✅ Done',
    '',
    '| Task ID | Title | Agent | Completed | Output |',
    '|---|---|---|---|---|',
    '| [[03 - Agents/Coordination/Tasks/TASK-20261219-021\\|TASK-20261219-021]] | daily leftover watch | lex | ' + today + ' | shipped |',
    '',
  ].join('\n'));

  writeVault(vault, '03 - Agents/Coordination/Tasks/TASK-20261219-020.md', taskDoc(
    'TASK-20261219-020',
    'title: "daily swarm security watch"\ntype: standing\nstanding_status: active\ncadence: daily',
    '## 📝 Progress Note — ' + today + '\n\nwatch clean\n'
  ));
  writeVault(vault, '03 - Agents/Coordination/Tasks/TASK-20261219-021.md', taskDoc(
    'TASK-20261219-021',
    'title: "daily leftover watch"\ntype: standing\nstanding_status: active\ncadence: daily',
    '## 📝 Progress Note — ' + today + '\n\nstill ran today\n'
  ));

  const reader = new VaultReader(vault);
  const board = await reader.getTaskBoard();

  assert.equal(board.standing.active.some(t => t.taskId === 'TASK-20261219-020'), true);
  assert.equal(board.standing.active.some(t => t.boardSection === 'done'), false);
  assert.equal(board.standing.active.some(t => t.taskId === 'TASK-20261219-021'), false);
  assert.equal(
    [...board.standing.scheduled, ...board.standing.active, ...board.standing.inactive]
      .some(t => t.boardSection === 'done' && t.standingStatus === 'active'),
    false
  );

  const doneStanding = [...board.standing.scheduled, ...board.standing.inactive]
    .find(t => t.taskId === 'TASK-20261219-021');
  assert.ok(doneStanding, 'explicit standing done row is classified without entering standing.active');
  assert.equal(doneStanding.boardSection, 'done');
  assert.notEqual(doneStanding.standingStatus, 'active');
});

test('backslash-space-pipe wikilink TASK-20261218-008 resolves link and docPath', async () => {
  const raw = '[[03 - Agents/Coordination/Tasks/TASK-20261218-008\\ | TASK-20261218-008]]';
  assert.equal(extractLink(raw), '03 - Agents/Coordination/Tasks/TASK-20261218-008');
  assert.doesNotMatch(extractLink(raw), /\\$/);
  assert.equal(unwikilink(raw), 'TASK-20261218-008');

  const vault = tmpDir();
  writeVault(vault, BOARD, [
    '# Task Board',
    '',
    '## 📥 Inbox',
    '',
    '| Task ID | Title | Agent | Priority | Deadline | Created |',
    '|---|---|---|---|---|---|',
    '| [[03 - Agents/Coordination/Tasks/TASK-20261218-008\\ | TASK-20261218-008]] | Live escaped space pipe | lex | High | 2026-12-22 | luther |',
    '',
  ].join('\n'));
  writeVault(
    vault,
    '03 - Agents/Coordination/Tasks/TASK-20261218-008.md',
    taskDoc('TASK-20261218-008', 'title: "Live escaped space pipe"\ntype: project', 'body')
  );

  const reader = new VaultReader(vault);
  const board = await reader.getTaskBoard();
  const task = board.inbox.find(t => t.taskId === 'TASK-20261218-008');
  assert.ok(task, 'TASK-20261218-008 is parsed');
  assert.equal(task.title, 'Live escaped space pipe');
  assert.equal(task.agent, 'lex');
  assert.equal(task.priority, 'High');
  assert.equal(task.link, '03 - Agents/Coordination/Tasks/TASK-20261218-008');
  assert.doesNotMatch(String(task.link), /\\/);
  assert.equal(task.docPath, '03 - Agents/Coordination/Tasks/TASK-20261218-008.md');
  assert.doesNotMatch(String(task.docPath), /\/\.md$/);
});

test('taskDocRel strips markdown link anchors before appending .md', () => {
  assert.equal(
    taskDocRel({ taskId: 'TASK-20261219-030', link: 'Tasks/TASK-20261219-030.md#notes' }),
    '03 - Agents/Coordination/Tasks/TASK-20261219-030.md'
  );
  assert.equal(
    taskDocRel({
      taskId: 'TASK-20261219-031',
      link: '03 - Agents/Coordination/Tasks/TASK-20261219-031.md#Summary',
    }),
    '03 - Agents/Coordination/Tasks/TASK-20261219-031.md'
  );
  assert.equal(
    taskDocRel({ taskId: 'TASK-20261219-032', link: 'Tasks/TASK-20261219-032#heading' }),
    '03 - Agents/Coordination/Tasks/TASK-20261219-032.md'
  );
});

test('splitMarkdownTableRow handles unclosed and nested wikilinks without crashing', () => {
  const unclosed = '| [[03 - Agents/Coordination/Tasks/TASK-UNCLOSED | leftover | title | agent |';
  let unclosedCells;
  assert.doesNotThrow(() => { unclosedCells = splitMarkdownTableRow(unclosed); });
  assert.deepEqual(unclosedCells, splitMarkdownTableRow(unclosed));
  assert.ok(Array.isArray(unclosedCells) && unclosedCells.length >= 1);
  assert.match(unclosedCells[0], /^\[\[03 - Agents\/Coordination\/Tasks\/TASK-UNCLOSED/);

  const nested = '| [[outer [[inner|alias]] | label]] | Nested title | lex | High |';
  let nestedCells;
  assert.doesNotThrow(() => { nestedCells = splitMarkdownTableRow(nested); });
  assert.deepEqual(nestedCells, splitMarkdownTableRow(nested));
  assert.equal(nestedCells[0], '[[outer [[inner|alias]] | label]]');
  assert.equal(nestedCells[1], 'Nested title');
  assert.equal(nestedCells[2], 'lex');
});

test('applyTaskTypes never leaves boardSection done in standing.active', () => {
  const board = {
    inbox: [],
    inProgress: [],
    parked: [],
    blocked: [],
    done: [{
      taskId: 'TASK-20261219-021',
      title: 'daily leftover watch',
      status: 'done',
    }],
  };
  applyTaskTypes(board, () => ({
    type: 'standing',
    typeSource: 'explicit',
    standingStatus: 'active',
  }));
  assert.deepEqual(board.standing.active.map(t => t.taskId), []);
  assert.equal(board.standing.active.some(t => t.boardSection === 'done'), false);
  assert.equal(board.standing.inactive[0].taskId, 'TASK-20261219-021');
  assert.equal(board.standing.inactive[0].boardSection, 'done');
  assert.equal(board.stats.standingActive, 0);
});
