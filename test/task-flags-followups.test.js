'use strict';
// TASK-20261230-021: remaining-gate wording, "no notes to keep", * bullets, list-then-plain.
const test = require('node:test');
const assert = require('node:assert/strict');
const F = require('../lib/taskFlags');

const NOW = Date.parse('2026-12-30T15:40:00Z');
function task(extra = {}) {
  return {
    taskId: 'TASK-20261201-001', title: 'Sample task', agent: 'peter', status: 'inProgress',
    created: '2026-12-01', deadline: '', ...extra,
  };
}

function flag(title) {
  const t = task({ title });
  F.flagStuckTask(t, NOW, 5);
  return t;
}

test('"Nothing left" and "No remaining items" count as nothing outstanding', () => {
  for (const gate of ['Nothing left', 'No remaining items', 'nothing left.', 'NO REMAINING ITEMS']) {
    const h = F.stuckHintsFromText('Remaining gate: ' + gate + '; Next actor: peter');
    assert.equal(h.remainingGate, '', gate);
    const t = flag('Idle work. Remaining gate: ' + gate + '. Next actor: peter.');
    assert.equal(t.isStuck, true, gate);
    assert.equal(t.remainingGate, null, gate);
  }
  const real = F.stuckHintsFromText('Remaining gate: approve the draft; Next actor: peter');
  assert.equal(real.remainingGate, 'approve the draft');
  const kept = flag('Idle work. Remaining gate: approve the draft. Next actor: peter.');
  assert.equal(kept.isStuck, true);
  assert.equal(kept.remainingGate, 'approve the draft');

  for (const title of [
    'Nothing left and open until 2027-03-01',
    'No remaining items and open until 2027-03-01',
    'Nothing left.\nOpen until 2027-03-01',
    'No remaining items.\nOpen until 2027-03-01',
  ]) {
    const t = flag(title);
    assert.equal(t.openUntil, '2027-03-01', title);
    assert.equal(t.isStuck, false, title);
  }
  for (const title of [
    'Nothing left unfinished and open until 2027-03-01',
    'No remaining items to review and open until 2027-03-01',
  ]) {
    const h = F.stuckHintsFromText(title);
    assert.equal(h.openUntil, '', title);
    assert.match(h.openUntilIssue, /Negated/, title);
    assert.equal(flag(title).isStuck, true, title);
  }
});

test('"No notes to keep" does not cancel a real date', () => {
  for (const title of [
    'No notes to keep\nOpen until 2027-03-01',
    'No notes to keep. Open until 2027-03-01',
    'No notes to keep and open until 2027-03-01',
    '- No notes to keep\nOpen until 2027-03-01',
    '* No notes to keep\nOpen until 2027-03-01',
  ]) {
    const t = flag(title);
    assert.equal(t.openUntil, '2027-03-01', title);
    assert.equal(t.isStuck, false, title);
    assert.ok(!t.quietNotes || !t.quietNotes.some(n => /Negated/.test(n)), title);
  }
  for (const title of [
    'Do not keep this open until 2027-03-01',
    'No notes to keep this open until 2027-03-01',
    'Do not keep this\nopen until 2027-03-01',
  ]) {
    const h = F.stuckHintsFromText(title);
    assert.equal(h.openUntil, '', title);
    assert.match(h.openUntilIssue, /Negated/, title);
    assert.equal(flag(title).isStuck, true, title);
  }
});

test('* bullets are treated the same as - bullets', () => {
  for (const title of [
    '* Not urgent\n* Open until 2027-03-01',
    '- Not urgent\n- Open until 2027-03-01',
    '* Do not keep this\n* Open until 2027-03-01',
    '- Do not keep this\n- Open until 2027-03-01',
    '* Open until 2027-03-01',
    '- Open until 2027-03-01',
  ]) {
    const t = flag(title);
    assert.equal(t.openUntil, '2027-03-01', title);
    assert.equal(t.isStuck, false, title);
  }
  for (const title of [
    '* Do not keep this open until 2027-03-01',
    '- Do not keep this open until 2027-03-01',
  ]) {
    const h = F.stuckHintsFromText(title);
    assert.equal(h.openUntil, '', title);
    assert.match(h.openUntilIssue, /Negated/, title);
    assert.equal(flag(title).isStuck, true, title);
  }
});

test('a list item directly above a plain line does not carry its negation', () => {
  for (const title of [
    '- Do not keep this\nOpen until 2027-03-01',
    '* Do not keep this\nOpen until 2027-03-01',
    '- Not urgent\nOpen until 2027-03-01',
    '* Not urgent\nOpen until 2027-03-01',
    '- This task is not\nOpen until 2027-03-01',
    '* This task is not\nOpen until 2027-03-01',
  ]) {
    const t = flag(title);
    assert.equal(t.openUntil, '2027-03-01', title);
    assert.equal(t.isStuck, false, title);
  }
  for (const title of [
    'This task is not\nopen until 2027-03-01',
    'Do not keep this\nopen until 2027-03-01',
  ]) {
    const h = F.stuckHintsFromText(title);
    assert.equal(h.openUntil, '', title);
    assert.match(h.openUntilIssue, /Negated/, title);
    assert.equal(flag(title).isStuck, true, title);
  }
});
