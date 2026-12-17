/**
 * TASK-20261216-005: heartbeat-error alert triage
 * - same job OK closes (superseded)
 * - newer error stays open
 * - different job stays open
 * - resolved frontmatter shows resolved
 * - 72h tag when no newer heartbeat
 */
const { describe, it, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const VaultReader = require('../lib/VaultReader');
const {
  deriveAlertOwner,
  computeAgeHours,
  enrichAlertRow,
  summarizeAlertCounts,
  isOkHeartbeat,
  OWNER_CHECK_HOURS,
} = require('../lib/alertTriage');
const { buildSummaryPayload, SUMMARY_SIZE_BUDGET } = require('../lib/swarmSummary');

function writeHb(dir, rel, body) {
  const full = path.join(dir, '08 - QA-and-Monitoring', 'Heartbeats', rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, body);
}

function hb({ job, status, errors, date, extra = '' }) {
  return [
    '---',
    `job: ${job}`,
    `status: ${status}`,
    errors != null ? `errors: ${errors}` : 'errors: none',
    extra,
    '---',
    '',
    'body',
    '',
  ].filter(Boolean).join('\n');
}

describe('alert triage helpers', () => {
  it('deriveAlertOwner prefers frontmatter, then subAgent, then machine', () => {
    assert.equal(deriveAlertOwner({ machine: 'Lex', subAgent: null }, { agent: 'Lex' }), 'Lex');
    assert.equal(deriveAlertOwner({ machine: 'Grok-Bot', subAgent: 'Jathan' }, {}), 'Jathan');
    assert.equal(deriveAlertOwner({ machine: 'Lex', subAgent: null }, {}), 'Lex');
  });

  it('computeAgeHours and 72h needs-owner-check', () => {
    const now = Date.parse('2026-12-17T12:00:00-05:00');
    const age = computeAgeHours('2026-12-14T12:00', now);
    assert.ok(age >= 72);
    const row = enrichAlertRow({
      date: '2026-12-14T12:00',
      machine: 'Lex',
      isResolved: false,
      resolutionStatus: null,
    }, { nowMs: now, hasNewerOk: false, hasNewerHeartbeat: false, fm: {} });
    assert.equal(row.needsOwnerCheck, true);
    assert.ok(row.ageHours >= OWNER_CHECK_HOURS);

    const fresher = enrichAlertRow({
      date: '2026-12-14T12:00',
      machine: 'Lex',
      isResolved: false,
    }, { nowMs: now, hasNewerOk: false, hasNewerHeartbeat: true, fm: {} });
    assert.equal(fresher.needsOwnerCheck, false);
  });

  it('enrichAlertRow marks superseded when hasNewerOk', () => {
    const row = enrichAlertRow({
      date: '2026-12-14',
      machine: 'Lex',
      isResolved: false,
      resolutionStatus: null,
    }, { hasNewerOk: true, hasNewerHeartbeat: true, fm: { agent: 'Lex' } });
    assert.equal(row.isResolved, true);
    assert.equal(row.resolutionStatus, 'superseded');
    assert.equal(row.resolvedBy, 'newer-ok-heartbeat');
    assert.equal(row.owner, 'Lex');
  });

  it('isOkHeartbeat accepts success with benign delivery', () => {
    assert.equal(isOkHeartbeat({ status: 'success', errors: 'none', delivery_status: 'ok' }), true);
    assert.equal(isOkHeartbeat({ status: 'error', errors: 'boom' }), false);
  });

  it('summarizeAlertCounts splits open / superseded / resolved', () => {
    assert.deepEqual(summarizeAlertCounts([
      { isResolved: false },
      { isResolved: true, resolutionStatus: 'superseded' },
      { isResolved: true, resolutionStatus: 'closed' },
      { isResolved: true, resolutionStatus: 'closed', resolvedBy: 'peter' },
    ]), { open: 1, superseded: 1, resolved: 2 });
  });
});

test('same job OK supersedes older error; newer error stays open; different job stays open', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-triage-'));
  const nowMs = Date.parse('2026-12-17T12:00:00-05:00');

  // Same job: error then OK → superseded
  writeHb(dir, 'Lex/2026-12-14-2000-prompts-table-not-live.md', hb({
    job: '2000-prompts-table-not-live',
    status: 'error',
    errors: '"merge != deploy"',
  }));
  writeHb(dir, 'Lex/2026-12-16-09-00-2000-prompts-table-not-live.md', hb({
    job: '2000-prompts-table-not-live',
    status: 'success',
    errors: 'none',
    extra: 'delivery_status: ok',
  }));

  // Same job: two errors, no OK → latest (and older) stay open
  writeHb(dir, 'Grok-Bot/Jathan/2026-12-12-12-05-here2fish-ahrefs-audit.md', hb({
    job: 'here2fish-ahrefs-audit',
    status: 'error',
    errors: '"Ahrefs: Insufficient plan"',
  }));
  writeHb(dir, 'Grok-Bot/Jathan/2026-12-15-08-00-here2fish-ahrefs-audit.md', hb({
    job: 'here2fish-ahrefs-audit',
    status: 'error',
    errors: '"Ahrefs still blocked"',
  }));

  // Different job error for Lex — stays open even if prompts OK landed
  writeHb(dir, 'Lex/2026-12-15-10-00-other-job.md', hb({
    job: 'other-job',
    status: 'error',
    errors: '"unrelated failure"',
  }));

  const alerts = await new VaultReader(dir).getAlerts({ recentDays: 14, nowMs });
  const byType = (t) => alerts.filter(a => a.type === t);

  const prompts = byType('2000 prompts table not live');
  assert.ok(prompts.length >= 1, 'prompts alerts present');
  assert.ok(prompts.every(a => a.isResolved && a.resolutionStatus === 'superseded'),
    'prompts errors superseded by later OK');
  assert.equal(prompts[0].owner, 'Lex');

  const ahrefs = byType('here2fish ahrefs audit');
  assert.ok(ahrefs.some(a => !a.isResolved), 'ahrefs stays open when newer run is also error');
  assert.ok(ahrefs.every(a => a.owner === 'Jathan'));
  assert.ok(!ahrefs.some(a => a.resolutionStatus === 'superseded'),
    'error after error does not supersede');

  const other = byType('other job');
  assert.equal(other.length, 1);
  assert.equal(other[0].isResolved, false);
  assert.equal(other[0].owner, 'Lex');
});

