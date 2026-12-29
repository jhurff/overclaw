#!/usr/bin/env node
// WCAG AA contrast check for the Routine health panel (TASK-20261221-006).
// The panel (public/routine-health.css) uses only theme tokens on the card surface.
// This script fails if the stylesheet hardcodes a color, uses a token a theme pack
// does not define, or if any text pair is below 4.5:1 (AA normal text) on the
// built-in default (Matrix, the dark default) or any other built-in theme pack,
// including the light packs (Neutral, USA). Extra user packs in a directory can be
// checked with --user-themes <dir>. Exit 1 on any failure.
'use strict';
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const MIN = 4.5;

function parseColor(h) {
  h = String(h || '').trim();
  let m = /^#([0-9a-f]{3})$/i.exec(h);
  if (m) return [0, 1, 2].map((i) => parseInt(m[1][i] + m[1][i], 16));
  m = /^#([0-9a-f]{6})$/i.exec(h);
  if (m) return [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16));
  return null;
}
function luminance(rgb) {
  const v = rgb.map((c) => c / 255).map((c) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)));
  return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2];
}
function contrast(a, b) {
  const x = luminance(a);
  const y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

// Text pairs rendered by the panel: [label, foreground token, fallback token, background token]
const PAIRS = [
  ['panel text', '--oc-text', null, '--oc-bg-card'],
  ['title', '--oc-text-heading', '--oc-text', '--oc-bg-card'],
  ['summary / notes / why', '--oc-text-muted', null, '--oc-bg-card'],
  ['table header / labels', '--oc-text-muted', null, '--oc-bg-card'],
  ['no-alarm line', '--oc-success-text', null, '--oc-bg-card'],
  ['how-to summary / links', '--oc-text-link', '--oc-accent-text', '--oc-bg-card'],
  ['badge ok', '--oc-success-text', null, '--oc-bg-card'],
  ['badge failed / stuck', '--oc-danger-text', null, '--oc-bg-card'],
  ['badge skipped', '--oc-warning-text', null, '--oc-bg-card'],
  ['badge no heartbeat', '--oc-warning-text', null, '--oc-bg-card'],
  ['badge paused / ended / base', '--oc-text-muted', null, '--oc-bg-card'],
];

function loadPacks(dir) {
  if (!dir || !fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((d) => fs.existsSync(path.join(dir, d, 'theme.json')))
    .map((d) => {
      const j = JSON.parse(fs.readFileSync(path.join(dir, d, 'theme.json'), 'utf8'));
      return { id: j.id || d, tokens: j.tokens || {} };
    });
}

function main() {
  const css = fs.readFileSync(path.join(root, 'public', 'routine-health.css'), 'utf8');
  const problems = [];
  const noComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const hardcoded = noComments.match(/#[0-9a-f]{3,8}\b|\brgba?\(|\bhsla?\(/gi) || [];
  if (hardcoded.length) problems.push('hardcoded colors in routine-health.css: ' + hardcoded.join(', '));
  const used = [...new Set((noComments.match(/--oc-[a-z0-9-]+/g) || []))];

  const packs = loadPacks(path.join(root, 'themes'));
  const ui = process.argv.indexOf('--user-themes');
  if (ui !== -1) packs.push(...loadPacks(process.argv[ui + 1]));
  const base = packs.find((p) => p.id === 'matrix');
  const rows = [];
  for (const pack of packs.sort((a, b) => a.id.localeCompare(b.id))) {
    // Packs inherit Matrix tokens for anything they leave out (lib/themePacks.js).
    const tokens = Object.assign({}, base ? base.tokens : {}, pack.tokens);
    for (const t of used) if (!tokens[t]) problems.push(pack.id + ' does not define ' + t);
    const bg = parseColor(tokens['--oc-bg-card']);
    const results = [];
    for (const [label, fg, fb, bgTok] of PAIRS) {
      const c = parseColor(tokens[fg]) || (fb ? parseColor(tokens[fb]) : null);
      const b = parseColor(tokens[bgTok]) || bg;
      if (!c || !b) { problems.push(pack.id + ' ' + label + ': unparsable color'); results.push(null); continue; }
      const r = contrast(c, b);
      if (r < MIN) problems.push(pack.id + ' ' + label + ': ' + r.toFixed(2) + ':1 < ' + MIN);
      results.push(r);
    }
    rows.push({ theme: pack.id, bg: tokens['--oc-bg-card'], results, min: Math.min(...results.filter((x) => x != null)) });
  }
  console.log('theme            card bg    ' + PAIRS.map((p, i) => ('p' + (i + 1)).padEnd(7)).join('') + 'min');
  for (const r of rows) {
    console.log(r.theme.padEnd(17) + String(r.bg).padEnd(11) + r.results.map((x) => (x == null ? 'n/a' : x.toFixed(2)).padEnd(7)).join('') + r.min.toFixed(2));
  }
  PAIRS.forEach((p, i) => console.log('  p' + (i + 1) + ' ' + p[0] + ' (' + p[1] + ')'));
  if (problems.length) {
    console.log('FAIL:\n  ' + problems.join('\n  '));
    process.exit(1);
  }
  console.log('PASS: ' + rows.length + ' theme packs, all ' + rows.length * PAIRS.length + ' text pairs >= ' + MIN + ':1 (lowest ' + Math.min(...rows.map((r) => r.min)).toFixed(2) + ':1), no hardcoded colors');
}
main();
