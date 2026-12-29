/* Job cadence panel: expected rhythm, last run, next due (ET) and state per recurring job.
 * Reads GET /api/swarm/cadence. Mounted on the Swarm overview and on each agent page.
 * Everything is written with textContent; nothing from the payload is parsed as HTML. */
(function () {
  'use strict';

  var STATE = {
    late: { label: 'Late', glyph: '\u25B2' },
    on_time: { label: 'On time', glyph: '\u2713' },
    learning: { label: 'Learning', glyph: '\u2026' },
    one_off: { label: 'One-off', glyph: '\u25CB' },
    on_demand: { label: 'On demand', glyph: '\u25CB' },
    irregular: { label: 'Uneven', glyph: '~' },
    superseded: { label: 'Replaced', glyph: '\u21AA' },
    paused: { label: 'Paused', glyph: '\u23F8' },
    ended: { label: 'Ended', glyph: '\u23F9' },
    resumed: { label: 'Resume grace', glyph: '\u23F1' },
    retired: { label: 'Retired', glyph: '\u2715' },
    active: { label: 'Active', glyph: '\u2713' },
    inactive: { label: 'Not active', glyph: '\u2715' },
  };

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function pill(state) {
    var s = STATE[state] || { label: String(state), glyph: '' };
    var p = el('span', 'cd-pill cd-' + String(state).replace(/_/g, '-'));
    p.appendChild(el('span', 'cd-glyph', s.glyph));
    p.appendChild(document.createTextNode(' '));
    p.appendChild(el('span', null, s.label));
    return p;
  }

  function dur(ms) {
    var a = Math.abs(ms);
    if (a < 90 * 60000) return Math.max(1, Math.round(a / 60000)) + ' min';
    if (a < 36 * 3600000) return (a / 3600000).toFixed(1).replace(/\.0$/, '') + ' h';
    return (a / 86400000).toFixed(1).replace(/\.0$/, '') + ' days';
  }

  function whenEt(w) {
    if (!w) return '';
    if (typeof w === 'string') return w;
    return w.et || '';
  }

  function expandJob(j) {
    if (!j || j.job) return j;
    if (Object.prototype.toString.call(j) === '[object Array]') {
      return {
        job: j[0],
        state: j[1],
        expectedCadence: j[2] || null,
        learnedSchedule: j[3] || null,
        lastRun: j[4] ? { et: j[4] } : null,
        nextDue: j[5] ? { et: j[5] } : null,
        lateByMs: j[6] === '' || j[6] == null ? null : j[6],
        reason: j[7] || '',
        cadenceSource: j[8] || null,
      };
    }
    return {
      job: j.j,
      state: j.s,
      expectedCadence: j.c,
      learnedSchedule: j.g,
      lastRun: j.l ? { et: j.l } : null,
      nextDue: j.n ? { et: j.n } : null,
      lateByMs: j.b,
      reason: j.r || '',
      cadenceSource: j.src,
    };
  }

  function expandPayload(d) {
    if (!d || d.detail) return d;
    var out = d;
    out.flags = (d.flags || []).map(function (f) {
      return f.job ? f : { agent: f.a, job: f.j, lateByMs: f.b, reason: f.r };
    });
    out.paused = (d.paused || []).map(function (p) {
      if (p.job) return p;
      return {
        agent: p.a, job: p.j, state: p.s, reason: p.r || '',
        since: p.since ? { et: typeof p.since === 'string' ? p.since : p.since.et } : null,
        graceUntil: p.grace ? { et: p.grace } : (p.graceUntil || null),
      };
    });
    out.agents = (d.agents || []).map(function (a) {
      return {
        name: a.name,
        registryStatus: a.registryStatus,
        state: a.state,
        note: a.note,
        jobs: (a.jobs || []).map(expandJob),
      };
    });
    return out;
  }

  function jobTable(jobs, opts) {
    var wrap = el('div', 'cd-scroll');
    var t = el('table', 'cd-table');
    var cap = el('caption', 'cd-sr', opts.caption);
    t.appendChild(cap);
    var head = el('thead');
    var hr = el('tr');
    ['Job', 'State', 'Expected cadence', 'Last run (ET)', 'Next due (ET)'].forEach(function (h) {
      var th = el('th', null, h);
      th.scope = 'col';
      hr.appendChild(th);
    });
    head.appendChild(hr);
    t.appendChild(head);
    var body = el('tbody');
    jobs.forEach(function (j) {
      var tr = el('tr', 'cd-row cd-row-' + j.state.replace(/_/g, '-'));
      var th = el('th', 'cd-job', j.job);
      th.scope = 'row';
      th.setAttribute('data-label', 'Job');
      tr.appendChild(th);
      var s = el('td'); s.setAttribute('data-label', 'State'); s.appendChild(pill(j.state)); tr.appendChild(s);
      var c = el('td', null, j.expectedCadence || (j.state === 'learning' ? 'not enough runs yet' : '\u2014'));
      c.setAttribute('data-label', 'Expected cadence');
      if (j.cadenceSource === 'standing') c.title = 'From a Task Board standing row';
      if (j.learnedSchedule && j.learnedSchedule !== j.expectedCadence) {
        c.appendChild(el('div', 'cd-learned', 'Learned schedule: ' + j.learnedSchedule));
      }
      tr.appendChild(c);
      var l = el('td', null, whenEt(j.lastRun) || '\u2014'); l.setAttribute('data-label', 'Last run (ET)'); tr.appendChild(l);
      var n = el('td', null, whenEt(j.nextDue) || '\u2014'); n.setAttribute('data-label', 'Next due (ET)'); tr.appendChild(n);
      body.appendChild(tr);
      var why = j.reason;
      if (why && (j.state === 'late' || j.state === 'irregular' || j.state === 'superseded' || j.state === 'paused' || j.state === 'resumed' || j.state === 'learning' || j.state === 'one_off')) {
        var er = el('tr', 'cd-why');
        var ec = el('td', null, null);
        ec.colSpan = 5;
        var txt = why;
        if (j.state === 'late' && j.lateByMs != null) txt += ' Late by ' + dur(j.lateByMs) + '.';
        ec.appendChild(el('span', null, txt));
        if (j.state === 'late' && j.evidence && j.evidence.lastRuns) {
          var ul = el('ul', 'cd-ev');
          j.evidence.lastRuns.forEach(function (r) { ul.appendChild(el('li', null, r.et + ' \u00B7 ' + r.file)); });
          ec.appendChild(ul);
        }
        er.appendChild(ec);
        body.appendChild(er);
      }
    });
    t.appendChild(body);
    wrap.appendChild(t);
    return wrap;
  }

  function visibleCounts(d) {
    var counts = { late: 0, on_time: 0, learning: 0, one_off: 0, paused: 0, resumed: 0, superseded: 0 };
    var onDemand = 0;
    (d.agents || []).forEach(function (a) {
      if (a.state === 'on_demand') onDemand += 1;
      (a.jobs || []).forEach(function (j) {
        if (counts[j.state] != null) counts[j.state] += 1;
      });
    });
    counts.onDemand = onDemand;
    return counts;
  }

  function summaryLine(d) {
    var c = visibleCounts(d);
    return [
      c.late + ' late',
      c.paused + ' paused',
      c.resumed + ' resume grace',
      c.superseded + ' superseded',
      c.on_time + ' on time',
      c.learning + ' learning',
      c.one_off + ' one-off',
      c.onDemand + ' on-demand agents',
    ].join(' \u00B7 ');
  }

  function pausedList(d, single) {
    var items = [];
    if (d.paused && d.paused.length) {
      d.paused.forEach(function (p) {
        items.push({
          agent: p.agent,
          job: p.job,
          state: p.state || 'paused',
          reason: p.reason || '',
          since: whenEt(p.since),
          graceUntil: whenEt(p.graceUntil),
        });
      });
    } else {
      (d.agents || []).forEach(function (a) {
        (a.jobs || []).forEach(function (j) {
          if (j.state === 'paused' || j.state === 'resumed' || j.state === 'ended') {
            items.push({
              agent: a.name,
              job: j.job,
              state: j.state,
              reason: j.reason || '',
              since: j.pauseSince && j.pauseSince.et ? j.pauseSince.et : '',
              graceUntil: j.graceUntil && j.graceUntil.et ? j.graceUntil.et : '',
            });
          }
        });
      });
    }
    if (!items.length) return null;
    var box = el('div', 'cd-paused');
    box.appendChild(el('h3', 'cd-sub', items.length + ' paused / ended / resume grace'));
    box.appendChild(el('p', 'cd-none', 'Read-only. Paused, ended and resume-grace jobs are not flagged late.'));
    var ul = el('ul', 'cd-paused-list');
    items.forEach(function (p) {
      var li = el('li');
      if (!single) {
        li.appendChild(el('span', 'cd-paused-agent', p.agent));
        li.appendChild(document.createTextNode(' \u00B7 '));
      }
      li.appendChild(el('span', 'cd-paused-job', p.job));
      if (p.state === 'resumed') li.appendChild(document.createTextNode(' (resume grace)'));
      if (p.state === 'ended') li.appendChild(document.createTextNode(' (ended)'));
      if (p.since) li.appendChild(document.createTextNode(' \u00B7 since ' + p.since));
      if (p.graceUntil) li.appendChild(document.createTextNode(' \u00B7 until ' + p.graceUntil));
      if (p.reason) li.appendChild(document.createTextNode(' \u2014 ' + p.reason));
      ul.appendChild(li);
    });
    box.appendChild(ul);
    return box;
  }

  function render(root, d, opts) {
    d = expandPayload(d || {});
    root.textContent = '';
    var panel = el('section', 'cd-panel');
    panel.setAttribute('aria-labelledby', 'cd-title');
    var head = el('div', 'cd-head');
    var h = el('h2', 'cd-title', 'Job cadence');
    h.id = 'cd-title';
    head.appendChild(h);
    head.appendChild(el('span', 'cd-sum', summaryLine(d)));
    panel.appendChild(head);
    panel.appendChild(el('p', 'cd-note', 'A job is late only when its last run is older than twice its own interval plus 30 minutes. Times are Eastern. Checked ' + d.generatedAtET + '.'));

    var how = el('details', 'cd-how');
    how.appendChild(el('summary', null, 'How cadence is worked out'));
    var ul = el('ul');
    (d.rules.method || []).forEach(function (m) { ul.appendChild(el('li', null, m)); });
    how.appendChild(ul);
    panel.appendChild(how);

    var single = !!opts.agent;
    if (d.flags.length) {
      var fl = el('div', 'cd-flags');
      fl.appendChild(el('h3', 'cd-sub', d.flags.length + ' late ' + (d.flags.length === 1 ? 'job' : 'jobs')));
      panel.appendChild(fl);
    }
    var pausedBox = pausedList(d, single);
    if (pausedBox) panel.appendChild(pausedBox);

    var agents = d.agents.slice();
    var quiet = [];
    agents.forEach(function (a) {
      var shown = a.jobs.filter(function (j) { return j.state !== 'learning' && j.state !== 'one_off' && j.state !== 'on_demand'; });
      var learning = a.jobs.filter(function (j) { return j.state === 'learning'; });
      var oneOff = a.jobs.filter(function (j) { return j.state === 'one_off'; });
      var onDemandJobs = a.jobs.filter(function (j) { return j.state === 'on_demand'; });
      if (!single && !shown.length && !learning.length && !oneOff.length && !onDemandJobs.length) { quiet.push(a); return; }
      if (!single && a.state !== 'active' && !shown.length) { quiet.push(a); return; }
      var sec = el('section', 'cd-agent');
      if (!single) {
        var hh = el('h3', 'cd-sub');
        var link = el('a', 'cd-agent-link', a.name);
        link.href = '/agent?name=' + encodeURIComponent(a.name);
        hh.appendChild(link);
        hh.appendChild(document.createTextNode(' '));
        hh.appendChild(pill(a.state));
        sec.appendChild(hh);
      } else {
        var st = el('p', 'cd-agent-state');
        st.appendChild(document.createTextNode('Agent state: '));
        st.appendChild(pill(a.state));
        sec.appendChild(st);
      }
      if (a.state === 'on_demand') {
        sec.appendChild(el('p', 'cd-none', 'On demand: the registry lists no routines for this agent, so nothing is due on a schedule and it is never flagged.'));
      } else if (a.state === 'retired' || a.state === 'inactive') {
        sec.appendChild(el('p', 'cd-none', 'Not active in the registry (' + (a.registryStatus || 'no status') + '). Never flagged.'));
      }
      if (a.note) sec.appendChild(el('p', 'cd-none', a.note));
      if (shown.length) sec.appendChild(jobTable(shown, { caption: 'Jobs for ' + a.name }));
      else if (a.state === 'active') sec.appendChild(el('p', 'cd-none', 'No job has a measured rhythm yet.'));
      if (learning.length) {
        var det = el('details', 'cd-learn');
        det.appendChild(el('summary', null, learning.length + ' learning ' + (learning.length === 1 ? 'job' : 'jobs') + ' (under 3 runs on 3 days, never flagged)'));
        det.appendChild(jobTable(learning, { caption: 'Learning jobs for ' + a.name }));
        sec.appendChild(det);
      }
      if (oneOff.length) {
        var detOff = el('details', 'cd-learn');
        detOff.appendChild(el('summary', null, oneOff.length + ' one-off ' + (oneOff.length === 1 ? 'job' : 'jobs') + ' (1 run in 14 days, never flagged)'));
        detOff.appendChild(jobTable(oneOff, { caption: 'One-off jobs for ' + a.name }));
        sec.appendChild(detOff);
      }
      if (onDemandJobs.length) {
        var det2 = el('details', 'cd-learn');
        det2.appendChild(el('summary', null, onDemandJobs.length + ' on-demand ' + (onDemandJobs.length === 1 ? 'job' : 'jobs') + ' (never flagged)'));
        det2.appendChild(jobTable(onDemandJobs, { caption: 'On-demand jobs for ' + a.name }));
        sec.appendChild(det2);
      }
      panel.appendChild(sec);
    });
    if (quiet.length) {
      var q = el('p', 'cd-quiet');
      q.appendChild(document.createTextNode('Not evaluated (never flagged): '));
      quiet.forEach(function (a, i) {
        if (i) q.appendChild(document.createTextNode(', '));
        q.appendChild(document.createTextNode(a.name + ' (' + (STATE[a.state] || { label: a.state }).label.toLowerCase() + ')'));
      });
      panel.appendChild(q);
    }
    if (single && !agents.length) panel.appendChild(el('p', 'cd-none', 'This agent is not in the registry, so no cadence is tracked.'));
    root.appendChild(panel);
  }

  function mount(root, opts) {
    opts = opts || {};
    if (!root) return;
    // Swarm overview uses the slim default. Agent pages ask for detail=1 so late-job evidence stays available.
    var url = '/api/swarm/cadence' + (opts.agent
      ? '?agent=' + encodeURIComponent(opts.agent) + '&detail=1'
      : '');
    function load() {
      fetch(url, { credentials: 'same-origin' }).then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      }).then(function (d) {
        render(root, d, opts);
        root.setAttribute('data-ready', '1');
      }).catch(function (e) {
        root.textContent = '';
        var p = el('p', 'cd-none', 'Cadence is unavailable right now (' + (e && e.message ? e.message : 'error') + ').');
        root.appendChild(p);
        root.setAttribute('data-ready', 'error');
      });
    }
    load();
    setInterval(function () { if (!document.hidden) load(); }, 120000);
  }

  window.OCCadence = { mount: mount, _render: render };
  function auto() {
    var nodes = document.querySelectorAll('[data-cadence]');
    for (var i = 0; i < nodes.length; i++) mount(nodes[i], { agent: nodes[i].getAttribute('data-cadence') || '' });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', auto); else auto();
})();
