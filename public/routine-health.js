/* Routine health panel (TASK-20261221-006): latest run outcome per routine, per agent.
 * Reads GET /api/swarm/routine-health. Mounted on the Swarm overview and on each agent page.
 * Everything is written with textContent; nothing from the payload is parsed as HTML. */
(function () {
  'use strict';

  var OUTCOME = {
    ok: { label: 'OK', glyph: '\u2713' },
    failed: { label: 'Failed', glyph: '\u2715' },
    partial: { label: 'Partial after failure', glyph: '\u25D1' },
    skipped: { label: 'Skipped', glyph: '\u21B7' },
    stuck: { label: 'Stuck', glyph: '\u25A0' },
    no_heartbeat: { label: 'No heartbeat', glyph: '\u25CB' },
    paused: { label: 'Paused', glyph: '\u23F8' },
    ended: { label: 'Ended', glyph: '\u23F9' },
  };

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function badge(outcome, extra) {
    var o = OUTCOME[outcome] || { label: String(outcome), glyph: '' };
    var b = el('span', 'rh-badge rh-' + String(outcome).replace(/[^a-z]/g, ''));
    b.appendChild(el('span', 'rh-glyph', o.glyph)).setAttribute('aria-hidden', 'true');
    b.appendChild(document.createTextNode(' ' + o.label + (extra ? ' ' + extra : '')));
    return b;
  }

  function docLink(path, text) {
    if (!path || typeof path !== 'string' || path.indexOf('..') !== -1) return el('span', null, text || '');
    var a = el('a', 'rh-doc', text);
    a.href = '/vault/doc?path=' + encodeURIComponent(path);
    return a;
  }

  function streak(r) {
    var parts = [];
    if (r.consecutiveFailures > 0) parts.push(r.consecutiveFailures + ' failed in a row');
    if (r.consecutiveSkips > 0) parts.push(r.consecutiveSkips + ' skipped in a row');
    return parts.join(', ');
  }

  function summaryLine(s) {
    s = s || {};
    return [
      (s.flagged || 0) + ' flagged',
      (s.failed || 0) + ' failed',
      (s.partial || 0) + ' partial after failure',
      (s.no_heartbeat || 0) + ' no heartbeat',
      (s.stuck || 0) + ' stuck',
      (s.skipped || 0) + ' skipped',
      (s.paused || 0) + ' paused',
      (s.ended || 0) + ' ended',
      (s.ok || 0) + ' ok',
      (s.routines || 0) + ' routines',
    ].join(' \u00B7 ');
  }

  function flaggedList(d, single) {
    var box = el('div', 'rh-flagged');
    var list = d.flagged || [];
    if (!list.length) {
      box.appendChild(el('p', 'rh-clear', '\u2713 No routine is failed, missing a heartbeat, or unexpectedly skipped.'));
      return box;
    }
    box.appendChild(el('h3', 'rh-sub', list.length + ' flagged ' + (list.length === 1 ? 'routine' : 'routines')));
    var ul = el('ul', 'rh-flag-list');
    list.forEach(function (r) {
      var li = el('li', 'rh-flag');
      li.appendChild(badge(r.outcome));
      li.appendChild(document.createTextNode(' '));
      if (!single) {
        var ag = el('a', 'rh-agent-link', r.agent);
        ag.href = '/agent?name=' + encodeURIComponent(r.agent);
        li.appendChild(ag);
        li.appendChild(document.createTextNode(' \u00B7 '));
      }
      li.appendChild(docLink(r.heartbeat, r.job));
      var st = streak(r);
      if (st) li.appendChild(document.createTextNode(' \u00B7 ' + st));
      if (r.lastRunET) li.appendChild(document.createTextNode(' \u00B7 last run ' + r.lastRunET));
      li.appendChild(el('div', 'rh-note', r.note || ('Flagged as ' + String(r.outcome || '').replace(/_/g, ' ') + '.')));
      ul.appendChild(li);
    });
    box.appendChild(ul);
    return box;
  }

  function routineTable(routines, agentName) {
    var wrap = el('div', 'rh-scroll');
    var t = el('table', 'rh-table');
    t.appendChild(el('caption', 'rh-sr', 'Routine health for ' + agentName));
    var head = el('thead');
    var hr = el('tr');
    ['Routine', 'Latest outcome', 'In a row', 'Last run (ET)', 'Heartbeat'].forEach(function (h) {
      var th = el('th', null, h);
      th.scope = 'col';
      hr.appendChild(th);
    });
    head.appendChild(hr);
    t.appendChild(head);
    var body = el('tbody');
    routines.forEach(function (r) {
      var tr = el('tr', 'rh-row rh-row-' + r.outcome);
      var th = el('th', 'rh-job', r.job);
      th.scope = 'row';
      th.setAttribute('data-label', 'Routine');
      if (r.learnedSchedule) th.appendChild(el('div', 'rh-learned', 'Learned schedule: ' + r.learnedSchedule));
      tr.appendChild(th);
      var o = el('td');
      o.setAttribute('data-label', 'Latest outcome');
      o.appendChild(badge(r.outcome, r.outcome === 'skipped' && r.scheduledSkip ? '(not scheduled)' : (r.cleared ? '(handled)' : '')));
      tr.appendChild(o);
      var s = el('td', null, streak(r) || '\u2014');
      s.setAttribute('data-label', 'In a row');
      tr.appendChild(s);
      var l = el('td', null, r.lastRunET || '\u2014');
      l.setAttribute('data-label', 'Last run (ET)');
      tr.appendChild(l);
      var h = el('td');
      h.setAttribute('data-label', 'Heartbeat');
      h.appendChild(r.heartbeat ? docLink(r.heartbeat, 'Open heartbeat') : el('span', null, '\u2014'));
      tr.appendChild(h);
      body.appendChild(tr);
      if (r.note && (r.outcome !== 'ok' || r.cleared || r.continuedAs)) {
        var er = el('tr', 'rh-why');
        var ec = el('td', null, r.note);
        ec.colSpan = 5;
        er.appendChild(ec);
        body.appendChild(er);
      }
    });
    t.appendChild(body);
    wrap.appendChild(t);
    return wrap;
  }

  function render(root, d, opts) {
    root.textContent = '';
    var single = !!opts.agent;
    var panel = el('section', 'rh-panel');
    panel.setAttribute('aria-labelledby', 'rh-title');
    var head = el('div', 'rh-head');
    var h = el('h2', 'rh-title', 'Routine health');
    h.id = 'rh-title';
    head.appendChild(h);
    head.appendChild(el('span', 'rh-sum', summaryLine(d.summary)));
    panel.appendChild(head);
    panel.appendChild(el('p', 'rh-lead', 'Latest run outcome for each routine: OK, failed, skipped, no heartbeat, paused, or ended. A missing heartbeat is not called stuck. Handled, resolved, paused, ended and not-scheduled runs are not flagged. A heartbeat that says the routine is on hold or paused until a time shows Paused until that time. Alias slugs of one routine count as that routine. A quiet-stop routine may stay silent up to its declared bound. Checked ' + (d.generatedAtET || '') + '.'));
    panel.appendChild(flaggedList(d, single));

    var how = el('details', 'rh-how');
    how.appendChild(el('summary', null, 'How routine health is worked out'));
    var ul = el('ul');
    ((d.rules && d.rules.method) || []).forEach(function (m) { ul.appendChild(el('li', null, m)); });
    how.appendChild(ul);
    panel.appendChild(how);

    var agents = d.agents || [];
    if (!agents.length) {
      panel.appendChild(el('p', 'rh-lead', single ? 'No recurring routines are tracked for this agent.' : 'No recurring routines are tracked yet.'));
    }
    agents.forEach(function (a) {
      var sec = el('details', 'rh-agent');
      if (single) sec.open = true;
      var sum = el('summary', 'rh-agent-sum');
      if (!single) sum.appendChild(el('span', 'rh-agent-name', a.name));
      else sum.appendChild(el('span', 'rh-agent-name', 'All routines'));
      var c = a.counts || {};
      ['failed', 'partial', 'no_heartbeat', 'stuck', 'skipped', 'paused', 'ended', 'ok'].forEach(function (k) {
        if (c[k]) {
          sum.appendChild(document.createTextNode(' '));
          sum.appendChild(badge(k, String(c[k])));
        }
      });
      sec.appendChild(sum);
      sec.appendChild(routineTable(a.routines || [], a.name));
      panel.appendChild(sec);
    });
    root.appendChild(panel);
  }

  function mount(root, opts) {
    opts = opts || {};
    if (!root) return;
    var url = '/api/swarm/routine-health' + (opts.agent ? '?agent=' + encodeURIComponent(opts.agent) : '');
    function load() {
      fetch(url, { credentials: 'same-origin' }).then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      }).then(function (d) {
        render(root, d, opts);
        root.setAttribute('data-ready', '1');
      }).catch(function (e) {
        root.textContent = '';
        root.appendChild(el('p', 'rh-lead', 'Routine health is unavailable right now (' + (e && e.message ? e.message : 'error') + ').'));
        root.setAttribute('data-ready', 'error');
      });
    }
    load();
    setInterval(function () { if (!document.hidden) load(); }, 120000);
  }

  window.OCRoutineHealth = { mount: mount, _render: render };
  function auto() {
    var nodes = document.querySelectorAll('[data-routine-health]');
    for (var i = 0; i < nodes.length; i++) mount(nodes[i], { agent: nodes[i].getAttribute('data-routine-health') || '' });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', auto); else auto();
})();
