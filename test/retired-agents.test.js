'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-retired-'));
const cfgPath = path.join(dir, 'instance.json');
fs.writeFileSync(cfgPath, JSON.stringify({
  nodes: [
    { name: 'Host-A', agents: [], retiredAgents: ['Old (Gone)'] },
    { name: 'Host-B', agents: ['Live (Tool)'], retiredAgents: ['Gone (Tool)'] },
    { name: 'Cloud', agents: ['Live (Tool)', 'Other (Tool)'] },
    { name: 'Bare' },
  ],
  defaultAgentMapKey: 'Cloud/Live',
  agentMap: {
    'Host-A': { key: 'old', label: 'Old (retired)', canWake: false, retired: true, inferPatterns: ['old'] },
    'Cloud/Live': { key: 'live', label: 'Live', canWake: false, inferPatterns: ['live'] },
  },
}));
process.env.OVERCLAW_INSTANCE_CONFIG = cfgPath;

const instanceConfig = require('../lib/instanceConfig');
const {
  classifyHeartbeatAlert,
  loadRetiredPolicy,
  parseRetiredDirectoryAgents,
} = require('../lib/alertPolicy');
const { discoverAssets } = require('../lib/security');
const { contrast, AA_TEXT, clampToSurfaces } = require('../lib/contrast');
const { ThemeStore } = require('../lib/themePacks');

test('nodes split active and retired agents and flag retired-only hosts', () => {
  const nodes = instanceConfig.getNodes();
  const by = Object.fromEntries(nodes.map(n => [n.name, n]));
  assert.equal(by['Host-A'].retiredOnly, true);
  assert.deepEqual(by['Host-A'].agents, []);
  assert.equal(by['Host-B'].retiredOnly, false);
  assert.deepEqual(by['Host-B'].retiredAgents, ['Gone (Tool)']);
  assert.equal(by['Cloud'].retiredOnly, false);
  assert.deepEqual(by['Cloud'].retiredAgents, []);
  assert.equal(by['Bare'].retiredOnly, false);
  assert.deepEqual(by['Bare'].agents, []);
});

test('alert resolution never lands on a retired agent', () => {
  // Old paths still resolve, but to the default entry, never to the retired one.
  const viaPath = instanceConfig.inferResolutionAgent('Host-A/2026-01-01-x.md', {});
  assert.equal(viaPath.key, 'live');
  assert.equal(viaPath.canWake, false);
  const viaName = instanceConfig.inferResolutionAgent('', { for_agent: 'old agent' });
  assert.equal(viaName.key, 'live');
  assert.equal(instanceConfig.inferResolutionAgent('Cloud/Live/x.md', {}).key, 'live');
  assert.equal(instanceConfig.inferResolutionAgent('', {}).key, 'live');
});

test('the shipped policy retires the four agents and keeps host health alarming', () => {
  const policy = loadRetiredPolicy();
  const failing = (agent, job) => classifyHeartbeatAlert(
    { status: 'failed', errors: 'something broke', agent, job },
    { policy, agent, job, type: job, machine: '' },
  );
  for (const agent of ['spike', 'steve', 'bill', 'codex']) {
    const r = failing(agent, 'daily-run');
    assert.equal(r.actionable, false, `${agent} must not raise an alert`);
    assert.equal(r.reason, 'retired-or-superseded');
  }
  // A live agent still alarms, and so does the host health writer that shares Steve's name.
  assert.equal(failing('luther', 'daily-run').actionable, true);
  assert.equal(failing('steve', 'brain-api-health').actionable, true);
});

test('retired rows in the registry directory feed the alert policy', () => {
  const text = [
    '## Swarm directory',
    '',
    '| Nickname | Official title | Platform | How to reach | Heartbeats | Status |',
    '|---|---|---|---|---|---|',
    '| [[#Gunny]] | Chief of Staff | Grok Bot | x | y | 🟢 Active |',
    '| [[#Steve]] | Monitoring | Cowork | x | y | 🔴 Retired 2026-12-04 (Jimmy) |',
    '| [[#Lex]] | Web | Cursor | x | y | 🟡 Expected to report; setup pending |',
    '| [[#Codex]] | Research | Codex | x | y | 🔴 Retired 2026-12-04 |',
    '',
    'Other prose.',
  ].join('\n');
  assert.deepEqual(parseRetiredDirectoryAgents(text).map(a => a.agent), ['Steve', 'Codex']);
  assert.deepEqual(parseRetiredDirectoryAgents('no table here'), []);
});

test('Retired badge stays AA on every built-in theme surface it can sit on', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'styles.css'), 'utf8');
  const rule = css.match(/\.oc-badge-retired\s*\{([^}]*)\}/);
  assert.ok(rule, 'the .oc-badge-retired rule exists');
  assert.match(rule[1], /color:\s*var\(--oc-text-muted\)/);
  assert.match(rule[1], /background:\s*var\(--oc-bg-sunken\)/);
  const store = new ThemeStore({
    builtinDir: path.join(__dirname, '..', 'themes'),
    userDir: path.join(dir, 'themes'),
    settingsPath: path.join(dir, 'ui-settings.json'),
    brainStore: null,
  });
  const failures = [];
  for (const pack of store.list().filter(p => p.builtin)) {
    for (const bg of ['--oc-bg-sunken', '--oc-bg-card']) {
      const r = contrast(pack.tokens['--oc-text-muted'], pack.tokens[bg]);
      if (r == null || r + 1e-9 < AA_TEXT) failures.push(`${pack.id}: muted on ${bg} is ${r}`);
    }
  }
  assert.deepEqual(failures, []);
});

test('a node that stands for a managed platform can opt out of security discovery', () => {
  const rows = discoverAssets({
    instanceNodes: [{ name: 'Host-A' }, { name: 'Cloud', securityAsset: false }],
    registry: [],
    heartbeats: [],
  });
  assert.deepEqual(rows.map(r => r.id), ['node:host-a']);
});

test('node and agent names stay AA on both table row surfaces in every theme', () => {
  const store = new ThemeStore({
    builtinDir: path.join(__dirname, '..', 'themes'),
    userDir: path.join(dir, 'themes2'),
    settingsPath: path.join(dir, 'ui-settings2.json'),
    brainStore: null,
  });
  const failures = [];
  for (const pack of store.list().filter(p => p.builtin)) {
    const surfaces = [pack.tokens['--oc-bg-card'], pack.tokens['--oc-bg-sunken']];
    for (const raw of ['#f97316', '#3b82f6', '#10b981', '#eab308', '#a855f7', '#ec4899', '#059669']) {
      const ink = clampToSurfaces(raw, surfaces, AA_TEXT);
      for (const bg of surfaces) {
        const r = contrast(ink, bg);
        if (r == null || r + 1e-9 < AA_TEXT) failures.push(`${pack.id}: ${raw} -> ${ink} on ${bg} is ${r}`);
      }
    }
  }
  assert.deepEqual(failures, []);
});

test('a failed host health check from mbp-health still alarms', () => {
  const policy = loadRetiredPolicy();
  const r = classifyHeartbeatAlert(
    { status: 'failed', errors: 'unreachable', agent: 'mbp-health', job: 'brain-api-health' },
    { policy, agent: 'mbp-health', job: 'brain-api-health', type: 'brain-api-health', machine: 'BrightMove-MBP' },
  );
  assert.equal(r.actionable, true);
});
