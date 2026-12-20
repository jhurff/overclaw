#!/usr/bin/env node
// Verifies WCAG 1.4.11 non-text contrast (>= 3:1) of the /spend trend chart series colors
// (--spend-series-1..6 in public/spend.css) against each built-in theme pack's chart
// background (--oc-bg-card in themes/<id>/theme.json). Exits 1 if any pair is below 3:1.
'use strict';
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const MIN = 3.0;

function parseHex(h) {
  h = String(h).trim();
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

function readSeries(css, theme) {
  const out = {};
  const blockRe = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = blockRe.exec(css))) {
    const sel = m[1].trim();
    const applies = sel === ':root' || sel.split(',').map((s) => s.trim()).includes('html[data-theme="' + theme + '"]');
    if (!applies) continue;
    const varRe = /--spend-series-([1-6])\s*:\s*([^;]+);/g;
    let v;
    while ((v = varRe.exec(m[2]))) out[v[1]] = v[2].trim();
  }
  return out;
}

function main() {
  const css = fs.readFileSync(path.join(root, 'public', 'spend.css'), 'utf8');
  const themes = fs.readdirSync(path.join(root, 'themes')).filter((d) => fs.existsSync(path.join(root, 'themes', d, 'theme.json'))).sort();
  let fail = 0;
  const rows = [];
  for (const theme of themes) {
    const tokens = JSON.parse(fs.readFileSync(path.join(root, 'themes', theme, 'theme.json'), 'utf8')).tokens || {};
    const bgHex = tokens['--oc-bg-card'];
    const bg = parseHex(bgHex);
    const series = readSeries(css, theme);
    const ratios = [];
    for (let n = 1; n <= 6; n++) {
      const c = parseHex(series[n]);
      if (!bg || !c) { ratios.push(null); fail++; continue; }
      const r = contrast(c, bg);
      if (r < MIN) fail++;
      ratios.push({ color: series[n], ratio: r });
    }
    const nums = ratios.filter(Boolean).map((r) => r.ratio);
    rows.push({ theme, bg: bgHex, ratios, min: Math.min(...nums), max: Math.max(...nums) });
  }
  console.log('theme           chart bg   ' + [1, 2, 3, 4, 5, 6].map((n) => ('s' + n).padEnd(16)).join('') + 'min    max');
  for (const r of rows) {
    console.log(
      r.theme.padEnd(16) + String(r.bg).padEnd(11) +
      r.ratios.map((x) => (x ? (x.color + ' ' + x.ratio.toFixed(2)) : 'MISSING').padEnd(16)).join('') +
      r.min.toFixed(2).padEnd(7) + r.max.toFixed(2)
    );
  }
  const allMin = Math.min(...rows.map((r) => r.min));
  console.log(fail ? 'FAIL: ' + fail + ' pair(s) below ' + MIN + ':1 or unparsable' : 'PASS: all ' + rows.length * 6 + ' pairs >= ' + MIN + ':1 (lowest ' + allMin.toFixed(2) + ':1)');
  if (process.argv.includes('--json')) console.log(JSON.stringify(rows, null, 2));
  process.exit(fail ? 1 : 0);
}
main();
