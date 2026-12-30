'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, '..', 'views', 'swarm.ejs'), 'utf8');
const CHROME = [
  '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/local/bin/google-chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find(p => fs.existsSync(p));

test('swarm renders task alerts, agents, heatmap and status text without interpreting markup', {
  timeout: 60000, skip: !CHROME && 'Chrome is not installed',
}, async () => {
  const start = html.indexOf('    /* ── Helpers ── */');
  const end = html.indexOf('<\/script>', start);
  assert.ok(start >= 0 && end > start);
  const puppeteer = require('puppeteer-core');
  const browser = await puppeteer.launch({
    executablePath: CHROME, headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    const page = await browser.newPage();
    await page.evaluateOnNewDocument(() => {});
    const result = await page.evaluate(async (source) => {
      document.body.innerHTML = ['vault-error', 'agent-grid', 'alerts-container', 'heatmap-grid',
        'stat-inbox', 'stat-inprogress', 'stat-stuck', 'stat-blocked', 'stat-done',
        'stat-inbox-preview', 'stat-wip-preview', 'stat-blocked-preview', 'stat-done-preview',
        'alert-banner', 'ab-count', 'ab-pending-text', 'alert-section-count', 'sw-refresh-note', 'sw-sync-ts']
        .map(id => '<div id="' + id + '"></div>').join('');
      const bad = '<b class="sample">text</b>" data-extra="yes" data-single=\'yes\' &';
      const name = 'Agent' + bad;
      const now = new Date().toISOString();
      const data = {
        taskBoard: { stats: {} },
        agents: [
          { nickname: name, status: 'Active', heartbeats: 'Sample', type: bad, machine: bad, role: bad },
          { nickname: 'Normal', status: 'Active', heartbeats: 'Normal', type: 'AI Agent', machine: 'host-1', role: 'builder' },
        ],
        lastHeartbeat: {},
        brainActivity: [{ agent: name, last_ts: Date.now(), last_op: bad, last_path: 'folder/' + bad }],
        alerts: [{ type: bad, owner: bad, machine: bad, relPath: 'Sample/a.md', date: now }],
        heatmap: {
          days: ['2026-12-30'],
          agents: [
            { name, counts: [bad], color: bad },
            { name: 'Normal', counts: [2], color: '#22c55e' },
          ],
        },
      };
      window.__fetch = async url => ({ json: async () => url === '/api/swarm/summary' ? data
        : url === '/api/heartbeat-history' ? { Sample: { days: ['2026-12-30'], counts: [bad] } } : {} });
      const script = document.createElement('script');
      script.textContent = [
        'const fetch = (...args) => window.__fetch(...args);',
        'const setInterval = () => 0;',
        source,
        'window.__statusBadge = statusBadge;',
      ].join('\n');
      document.body.appendChild(script);
      for (let i = 0; i < 100 && !document.querySelector('#agent-grid .agent-card'); i++) {
        await new Promise(r => setTimeout(r, 20));
      }
      const status = document.createElement('div');
      status.id = 'status-test';
      status.innerHTML = window.__statusBadge(bad);
      document.body.appendChild(status);
      const cards = [...document.querySelectorAll('#agent-grid .agent-card')];
      return {
        bad, name,
        error: document.getElementById('vault-error').textContent,
        injected: document.querySelectorAll('.sample, [data-extra], [data-single]').length,
        cards: cards.length,
        agent: cards[0] && cards[0].querySelector('.ac-name').textContent,
        agentTitle: cards[0] && cards[0].querySelector('.ac-name').getAttribute('title'),
        agentHref: cards[0] && cards[0].querySelector('.ac-name').getAttribute('href'),
        heatmap: document.querySelector('#heatmap-grid .hm-agent-label')?.textContent,
        alert: document.querySelector('#alerts-container .al-type')?.textContent,
        status: status.textContent,
        normal: cards[1] && cards[1].querySelector('.ac-type').textContent,
      };
    }, html.slice(start, end));

    assert.equal(result.error, '');
    assert.equal(result.cards, 2);
    assert.equal(result.injected, 0);
    assert.equal(result.agent, result.name);
    assert.equal(result.agentTitle, 'Open ' + result.name + ' details');
    assert.equal(result.agentHref, '/agent?name=' + encodeURIComponent(result.name.toLowerCase()));
    assert.equal(result.heatmap, result.name);
    assert.equal(result.alert, result.bad.replace(/[-_]/g, ' '));
    assert.equal(result.status, result.bad);
    assert.equal(result.normal, 'AI Agent · host-1');
  } finally {
    await browser.close();
  }
});
