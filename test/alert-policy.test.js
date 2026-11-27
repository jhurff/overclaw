'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  isHandoffOnlyIssue,
  classifyHeartbeatAlert,
  parseDecommissionedAgents,
  jobsMatch,
  loadRetiredPolicy,
  RESOLVED_MAX_AGE_MS,
} = require('../lib/alertPolicy');
const VaultReader = require('../lib/VaultReader');

const POLICY = loadRetiredPolicy();

function hoursAgoIso(hours, nowMs = Date.now()) {
  return new Date(nowMs - hours * 3600000).toISOString();
}

test('jobsMatch ignores daily/bill prefixes and hyphenation', () => {
  assert.equal(jobsMatch('daily-ftm-social-lead-development', 'ftm social lead development'), true);
  assert.equal(jobsMatch('bjb-autopost-category-audit', 'bjb autopost category audit'), true);
  assert.equal(jobsMatch('gcp-spend-check', 'category-audit'), false);
});

test('SendToAgent notes are handoff-only when Brain write succeeded', () => {
  assert.equal(isHandoffOnlyIssue({
    errors: 'SendToAgent to Gunny unavailable in this run; Brain entry written',
    delivery_status: 'skipped',
    status: 'success',
  }), true);
  assert.equal(isHandoffOnlyIssue({
    errors: 'SendToAgent to Gunny unavailable; database write failed',
    delivery_status: 'fail',
  }), false);
  assert.equal(isHandoffOnlyIssue({
    errors: 'Reddit direct access blocked (HTTP 403); Meta login pending',
    delivery_status: 'dropped',
  }), false);
});

test('successful Brain write plus failed handoff is not an alarm', () => {
  const result = classifyHeartbeatAlert({
    job: 'gcp-spend-check',
    status: 'success',
    delivery_status: 'skipped',
    errors: 'SendToAgent to Gunny unavailable in this run; Brain entry written',
  });
  assert.equal(result.actionable, false);
  assert.equal(result.suppress, true);
  assert.equal(result.reason, 'handoff-only');
});

test('status success with skipped delivery treats leftover errors as informational', () => {
  const result = classifyHeartbeatAlert({
    status: 'success',
    delivery_status: 'skipped',
    errors: 'optional warning only',
  });
  assert.equal(result.actionable, false);
  assert.equal(result.reason, 'successful-run');
});

test('partial job with a real error stays actionable', () => {
  const result = classifyHeartbeatAlert({
    job: 'ftm-social-jobs-takeover',
    status: 'partial',
    delivery_status: 'dropped',
    errors: 'Reddit direct access blocked (HTTP 403 from box and office IPs); Meta login pending',
  }, { policy: POLICY });
  assert.equal(result.actionable, true);
  assert.equal(result.isResolved, false);
  assert.equal(result.reason, 'actionable-failure');
});

test('explicit resolution is not actionable and ages out after 48h', () => {
  const nowMs = Date.parse('2026-11-27T12:00:00-05:00');
  const fresh = classifyHeartbeatAlert({
    status: 'partial',
    errors: 'Reddit 403',
    resolved: 'true',
    resolved_at: hoursAgoIso(2, nowMs),
    resolved_by: 'peter',
    resolution_note: 'Known limit; tracked by Gunny, Jimmy\'s one-time Meta login batched.',
    resolution_status: 'closed',
  }, { nowMs });
  assert.equal(fresh.actionable, false);
  assert.equal(fresh.isResolved, true);
  assert.equal(fresh.suppress, false);
  assert.equal(fresh.reason, 'explicitly-resolved');
  assert.match(fresh.resolution.resolutionNote, /Known limit/);

  const aged = classifyHeartbeatAlert({
    status: 'partial',
    errors: 'Reddit 403',
    resolved: 'true',
    resolved_at: hoursAgoIso(49, nowMs),
    resolution_status: 'closed',
  }, { nowMs, resolvedMaxAgeMs: RESOLVED_MAX_AGE_MS });
  assert.equal(aged.suppress, true);
  assert.equal(aged.reason, 'resolved-aged-out');
});

