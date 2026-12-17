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
