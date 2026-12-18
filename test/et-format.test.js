
'use strict';

// TASK-20261218-009 (a): one shared ET formatter for alert dates, API and UI.
// Peter saw the date-only 12/14 Lex alert render as "Dec 13 7 PM".

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const et = require('../public/et-format');
const triage = require('../lib/alertTriage');

const ROOT = path.join(__dirname, '..');

test('date-only 2026-12-14 renders as Dec 14 ET, never Dec 13 7 PM', () => {
  assert.equal(et.formatAlertET('2026-12-14'), 'Dec 14 ET');
  assert.doesNotMatch(et.formatAlertET('2026-12-14'), /Dec 13|PM/);
  assert.equal(et.parseAlertDate('2026-12-14').precision, 'day');
  assert.equal(et.formatAlertET('2026-07-04'), 'Jul 4 ET');
  assert.equal(et.formatAlertET('2026-01-01'), 'Jan 1 ET');
});

test('date-only labels do not depend on the process or browser time zone', () => {
  const src = fs.readFileSync(path.join(ROOT, 'public', 'et-format.js'), 'utf8');
  for (const tz of ['UTC', 'America/Los_Angeles', 'Asia/Tokyo', 'Pacific/Kiritimati']) {
    const ctx = { Intl, Date };
    vm.createContext(ctx);
    // Run the shared file as a browser script under another zone.
    const prev = process.env.TZ;
    process.env.TZ = tz;
    try {
      vm.runInContext(src, ctx);
      assert.equal(ctx.OverclawET.formatAlertET('2026-12-14'), 'Dec 14 ET', tz);
      assert.equal(ctx.OverclawET.formatAlertET('2026-12-18T06:24'), 'Dec 18, 06:24 AM ET', tz);
    } finally {
      process.env.TZ = prev;
    }
  }
});

test('ISO timestamps render in ET with an explicit ET label', () => {
  assert.equal(et.formatAlertET('2026-12-18T06:24'), 'Dec 18, 06:24 AM ET');
  assert.equal(et.formatAlertET('2026-12-12T12:05'), 'Dec 12, 12:05 PM ET');
  assert.equal(et.formatAlertET('2026-12-14T23:30:00-05:00'), 'Dec 14, 11:30 PM ET');
  // An explicit UTC instant is converted to ET (7 PM EST the evening before).
  assert.equal(et.formatAlertET('2026-12-14T00:00:00Z'), 'Dec 13, 07:00 PM ET');
  // Summer: EDT is UTC-4.
  assert.equal(et.formatAlertET('2026-07-04T16:00:00Z'), 'Jul 4, 12:00 PM ET');
  assert.equal(et.formatAlertET('2026-12-15T00:30'), 'Dec 15, 12:30 AM ET');
});

test('empty and unreadable alert dates', () => {
  assert.equal(et.formatAlertET(''), 'never');
  assert.equal(et.formatAlertET(null), 'never');
  assert.equal(et.formatAlertET('', ''), '');
  assert.equal(et.formatAlertET('not a date'), 'not a date');
  assert.equal(et.formatAlertET('2026-02-30'), '2026-02-30');
});

test('API alert rows carry dateET and resolvedAtET from the shared formatter', () => {
  const lex = triage.enrichAlertRow({ date: '2026-12-14', filename: '2026-12-14-2000-prompts-table-not-live.md' }, { fm: {} });
  assert.equal(lex.dateET, 'Dec 14 ET');
  assert.equal(lex.dateET, et.formatAlertET(lex.date));
  assert.equal(lex.resolvedAtET, null);
  const peter = triage.enrichAlertRow({ date: '2026-12-18T06:24' }, { fm: {} });
  assert.equal(peter.dateET, 'Dec 18, 06:24 AM ET');
  const closed = triage.enrichAlertRow({ date: '2026-12-12T12:05', isResolved: true, resolvedAt: '2026-12-15' }, { fm: {} });
  assert.equal(closed.resolvedAtET, 'Dec 15 ET');
  assert.equal(triage.formatAlertET, et.formatAlertET);
});

test('/swarm UI loads the same shared formatter and prefers the API ET labels', () => {
  const view = fs.readFileSync(path.join(ROOT, 'views', 'swarm.ejs'), 'utf8');
  assert.match(view, /<script src="\/et-format\.js/);
  assert.ok(view.indexOf('/et-format.js') < view.indexOf('function fmtDate'), 'formatter loads before fmtDate');
  assert.match(view, /window\.OverclawET\.formatAlertET/);
  assert.match(view, /esc\(a\.dateET \|\| fmtDate\(a\.date\)\)/);
  assert.doesNotMatch(view, /new Date\(str\)\.toLocaleString/);
});
