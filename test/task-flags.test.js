'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { flagStuckTask, etDay, dayDiff, parseTaskDay } = require('../lib/taskFlags');

// 2026-12-04 10:35 AM ET (15:35Z) and edges of that ET day.
const NOON_DEC4 = Date.parse('2026-12-04T15:35:00Z');
const START_DEC4 = Date.parse('2026-12-04T05:00:00Z'); // 00:00 ET
const LAST_MS_DEC4 = Date.parse('2026-12-05T04:59:59Z'); // 23:59:59 ET
const START_DEC5 = Date.parse('2026-12-05T05:00:00Z'); // 00:00 ET

test('etDay uses the America/New_York calendar day', () => {
  assert.equal(etDay(NOON_DEC4), '2026-12-04');
  assert.equal(etDay(START_DEC4), '2026-12-04');
  assert.equal(etDay(START_DEC4 - 1), '2026-12-03');
  assert.equal(etDay(LAST_MS_DEC4), '2026-12-04');
  assert.equal(etDay(START_DEC5), '2026-12-05');
  // DST: 2026-07-04 01:00 ET is 05:00Z
  assert.equal(etDay(Date.parse('2026-07-04T03:30:00Z')), '2026-07-03');
});

test('dayDiff counts whole calendar days', () => {
  assert.equal(dayDiff('2026-12-04', '2026-12-04'), 0);
  assert.equal(dayDiff('2026-12-03', '2026-12-04'), 1);
  assert.equal(dayDiff('2026-11-30', '2026-12-04'), 4);
  assert.equal(dayDiff('2026-12-31', '2026-12-30'), -1);
});

test('parseTaskDay reads board date cells', () => {
  assert.equal(parseTaskDay('2026-12-04'), '2026-12-04');
  assert.equal(parseTaskDay('2026-12-04 5:00 PM ET'), '2026-12-04');
  assert.equal(parseTaskDay('\u2014'), null);
  assert.equal(parseTaskDay(''), null);
  assert.equal(parseTaskDay('soon'), null);
});

test('a task due today is not overdue or stuck, at any time of the ET day', () => {
  for (const now of [START_DEC4, NOON_DEC4, LAST_MS_DEC4]) {
    const t = { deadline: '2026-12-04', created: '2026-12-04' };
    flagStuckTask(t, now);
    assert.equal(t.isOverdue, undefined, 'isOverdue at ' + now);
    assert.equal(t.isStuck, undefined, 'isStuck at ' + now);
    assert.equal(t.overdueDays, undefined);
    assert.equal(t.stuckReason, undefined);
  }
});

test('a task is overdue by 1d once its deadline day has ended in ET', () => {
  const t = { deadline: '2026-12-04', created: '2026-12-04' };
  flagStuckTask(t, START_DEC5);
  assert.equal(t.isOverdue, true);
  assert.equal(t.isStuck, true);
  assert.equal(t.overdueDays, 1);
  assert.match(t.stuckReason, /^Overdue by 1d \(deadline was 2026-12-04\)$/);
});

test('overdueDays grows by calendar day', () => {
  const t = { deadline: '2026-12-01' };
  flagStuckTask(t, NOON_DEC4);
  assert.equal(t.overdueDays, 3);
  assert.equal(t.isOverdue, true);
});

test('a future deadline or no deadline is never overdue', () => {
  const a = { deadline: '2026-12-09', created: '2026-12-03' };
  const b = { deadline: '\u2014', created: '2026-12-03' };
  const c = { created: '2026-12-03' };
  for (const t of [a, b, c]) {
    flagStuckTask(t, NOON_DEC4);
    assert.equal(t.isOverdue, undefined);
    assert.equal(t.isStuck, undefined);
  }
});

test('stale: stuck only when started more than the threshold days ago', () => {
  const edge = { created: '2026-11-29' }; // 5 calendar days ago
  flagStuckTask(edge, NOON_DEC4, 5);
  assert.equal(edge.isStuck, undefined);
  const old = { created: '2026-11-28' }; // 6 days ago
  flagStuckTask(old, NOON_DEC4, 5);
  assert.equal(old.isStuck, true);
  assert.equal(old.isStale, true);
  assert.equal(old.staleDays, 6);
  assert.equal(old.isOverdue, undefined);
  assert.match(old.stuckReason, /^No activity for 6d/);
});

test('stale is not affected by the time of day', () => {
  for (const now of [START_DEC4, LAST_MS_DEC4]) {
    const t = { created: '2026-11-29' };
    flagStuckTask(t, now, 5);
    assert.equal(t.isStuck, undefined);
  }
});

test('standing tasks are never flagged', () => {
  const a = { type: 'standing', deadline: '2026-01-01', created: '2026-01-01' };
  const b = { status: 'standing', deadline: '2026-01-01' };
  flagStuckTask(a, NOON_DEC4);
  flagStuckTask(b, NOON_DEC4);
  assert.equal(a.isStuck, undefined);
  assert.equal(b.isStuck, undefined);
  assert.doesNotThrow(() => flagStuckTask(null, NOON_DEC4));
});