test('resolved frontmatter shows resolved by X', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-triage-res-'));
  const nowMs = Date.parse('2026-12-17T12:00:00-05:00');
  writeHb(dir, 'Grok-Bot/Peter/2026-12-16-08-00-known-limit.md', [
    '---',
    'job: known-limit',
    'status: error',
    'errors: known gap',
    'resolved: true',
    'resolved_at: 2026-12-16T10:00:00-05:00',
    'resolved_by: peter',
    'resolution_status: closed',
    'resolution_note: "Tracked by Gunny."',
    '---',
    '',
  ].join('\n'));

  const alerts = await new VaultReader(dir).getAlerts({ recentDays: 7, nowMs });
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].isResolved, true);
  assert.equal(alerts[0].resolvedBy, 'peter');
  assert.equal(alerts[0].resolutionStatus, 'closed');
  assert.match(alerts[0].resolutionNote || '', /Tracked by Gunny/);
  assert.equal(alerts[0].owner, 'Peter');
});

test('summary alertCounts and size budget with triage fields', () => {
  const alerts = [
    { isResolved: false, owner: 'Lex', ageHours: 80, needsOwnerCheck: true, alertDetail: 'x' },
    { isResolved: true, resolutionStatus: 'superseded', owner: 'Lex' },
    { isResolved: true, resolutionStatus: 'closed', resolvedBy: 'peter' },
  ];
  const payload = buildSummaryPayload({
    taskBoard: { inbox: [], inProgress: [], blocked: [], parked: [], done: [], notes: [], stats: {} },
    agents: [],
    heatmap: { days: [], agents: [] },
    alerts,
    lastHeartbeat: {},
    brainStats: null,
    brainActivity: [],
  });
  assert.deepEqual(payload.alertCounts, { open: 1, superseded: 1, resolved: 1 });
  assert.ok(Buffer.byteLength(JSON.stringify(payload)) < SUMMARY_SIZE_BUDGET);
});