test('retired and superseded jobs auto-resolve', () => {
  const nowMs = Date.parse('2026-11-27T12:00:00-05:00');
  const recent = classifyHeartbeatAlert({
    job: 'daily-ftm-social-lead-development',
    status: 'degraded',
    delivery_status: 'blocked',
    errors: 'bw-agent unavailable',
  }, {
    policy: POLICY,
    type: 'ftm social lead development',
    machine: 'Codex',
    date: '2026-11-26T07:28',
    nowMs,
  });
  assert.equal(recent.actionable, false);
  assert.equal(recent.isResolved, true);
  assert.equal(recent.reason, 'retired-or-superseded');
  assert.match(recent.resolution.resolutionNote, /Codex job deleted/);

  const old = classifyHeartbeatAlert({
    job: 'bjb-autopost-category-audit',
    status: 'partial',
    delivery_status: 'n/a',
    errors: 'Public UI reported 130 OTHER jobs but exposed only 120 cards',
  }, {
    policy: POLICY,
    type: 'bjb autopost category audit',
    machine: 'H2FClanker1',
    date: '2026-11-23T08:35',
    nowMs,
  });
  assert.equal(old.actionable, false);
  assert.equal(old.isResolved, true);
  assert.equal(old.suppress, true);
  assert.equal(old.reason, 'retired-aged-out');
});

test('later success for the same job suppresses an older error', () => {
  const result = classifyHeartbeatAlert({
    status: 'error',
    errors: 'still in file',
  }, { laterSuccess: true });
  assert.equal(result.suppress, true);
  assert.equal(result.reason, 'later-success');
});

test('parseDecommissionedAgents reads the registry table', () => {
  const text = [
    '## Swarm directory',
    '| Agent | Type |',
    '| Spike | live |',
    '',
    '## Decommissioned Agents',
    '',
    '| Agent | Type | Retired | Reason |',
    '|---|---|---|---|',
    '| Spike | OpenClaw | 2026-10-29 | CoS moved to Gunny |',
    '| OBBR | Custom script | 2026-06-08 | Discontinued |',
    '',
    '## Related',
  ].join('\n');
  const agents = parseDecommissionedAgents(text);
  assert.deepEqual(agents.map(a => a.agent), ['Spike', 'OBBR']);
  const result = classifyHeartbeatAlert({
    job: 'some-old-job',
    agent: 'spike',
    machine: 'OpenClaw',
    status: 'error',
    errors: 'gateway down',
  }, {
    policy: { jobs: [], agents },
    machine: 'OpenClaw',
    date: '2026-11-26T08:00',
    nowMs: Date.parse('2026-11-27T08:00:00-05:00'),
  });
  assert.equal(result.reason, 'retired-or-superseded');
  assert.equal(result.actionable, false);
});

