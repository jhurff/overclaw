'use strict';
// False-alarm ledger panel on /swarm (TASK-20261226-009). Builds DOM nodes only
// (textContent), so ledger text is never parsed as HTML.
(function () {
  var SOURCE_ORDER = ['heartbeat_alerts', 'routine_health', 'task_board_stuck'];

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = String(text);
    return n;
  }

  function when(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    try {
      return d.toLocaleString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) + ' ET';
    } catch (e) { return d.toISOString(); }
  }

  function rate(w) {
    if (!w || w.falseAlarmRate == null) return 'No rate yet';
    return Math.round(w.falseAlarmRate * 100) + '% false (' + w['false'] + ' of ' + w.classified + ' classified)';
  }

  function classify(id, outcome, reason, done) {
    fetch('/api/swarm/flag-ledger/' + encodeURIComponent(id) + '/classify', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ outcome: outcome, reason: reason || '' })
    }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      done(null);
    }).catch(function (e) { done(e); });
  }

  function render(root, d) {
    root.textContent = '';
    var panel = el('section', 'fl-panel');
    panel.setAttribute('aria-labelledby', 'fl-title');
    var head = el('div', 'fl-head');
    var title = el('h2', 'fl-title', 'False-alarm ledger by monitor');
    title.id = 'fl-title';
    head.appendChild(title);
    panel.appendChild(head);

    var start = d.historyStartsAt ? 'History starts ' + when(d.historyStartsAt) + ' (first deploy of this ledger). Nothing earlier is filled in.'
      : 'History starts at the first observation after deploy. Nothing earlier is filled in.';
    panel.appendChild(el('p', 'fl-lead', start));
    if (d.demo) panel.appendChild(el('p', 'fl-note', 'Demo data: only flags seen in the sample data while this demo runs are recorded.'));

    var grid = el('div', 'fl-grid');
    SOURCE_ORDER.forEach(function (s) {
      var src = (d.sources || {})[s];
      if (!src) return;
      var card = el('div', 'fl-card');
      card.appendChild(el('h3', 'fl-card-title', src.label));
      ['7d', '30d'].forEach(function (wk) {
        var w = src.windows[wk] || {};
        var win = el('div', 'fl-win');
        win.appendChild(el('div', 'fl-win-label', wk === '7d' ? 'Last 7 days' : 'Last 30 days'));
        var dl = el('dl', 'fl-counts');
        [['Flags', 'flags'], ['Open', 'open'], ['Real', 'real'], ['False', 'false'], ['Unclassified', 'unclassified']].forEach(function (pair) {
          var cell = el('div', 'fl-count');
          cell.appendChild(el('dt', null, pair[0]));
          cell.appendChild(el('dd', 'fl-num', w[pair[1]] || 0));
          dl.appendChild(cell);
        });
        win.appendChild(dl);
        win.appendChild(el('div', 'fl-rate', 'False-alarm rate: ' + rate(w)));
        card.appendChild(win);
      });
      grid.appendChild(card);
    });
    panel.appendChild(grid);
    panel.appendChild(el('p', 'fl-note', 'Real: the owner had to act. False: cleared with no action, or superseded. Unclassified: cleared, but the evidence does not say. A rate is shown only when at least one flag is classified real or false. Agents classify a cleared row by writing 03 - Agents/Coordination/Flag Ledger.md with the ledger id, outcome real or false, and a reason. Signed-in editors can classify here with a reason.'));

    var rows = d.ledger || [];
    var det = el('details', 'fl-list');
    det.appendChild(el('summary', null, 'Ledger (' + (d.totalRows || 0) + ')'));
    if (!rows.length) {
      det.appendChild(el('p', 'fl-note', 'No flags recorded yet.'));
    } else {
      var ul = el('ul', 'fl-rows');
      rows.forEach(function (r) {
        var li = el('li', 'fl-row');
        var top = el('div', 'fl-row-top');
        top.appendChild(el('span', 'fl-badge fl-' + r.outcome, r.outcome));
        top.appendChild(el('span', 'fl-row-src', r.sourceLabel || r.source));
        li.appendChild(top);
        li.appendChild(el('div', 'fl-item', r.item));
        li.appendChild(el('div', 'fl-when', 'First seen ' + when(r.firstSeenAt) + ' · Cleared ' + (r.clearedAt ? when(r.clearedAt) : '—') + (!r.clearedAt && r.outcome !== 'open' ? ' · still open' : '')));
        if (r.outcomeReason) li.appendChild(el('div', 'fl-why', r.outcomeReason));
        if (d.canClassify && r.clearedAt) {
          var td = el('div', 'fl-actions');
          var reasonId = 'fl-reason-' + r.id;
          var lab = el('label', 'fl-why', 'Reason');
          lab.setAttribute('for', reasonId);
          var inp = el('input', 'fl-reason');
          inp.id = reasonId;
          inp.type = 'text';
          inp.maxLength = 240;
          inp.placeholder = 'Why this flag was real or false';
          td.appendChild(lab);
          td.appendChild(inp);
          td.appendChild(el('span', 'fl-why', 'Classify: '));
          ['real', 'false', 'unclassified'].forEach(function (o) {
            if (o === r.outcome) return;
            var b = el('button', 'fl-btn', o);
            b.type = 'button';
            b.setAttribute('aria-label', 'Mark ' + r.item + ' as ' + o);
            b.addEventListener('click', function () {
              b.disabled = true;
              classify(r.id, o, inp.value, function (err) {
                if (err) { b.disabled = false; b.textContent = 'Failed'; return; }
                load(root);
              });
            });
            td.appendChild(b);
          });
          li.appendChild(td);
        }
        ul.appendChild(li);
      });
      det.appendChild(ul);
    }
    panel.appendChild(det);
    root.appendChild(panel);
  }

  function load(root) {
    fetch('/api/swarm/flag-ledger', { credentials: 'same-origin' }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).then(function (d) {
      render(root, d || {});
      root.setAttribute('data-ready', '1');
    }).catch(function (e) {
      root.textContent = '';
      root.appendChild(el('p', 'fl-lead', 'False-alarm ledger is unavailable right now (' + (e && e.message ? e.message : 'error') + ').'));
      root.setAttribute('data-ready', 'error');
    });
  }

  function auto() {
    var nodes = document.querySelectorAll('[data-flag-ledger]');
    for (var i = 0; i < nodes.length; i++) {
      load(nodes[i]);
      (function (n) { setInterval(function () { if (!document.hidden) load(n); }, 120000); })(nodes[i]);
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', auto);
  else auto();
  window.OCFlagLedger = { _render: render };
})();