test('review fix: no supersede across Grok-Bot agents that share a filename slug', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-triage-xagent-'));
  const nowMs = Date.parse('2026-12-17T12:00:00-05:00');
  writeHb(dir, 'Grok-Bot/Brad/2026-12-14-03-40-gunny-brief.md', hb({
    job: 'gunny-brief', status: 'error', errors: '"brad brief failed"',
  }));
  writeHb(dir, 'Grok-Bot/Alec/2026-12-16-03-40-gunny-brief.md', hb({
    job: 'gunny-brief', status: 'success', errors: 'none', extra: 'delivery_status: ok',
  }));
  const alerts = await new VaultReader(dir).getAlerts({ recentDays: 14, nowMs });
  const brad = alerts.filter(a => a.relPath.startsWith('Grok-Bot/Brad/'));
  assert.equal(brad.length, 1);
  assert.equal(brad[0].isResolved, false, 'another agent\'s OK must not supersede');
});

test('review fix: same agent and same frontmatter job supersedes across different slugs; earlier same-day OK does not', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-triage-job-'));
  const nowMs = Date.parse('2026-12-17T12:00:00-05:00');
  writeHb(dir, 'Lex/2026-12-14-2000-prompts-table-not-live.md', hb({
    job: 'prompts-table', status: 'error', errors: '"not live"',
    extra: 'timestamp: 2026-12-14T20:00:00-05:00',
  }));
  writeHb(dir, 'Lex/2026-12-16-09-00-prompts-table-deployed.md', hb({
    job: 'prompts-table', status: 'success', errors: 'none',
    extra: 'delivery_status: ok\ntimestamp: 2026-12-16T09:00:00-05:00',
  }));
  // Same day, earlier than the error, date-only filename: must not supersede.
  writeHb(dir, 'Lex/2026-12-14-prompts-table-build.md', hb({
    job: 'prompts-table', status: 'success', errors: 'none',
    extra: 'delivery_status: ok\ntimestamp: 2026-12-14T09:00:00-05:00',
  }));
  const alerts = await new VaultReader(dir).getAlerts({ recentDays: 14, nowMs });
  const err = alerts.find(a => a.filename === '2026-12-14-2000-prompts-table-not-live.md');
  assert.ok(err, 'error row present');
  assert.equal(err.isResolved, true);
  assert.equal(err.resolutionStatus, 'superseded');

  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-triage-earlier-'));
  writeHb(dir2, 'Lex/2026-12-14-2000-prompts-table-not-live.md', hb({
    job: 'prompts-table', status: 'error', errors: '"not live"',
    extra: 'timestamp: 2026-12-14T20:00:00-05:00',
  }));
  writeHb(dir2, 'Lex/2026-12-14-prompts-table-build.md', hb({
    job: 'prompts-table', status: 'success', errors: 'none',
    extra: 'delivery_status: ok\ntimestamp: 2026-12-14T09:00:00-05:00',
  }));
  const a2 = await new VaultReader(dir2).getAlerts({ recentDays: 14, nowMs });
  const e2 = a2.find(a => a.filename === '2026-12-14-2000-prompts-table-not-live.md');
  assert.ok(e2);
  assert.equal(e2.isResolved, false, 'earlier same-day OK is not newer');
});