test('getAlerts surfaces only current actionable failures', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'overclaw-alerts-'));
  const hbRoot = path.join(dir, '08 - QA-and-Monitoring', 'Heartbeats');
  const peter = path.join(hbRoot, 'Grok-Bot', 'Peter');
  const alec = path.join(hbRoot, 'Grok-Bot', 'Alec');
  const codex = path.join(hbRoot, 'Codex');
  const clanker = path.join(hbRoot, 'H2FClanker1');
  for (const d of [peter, alec, codex, clanker]) fs.mkdirSync(d, { recursive: true });

  const now = new Date('2026-11-27T12:00:00-05:00');
  const nowMs = now.getTime();

  fs.writeFileSync(path.join(peter, '2026-11-27-05-50-gcp-spend-check.md'), [
    '---',
    'job: gcp-spend-check',
    'status: success',
    'delivery_status: skipped',
    'errors: SendToAgent to Gunny unavailable in this run; Brain entry written',
    '---',
    '',
    'Brain write succeeded.',
    '',
  ].join('\n'));

  fs.writeFileSync(path.join(alec, '2026-11-26-08-52-ftm-social-jobs-takeover.md'), [
    '---',
    'job: ftm-social-jobs-takeover',
    'status: partial',
    'delivery_status: dropped',
    'errors: Reddit direct access blocked (HTTP 403); Meta login pending',
    'resolved: true',
    'resolved_at: ' + now.toISOString(),
    'resolved_by: peter',
    'resolution_status: closed',
    'resolution_note: "Known limit; tracked by Gunny, Jimmy\'s one-time Meta login batched."',
    '---',
    '',
  ].join('\n'));

  fs.writeFileSync(path.join(codex, '2026-11-25-07-28-ftm-social-lead-development.md'), [
    '---',
    'job: daily-ftm-social-lead-development',
    'status: degraded',
    'delivery_status: blocked',
    'errors: bw-agent unavailable',
    'resolved: true',
    'resolved_at: ' + now.toISOString(),
    'resolved_by: peter',
    'resolution_status: closed',
    'resolution_note: "Job retired; Codex job deleted 11/26 9:52 AM ET."',
    '---',
    '',
  ].join('\n'));

  fs.writeFileSync(path.join(clanker, '2026-11-23-08-35-bjb-autopost-category-audit.md'), [
    '---',
    'job: bjb-autopost-category-audit',
    'status: partial',
    'delivery_status: n/a',
    'errors: "Public UI reported 130 OTHER jobs but exposed only 120 cards"',
    'resolved: true',
    'resolved_at: ' + now.toISOString(),
    'resolved_by: peter',
    'resolution_status: closed',
    'resolution_note: "Superseded by Luther\'s Grok routine (search_jobs returns all 131); first run 11/30."',
    '---',
    '',
  ].join('\n'));

  fs.writeFileSync(path.join(peter, '2026-11-27-06-00-live-failure.md'), [
    '---',
    'job: live-failure',
    'status: error',
    'errors: disk full on current run',
    '---',
    '',
  ].join('\n'));

  const reader = new VaultReader(dir);
  const alerts = await reader.getAlerts({ recentDays: 7, nowMs });
  const active = alerts.filter(a => !a.isResolved);
  const resolved = alerts.filter(a => a.isResolved);

  assert.equal(active.length, 1, 'only the current live failure is active');
  assert.equal(active[0].type, 'live failure');
  assert.ok(!alerts.some(a => a.type === 'gcp spend check'), 'handoff-only success is not listed');

  const notes = resolved.map(a => a.resolutionNote).sort();
  assert.ok(notes.some(n => /Known limit/.test(n)));
  assert.ok(notes.some(n => /Job retired/.test(n)));
  assert.ok(notes.some(n => /search_jobs returns all 131/.test(n)));
});

test('replacement job on a new machine still alarms; retired host does not', () => {
  const nowMs = Date.parse('2026-11-27T12:00:00-05:00');
  const luther = classifyHeartbeatAlert({
    job: 'bjb-autopost-loop-tender',
    agent: 'luther',
    machine: 'Grok-Bot',
    status: 'error',
    errors: 'handoff wrote, but the job itself failed',
  }, {
    policy: POLICY,
    type: 'bjb autopost loop tender',
    machine: 'Grok-Bot',
    agent: 'luther',
    date: '2026-11-26T16:00',
    nowMs,
  });
  assert.equal(luther.actionable, true);
  assert.equal(luther.reason, 'actionable-failure');

  const bill = classifyHeartbeatAlert({
    job: 'bjb-autopost-loop-tender',
    agent: 'bill',
    machine: 'H2FClanker1',
    status: 'error',
    errors: 'old Codex copy failed',
  }, {
    policy: POLICY,
    type: 'bjb autopost loop tender',
    machine: 'H2FClanker1',
    agent: 'bill',
    date: '2026-11-26T16:00',
    nowMs,
  });
  assert.equal(bill.actionable, false);
  assert.equal(bill.reason, 'retired-or-superseded');
});
