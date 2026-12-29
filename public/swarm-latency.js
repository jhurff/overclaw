'use strict';
// Monitor speed panel on /swarm (TASK-20261228-008). Reads p50/p95 from
// GET /api/swarm/flag-ledger. Text only; nothing from the payload is HTML.
(function () {
  var ORDER = [
    ['summary', 'Summary'],
    ['cadence', 'Cadence'],
    ['taskboard', 'Task board'],
    ['flag-ledger', 'Flag ledger'],
  ];

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = String(text);
    return n;
  }

  function ms(v) {
    return v == null ? 'n/a' : Math.round(v) + ' ms';
  }

  function render(root, latency) {
    root.textContent = '';
    var panel = el('section', 'lat-panel');
    panel.setAttribute('aria-labelledby', 'lat-title');
    panel.tabIndex = -1;
    var head = el('div', 'lat-head');
    var title = el('h2', 'lat-title', 'Monitor speed');
    title.id = 'lat-title';
    head.appendChild(title);
    panel.appendChild(head);

    var budget = (latency && latency.budget) || { p50Ms: 300, p95Ms: 600 };
    panel.appendChild(el('p', 'lat-lead',
      'Server time for the Swarm monitor APIs. Budget: p50 under ' + budget.p50Ms +
      ' ms, p95 under ' + budget.p95Ms + ' ms.'));

    var alertOn = !!(latency && latency.alert);
    var status = el('p', 'lat-status' + (alertOn ? ' is-slow' : ''),
      alertOn
        ? 'p95 has been over budget for ' + (latency.overBudgetStreak || 3) + ' checks in a row.'
        : 'Within budget, or not enough checks yet to raise a slow warning.');
    status.setAttribute('role', 'status');
    panel.appendChild(status);

    var grid = el('div', 'lat-grid');
    ORDER.forEach(function (pair) {
      var row = ((latency && latency.endpoints) || {})[pair[0]] || {};
      var card = el('div', 'lat-card');
      card.appendChild(el('div', 'lat-name', pair[1]));
      card.appendChild(el('div', 'lat-metric', 'p50 ' + ms(row.p50Ms)));
      card.appendChild(el('div', 'lat-metric', 'p95 ' + ms(row.p95Ms)));
      card.appendChild(el('div', 'lat-metric', (row.samples || 0) + ' samples'));
      grid.appendChild(card);
    });
    panel.appendChild(grid);
    panel.appendChild(el('p', 'lat-note',
      (latency && latency.note) || 'Alert stays off unless p95 is over budget for 3 checks in a row.'));
    root.appendChild(panel);
  }

  function load(root) {
    fetch('/api/swarm/flag-ledger', { credentials: 'same-origin' }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).then(function (d) {
      render(root, (d && d.latency) || {});
      root.setAttribute('data-ready', '1');
    }).catch(function (e) {
      root.textContent = '';
      root.appendChild(el('p', 'lat-lead', 'Monitor speed is unavailable right now (' + (e && e.message ? e.message : 'error') + ').'));
      root.setAttribute('data-ready', 'error');
    });
  }

  function auto() {
    var nodes = document.querySelectorAll('[data-swarm-latency]');
    for (var i = 0; i < nodes.length; i++) {
      load(nodes[i]);
      (function (n) { setInterval(function () { if (!document.hidden) load(n); }, 30000); })(nodes[i]);
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', auto);
  else auto();
  window.OCSwarmLatency = { _render: render };
})();