// ---- Peter review fixes (2026-12-17) ----
const { heartbeatTime, provablyLater, parseHeartbeatTime } = require('../lib/alertTriage');

test('peter: same "-heartbeat" slug, different frontmatter jobs: later OK does not supersede', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-peter-slug-'));
  const nowMs = Date.parse('2026-12-17T12:00:00-05:00');
  writeHb(dir, 'Grok-Bot/Peter/2026-12-16-10-00-heartbeat.md', hb({
    job: 'siggy-deploy-watch', status: 'error', errors: '"deploy failed"',
    extra: 'timestamp: 2026-12-16T10:00:00-05:00',
  }));
  writeHb(dir, 'Grok-Bot/Peter/2026-12-16-11-00-heartbeat.md', hb({
    job: 'ship-list', status: 'success', errors: 'none',
    extra: 'delivery_status: ok\ntimestamp: 2026-12-16T11:00:00-05:00',
  }));
  const alerts = await new VaultReader(dir).getAlerts({ recentDays: 14, nowMs });
  const err = alerts.find(a => a.filename === '2026-12-16-10-00-heartbeat.md');
  assert.ok(err, 'error row present');
  assert.equal(err.isResolved, false, 'different job must not supersede');
});

test('peter: no slug, different frontmatter jobs: later OK does not supersede', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-peter-noslug-'));
  const nowMs = Date.parse('2026-12-17T12:00:00-05:00');
  writeHb(dir, 'Grok-Bot/Luther/2026-12-16-10-00.md', hb({
    job: 'job-alpha', status: 'error', errors: '"alpha failed"',
    extra: 'timestamp: 2026-12-16T10:00:00-05:00',
  }));
  writeHb(dir, 'Grok-Bot/Luther/2026-12-16-11-00.md', hb({
    job: 'job-beta', status: 'success', errors: 'none',
    extra: 'delivery_status: ok\ntimestamp: 2026-12-16T11:00:00-05:00',
  }));
  const alerts = await new VaultReader(dir).getAlerts({ recentDays: 14, nowMs });
  const err = alerts.find(a => a.filename === '2026-12-16-10-00.md');
  assert.ok(err, 'error row present');
  assert.equal(err.isResolved, false, 'different job must not supersede');
});

test('peter: no slug, no frontmatter job: generic slug never matches', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-peter-generic-'));
  const nowMs = Date.parse('2026-12-17T12:00:00-05:00');
  writeHb(dir, 'Lex/2026-12-15-10-00.md', hb({ job: '', status: 'error', errors: '"failed"' }));
  writeHb(dir, 'Lex/2026-12-16-11-00.md', hb({ job: '', status: 'success', errors: 'none', extra: 'delivery_status: ok' }));
  const alerts = await new VaultReader(dir).getAlerts({ recentDays: 14, nowMs });
  const err = alerts.find(a => a.filename === '2026-12-15-10-00.md');
  assert.ok(err, 'error row present');
  assert.equal(err.isResolved, false);
});

