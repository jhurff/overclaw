'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'views', 'task-board.ejs'), 'utf8');
const CHROME = [
  '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/local/bin/google-chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find(p => fs.existsSync(p));

function section(startText, endText) {
  const start = html.indexOf(startText);
  const end = html.indexOf(endText, start + startText.length);
  assert.ok(start >= 0 && end > start, 'view section exists: ' + startText);
  return html.slice(start, end);
}

test('escHtml escapes markup and both kinds of quotes', () => {
  const ctx = {};
  vm.runInNewContext(section('    function escHtml(', '    function renderStandingExclusions('), ctx);
  assert.equal(ctx.escHtml('<b a="1" b=\'2\'>&</b>'), '&lt;b a=&quot;1&quot; b=&#39;2&#39;&gt;&amp;&lt;/b&gt;');
  assert.equal(ctx.escHtml(null), '');
});

test('board text with tags and quotes stays text, and cards and buttons still receive the original id', {
  timeout: 60000, skip: !CHROME && 'Chrome is not installed',
}, async () => {
  const source = [
    section('    function setAgentFilter(', '    /* ── Drag and drop ── */'),
    section('    let _tmPath = null;', '    async function _tmSave('),
    section('    function initCardModal(', '    window.__OC_OPERATOR_KEY__'),
    section("    window.__OC_OPERATOR_KEY__ =", '    async function loadAssignOptions('),
  ].join('\n');
  const puppeteer = require('puppeteer-core');
  const browser = await puppeteer.launch({
    executablePath: CHROME, headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    const page = await browser.newPage();
    const result = await page.evaluate(async (source) => {
      const ids = ['jimmy-queue', 'jq-count', 'jq-body', 'stuck-summary-bar', 'stuck-summary-count',
        'stuck-summary-pills', 'stuck-summary-body', 'waiting-apart-bar', 'waiting-apart-count',
        'waiting-apart-body', 'tm-body', 'agent-filter-dynamic', 'col-inbox-cards', 'tm-id',
        'tm-status-msg', 'task-modal-overlay'];
      document.body.innerHTML = '<div id="kanban-board"></div><a id="tm-fullview"></a><button id="tm-save-btn"></button>'
        + ids.map(id => '<div id="' + id + '"></div>').join('');

      const id = 'TASK-1<b class="sample">id</b>" data-extra="yes" data-single=\'yes\' & end';
      const agent = 'agent<b class="sample">name</b>" data-extra=\'yes\'';
      const text = 'text<b class="sample">field</b>" \' &';
      const calls = [];
      let modalError = false;
      window.__fetch = async (url, opts) => {
        if (opts && opts.method === 'POST') calls.push(JSON.parse(opts.body));
        if (modalError) return { json: async () => ({ error: text }) };
        return { json: async () => ({ ok: true, title: text, bodyPreview: text }) };
      };
      const script = document.createElement('script');
      script.textContent = [
        "const BOARD_KIND = 'project', DONE_LIMIT = 10;",
        "let currentData = null, doneExpanded = false, activeAgentFilter = '', _isDraggingCard = false;",
        'const fetch = (...args) => window.__fetch(...args);',
        source,
        'window.view = { card, renderJimmyQueue, renderStuckAndWaiting, _tmRenderForm, applyInstanceRoster,',
        ' renderCol, initCardModal, openTaskModal, setFilter(v) { activeAgentFilter = v; } };',
      ].join('\n');
      document.body.appendChild(script);
      const v = window.view;
      v.initCardModal();
      const board = document.getElementById('kanban-board');
      const injected = () => document.querySelectorAll('.sample, [data-extra], [data-single]').length;
      const base = { taskId: id, agent, title: text, status: 'inProgress', link: 'Tasks/TASK-1.md' };
      const states = {
        normal: {},
        stuck: { isStuck: true, stuckClass: 'idle', staleDays: text, remainingGate: text, remainingGateParsed: true },
        customFlag: { isStuck: true, stuckClass: text },
        waiting: { isWaiting: true, waitingUntil: text },
        epic: { isEpicRollup: true, epicNextStep: text, epicNextActor: text },
        grouped: { groupedUnderEpic: text },
        inbox: { status: 'inbox' },
        blocked: { status: 'blocked', reason: text },
        done: { status: 'done' },
        standing: { status: 'standing', cadence: text, lastRun: text, typeSource: text },
        unlinked: { link: '' },
        unknownStatus: { status: text },
      };
      const cards = {};
      const opened = [];
      for (const [name, state] of Object.entries(states)) {
        board.innerHTML = v.card({ ...base, priority: 'High ' + text, deadline: text, quietNotes: [text], ...state });
        const el = board.querySelector('.kb-card');
        cards[name] = {
          count: board.querySelectorAll('.kb-card').length,
          id: el.querySelector('.task-id').textContent,
          dataId: el.dataset.taskId,
          agent: el.querySelector('.chip-agent').textContent,
          status: el.dataset.section,
          label: el.querySelector('.card-label').textContent,
          injected: injected(),
        };
        el.querySelector('.card-label').click();
        opened.push(document.getElementById('tm-id').textContent);
      }

      board.innerHTML = v.card({ ...base, isStuck: true, stuckClass: 'idle' });
      const block = board.querySelector('.escalate-btn');
      block.click(); block.click();

      v.applyInstanceRoster({ agentsList: [{ key: agent, label: text }, { key: 'marlin', label: 'Marlin' }] });
      v._tmRenderForm({ title: text, bodyPreview: text });
      const filterData = document.querySelector('#agent-filter-dynamic button').dataset.agent;

      board.innerHTML = v.card({ ...base, taskId: 'TASK-20261230-001', status: 'inbox', agent: 'marlin', title: 'Normal' });
      const found = board.innerHTML.length;
      let otherInjected = injected();
      board.querySelector('.assign-select').value = 'marlin';
      const assign = board.querySelector('.assign-btn');
      assign.click(); assign.click();

      window.__OC_OPERATOR_KEY__ = agent.toLowerCase();
      v.renderJimmyQueue({ inbox: [base, { ...base, status: 'standing', standingStatus: text, link: '' }] });
      v.renderStuckAndWaiting(
        [{ ...base, stuckClass: 'idle', isStuck: true, epicChildrenCount: text }],
        [{ ...base, waitingUntil: text }]
      );
      v.setFilter(agent);
      v.renderCol('col-inbox-cards', [{ ...base, agent: 'other' }], false, false);
      await new Promise(r => setTimeout(r, 20));
      otherInjected += injected();
      const queueIds = [...document.querySelectorAll('.jq-card-id')].map(x => x.textContent);
      modalError = true;
      await v.openTaskModal(id, encodeURIComponent('03 - Agents/Coordination/Tasks/TASK-1.md'));
      return {
        id, agent, text, cards, opened, calls, otherInjected, queueIds, found,
        modalText: document.getElementById('tm-body').textContent,
        modalInjected: document.querySelectorAll('#tm-body .sample').length,
        filterData,
      };
    }, source);

    for (const [name, c] of Object.entries(result.cards)) {
      assert.equal(c.injected, 0, name);
      assert.equal(c.count, 1, name);
      assert.equal(c.id, result.id, name);
      assert.equal(c.dataId, result.id, name);
      assert.equal(c.agent, result.agent, name);
      assert.equal(c.label, result.text, name);
    }
    assert.equal(result.otherInjected, 0);
    assert.equal(result.cards.unknownStatus.status, result.text);
    assert.deepEqual(result.opened, Array(Object.keys(result.cards).length).fill(result.id));
    assert.deepEqual(result.calls.map(c => c.taskId), [result.id, 'TASK-20261230-001']);
    assert.deepEqual(result.queueIds, [result.id, result.id]);
    assert.equal(result.filterData, result.agent.toLowerCase());
    assert.ok(result.modalText.includes(result.text));
    assert.equal(result.modalInjected, 0);
  } finally {
    await browser.close();
  }
});
