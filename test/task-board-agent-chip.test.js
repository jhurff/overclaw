'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const C = require('../lib/contrast');
const { uniqueAgentColorValues } = require('../lib/instanceConfig');

const ROOT = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'views', 'task-board.ejs'), 'utf8');

function render(task, colors) {
  const start = html.indexOf('    function priorityChip(');
  const end = html.indexOf('    function renderCol(');
  assert.ok(start >= 0 && end > start, 'card renderer exists');
  const ctx = { window: { __OC_AGENT_COLORS__: colors }, escHtml: s => String(s == null ? '' : s) };
  vm.runInNewContext(html.slice(start, end), ctx);
  return ctx.card(task);
}

function chip(rendered) {
  const m = rendered.match(/<span class="chip chip-agent" style="([^"]*)">/);
  assert.ok(m, 'agent chip exists');
  return m[1];
}

test('stuck and waiting cards use theme text for agent chips and keep the agent tint', () => {
  const colors = { marlin: '#22c55e' };
  for (const state of [{ isStuck: true }, { isWaiting: true, waitingUntil: '2027-01-04' }]) {
    assert.equal(
      chip(render({ agent: 'Marlin', status: 'inProgress', title: 'Sample', ...state }, colors)),
      'background:#22c55e22; color:var(--oc-text);'
    );
  }
  assert.equal(chip(render({ agent: 'Marlin', status: 'inProgress' }, colors)), 'background:#22c55e22; color:#22c55e;');
  assert.equal(chip(render({ agent: 'Marlin', status: 'done', isStuck: true }, colors)), 'background:#22c55e22; color:#22c55e;');
  assert.equal(
    chip(render({ agent: 'Unknown', status: 'inProgress', isStuck: true }, colors)),
    'background:color-mix(in srgb, var(--oc-text-muted) 18%, transparent); color:var(--oc-text);'
  );
});

test('agent chips on stuck and waiting cards meet AA in every built-in theme', () => {
  const themes = fs.readdirSync(path.join(ROOT, 'themes')).filter(t => fs.existsSync(path.join(ROOT, 'themes', t, 'theme.json')));
  assert.equal(themes.length, 7);
  for (const theme of themes) {
    const k = JSON.parse(fs.readFileSync(path.join(ROOT, 'themes', theme, 'theme.json'), 'utf8')).tokens;
    const agents = uniqueAgentColorValues();
    for (const kind of ['stuck', 'waiting', 'waiting hover']) {
      let surface = C.parseColor(k[kind === 'waiting hover' ? '--oc-bg-card' : '--oc-bg']);
      if (kind === 'stuck') surface = C.composite(C.parseColor('rgba(249, 115, 22, 0.05)'), surface);
      for (const agent of [...agents, 'unknown', 'operator']) {
        const colors = agent.startsWith('#') ? { sample: agent } : {};
        const state = kind === 'stuck' ? { isStuck: true } : { isWaiting: true, waitingUntil: '2027-01-04' };
        const style = chip(render({ agent: agent.startsWith('#') ? 'sample' : agent, status: 'inProgress', ...state }, colors));
        const m = style.match(/^background:(.+); color:var\((--oc-[a-z-]+)\);$/);
        assert.ok(m, style);
        let fill;
        if (m[1].startsWith('#')) {
          const alpha = parseInt(m[1].slice(7), 16) / 255;
          fill = { ...C.parseColor(m[1].slice(0, 7)), a: alpha };
        } else {
          const mix = m[1].match(/^color-mix\(in srgb, var\((--oc-[a-z-]+)\) (\d+)%, transparent\)$/);
          assert.ok(mix, m[1]);
          fill = { ...C.parseColor(k[mix[1]]), a: Number(mix[2]) / 100 };
        }
        const bg = C.composite(fill, surface);
        const ratio = C.contrast(C.parseColor(k[m[2]]), bg);
        assert.ok(ratio >= C.AA_TEXT, theme + ' ' + kind + ' ' + agent + ': ' + ratio.toFixed(2));
      }
    }
  }
});