test('peter: date-only error with no timestamp is not superseded by an earlier same-day OK', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-peter-sameday-'));
  const nowMs = Date.parse('2026-12-17T12:00:00-05:00');
  // Error filename carries a time in its name but no frontmatter time; date-only OK earlier that day.
  writeHb(dir, 'Lex/2026-12-15-sync-job.md', hb({
    job: 'sync-job', status: 'success', errors: 'none',
    extra: 'delivery_status: ok\ntimestamp: 2026-12-15T09:00:00-05:00',
  }));
  writeHb(dir, 'Lex/2026-12-15-sync-job-error.md', hb({ job: 'sync-job', status: 'error', errors: '"sync failed"' }));
  const alerts = await new VaultReader(dir).getAlerts({ recentDays: 14, nowMs });
  const err = alerts.find(a => a.filename === '2026-12-15-sync-job-error.md');
  assert.ok(err, 'error row present');
  // Different slug, same job: order between the date-only error and the same-day OK is unprovable.
  assert.equal(err.isResolved, false, 'unprovable order leaves the alert open');

  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-peter-sameday2-'));
  writeHb(dir2, 'Lex/2026-12-15-sync-job.md', hb({ job: 'sync-job', status: 'error', errors: '"sync failed"' }));
  writeHb(dir2, 'Lex/2026-12-15-09-00-sync-job.md', hb({
    job: 'sync-job', status: 'success', errors: 'none',
    extra: 'delivery_status: ok\ntimestamp: 2026-12-15T09:00:00-05:00',
  }));
  const a2 = await new VaultReader(dir2).getAlerts({ recentDays: 14, nowMs });
  const e2 = a2.find(a => a.filename === '2026-12-15-sync-job.md');
  assert.ok(e2);
  assert.equal(e2.isResolved, false, 'date-only error is not cleared by a same-day OK');

  // Next-day OK is provably later and does supersede.
  const dir3 = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-peter-nextday-'));
  writeHb(dir3, 'Lex/2026-12-15-sync-job.md', hb({ job: 'sync-job', status: 'error', errors: '"sync failed"' }));
  writeHb(dir3, 'Lex/2026-12-16-09-00-sync-job.md', hb({
    job: 'sync-job', status: 'success', errors: 'none',
    extra: 'delivery_status: ok\ntimestamp: 2026-12-16T09:00:00-05:00',
  }));
  const a3 = await new VaultReader(dir3).getAlerts({ recentDays: 14, nowMs });
  const e3 = a3.find(a => a.filename === '2026-12-15-sync-job.md');
  assert.equal(e3.isResolved, true);
  assert.equal(e3.resolutionStatus, 'superseded');
});

test('peter: age uses frontmatter time, and date-only names are New York midnight', async () => {
  // Lex 12/14 20:00 ET alert at 12/17 06:00 ET is about 58h, not 83h.
  const nowMs = Date.parse('2026-12-17T06:00:00-05:00');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-peter-age-'));
  writeHb(dir, 'Lex/2026-12-14-2000-prompts-table-not-live.md', hb({
    job: 'prompts-table-not-live', status: 'partial', errors: '"merge != deploy"',
    extra: 'timestamp: 2026-12-14T20:00:00-05:00',
  }));
  const alerts = await new VaultReader(dir).getAlerts({ recentDays: 14, nowMs });
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].ageHours, 58);
  assert.equal(alerts[0].needsOwnerCheck, false, '58h is under the 72h tag');

  // Date-only filename, no frontmatter time: NY midnight, not UTC midnight.
  assert.equal(new Date(parseHeartbeatTime('2026-12-14').ms).toISOString(), '2026-12-14T05:00:00.000Z');
  assert.equal(new Date(parseHeartbeatTime('2026-07-01').ms).toISOString(), '2026-07-01T04:00:00.000Z');
  // Zone-less datetime is New York wall time.
  assert.equal(parseHeartbeatTime('2026-12-14T20:00').ms, Date.parse('2026-12-14T20:00:00-05:00'));
  const t = heartbeatTime({}, '2026-12-14');
  assert.equal(t.precision, 'day');
  assert.equal(Math.floor((nowMs - t.ms) / 3600000), 78);
  // Frontmatter created is used when timestamp is absent.
  assert.equal(heartbeatTime({ created: '2026-12-16T07:10:00-05:00' }, '2026-12-16').ms,
    Date.parse('2026-12-16T07:10:00-05:00'));
  assert.equal(provablyLater(parseHeartbeatTime('2026-12-15T09:00:00-05:00'), parseHeartbeatTime('2026-12-15')), false);
  assert.equal(provablyLater(parseHeartbeatTime('2026-12-16'), parseHeartbeatTime('2026-12-15T23:00:00-05:00')), true);
});
