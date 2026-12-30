'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const VaultReader = require('../lib/VaultReader');
const { redactText } = require('../lib/redact');

test('TASK-20261216-005 title is redacted like other returned task fields', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-title-redaction-'));
  try {
    const base = path.join(dir, '03 - Agents', 'Coordination');
    fs.mkdirSync(path.join(base, 'Tasks'), { recursive: true });
    const sha = '6a5f4b82bd01eb17b910dbd88cc8a8f06aab6801';
    const link = id => '[' + id + '](Tasks/' + id + '.md)';
    const board = [
      '# Task Board', '',
      '## Inbox', '| Task ID | Title | Agent | Priority | Deadline | Created |', '|---|---|---|---|---|---|',
      '| ' + link('TASK-20261216-006') + ' | Inbox ' + sha + ' | luther | High | | 2026-12-16 |', '',
      '## In Progress', '| Task ID | Title | Agent | Started | Deadline |', '|---|---|---|---|---|',
      '| ' + link('TASK-20261216-007') + ' | ' + ' ' + '| luther | 2026-12-16 | 2027-01-08 |', '',
      '## Done', '| Task ID | Title | Agent | Completed | Output |', '|---|---|---|---|---|',
      '| ' + link('TASK-20261216-005') + ' | Done, live. Overclaw main and live /api/version ' + sha + '. Rollback 690ee18. | luther | 2026-12-17 | |',
      '| ' + link('TASK-20261216-008') + ' | Normal title | luther | 2026-12-17 | |', '',
    ].join('\n');
    fs.writeFileSync(path.join(base, 'Task Board.md'), board);
    fs.writeFileSync(path.join(base, 'Tasks', 'TASK-20261216-005.md'),
      '# Task\nNext actor: Peter re-review of ' + sha + ', then merge.\n');
    fs.writeFileSync(path.join(base, 'Tasks', 'TASK-20261216-007.md'),
      '---\ntitle: Fallback ' + sha + '\nshort_name: Short ' + sha + '\n---\n# Task\n');
    const b = await new VaultReader(dir).getTaskBoard();
    assert.equal(b.done.find(t => t.taskId === 'TASK-20261216-005').title,
      'Done, live. Overclaw main and live /api/version [redacted]. Rollback 690ee18.');
    assert.equal(b.done.find(t => t.taskId === 'TASK-20261216-005').docNextActor,
      redactText('Peter re-review of ' + sha + ', then merge.').text.replace(/,$/, ''));
    assert.equal(b.inbox[0].title, 'Inbox [redacted]');
    assert.equal(b.inProgress[0].title, 'Fallback [redacted]');
    assert.equal(b.inProgress[0].shortName, 'Short [redacted]');
    assert.equal(b.done.find(t => t.taskId === 'TASK-20261216-008').title, 'Normal title');
    assert.equal(fs.readFileSync(path.join(base, 'Task Board.md'), 'utf8'), board);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
