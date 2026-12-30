'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const F = require('../lib/taskFlags');

const NOW = Date.parse('2026-12-30T15:40:00Z');
function task(extra = {}) {
  return { taskId: 'TASK-20261201-001', title: 'Sample task', agent: 'peter', status: 'inProgress',
    created: '2026-12-01', deadline: '', ...extra };
}

test('a negative word in a separate earlier clause does not negate open until', () => {
  for (const title of [
    'No blockers and open until 2027-03-01',
    'Nothing urgent and this is open until 2027-03-01',
    'No blockers: open until 2027-03-01',
    'Not urgent.\nOpen until 2027-03-01',
    '- Not urgent\n- Open until 2027-03-01',
    '## Not started\nOpen until 2027-03-01',
    '## Not started\n\nOpen until 2027-03-01',
    '## Do not leave this\nOpen until 2027-03-01',
    'Not started\nOpen until 2027-03-01',
    'No blockers\nThis is open until 2027-03-01',
    '| Not started |\nopen until 2027-03-01',
    'Do not keep the old branch.\nOpen until 2027-03-01',
    'Not finished and open until 2027-03-01',
    "Can't start yet and open until 2027-03-01",
    'Never leave this unfinished and this is open until 2027-03-01',
  ]) {
    const t = task({ title });
    F.flagStuckTask(t, NOW, 5);
    assert.equal(t.openUntil, '2027-03-01', title);
    assert.equal(t.isStuck, false, title);
    assert.ok(!t.quietNotes || !t.quietNotes.some(n => /Negated/.test(n)), title);
  }
});

test('a negation on the preceding line of the same sentence applies to open until', () => {
  for (const title of [
    'This task is not\nopen until 2027-03-01',
    'This task is not\r\nopen until 2027-03-01',
    "It won't be\n**open until** 2027-03-01",
    'Do not\nkeep this open until 2027-03-01',
    'No blockers and do not keep this open until 2027-03-01',
    'We should not leave this task\nopen until 2027-03-01',
    'Never leave this unfinished and open until 2027-03-01',
    'Do not leave this unfinished and\nopen until 2027-03-01',
    'This must not be unfinished and open until 2027-03-01',
    'Avoid leaving this open until 2027-03-01',
  ]) {
    const h = F.stuckHintsFromText(title);
    assert.equal(h.openUntil, '', title);
    assert.match(h.openUntilIssue, /Negated/, title);
  }
});

test('repeated open-until text is parsed within a generous time limit', () => {
  const repeated = 'open until '.repeat(3000);
  const start = performance.now();
  const h = F.stuckHintsFromText(repeated);
  const h2 = F.stuckHintsFromText('x open until 2027-03-01 ' + repeated);
  const h3 = F.stuckHintsFromText('open until\n'.repeat(3000) + 'open until 2027-03-02');
  const elapsed = performance.now() - start;
  assert.equal(h.openUntil, '');
  assert.match(h.openUntilIssue, /unclear/);
  assert.equal(h2.openUntil, '2027-03-01');
  assert.equal(h3.openUntil, '2027-03-02');
  assert.ok(elapsed < 10000, 'parsing took ' + elapsed + ' ms');

  // Leading markup must not let a date cut at the scan boundary become another date.
  const cut = '**' + '_'.repeat(148) + '2027-03-011';
  assert.equal(F.stuckHintsFromText('open until ' + cut).openUntil, '');
});

test('waiting row hides its inactivity note until the follow-up date passes', () => {
  const original = task({
    taskId: 'TASK-20261202-003',
    title: 'Accupac deal. Waiting on Accupac (not Jimmy).',
    created: '2026-12-02',
    deadline: '2027-01-08',
    docUpdateDays: ['2026-12-04'],
  });
  for (const day of ['2026-12-30', '2027-01-07', '2027-01-08']) {
    const t = { ...original };
    F.flagStuckTask(t, Date.parse(day + 'T16:00:00Z'), 5);
    assert.equal(t.quietNotes, undefined, day);
    assert.equal(t.isWaiting, true, day);
  }
  const overdue = { ...original };
  F.flagStuckTask(overdue, Date.parse('2027-01-09T16:00:00Z'), 5);
  assert.equal(overdue.isStuck, true);
  assert.equal(overdue.stuckClass, 'overdue');

  // A separate follow-up can pass while the final deadline is still ahead.
  const separate = { ...original, followUpDate: '2027-01-02' };
  const before = { ...separate };
  F.flagStuckTask(before, NOW, 5);
  assert.equal(before.quietNotes, undefined);
  const after = { ...separate };
  F.flagStuckTask(after, Date.parse('2027-01-03T16:00:00Z'), 5);
  assert.deepEqual(after.quietNotes, ['No recent activity for 30 days']);
  assert.equal(after.isStuck, true);
  assert.equal(after.stuckClass, 'waiting');

  const far = { ...original, deadline: '2027-09-01' };
  F.flagStuckTask(far, NOW, 5);
  assert.equal(far.quietNotes.length, 1);
  assert.match(far.quietNotes[0], /far off/);
});
