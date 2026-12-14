/* Live Swarm Feed panel and roster status for /swarm.
 * Polls /api/feed?since=... every few seconds and inserts new events at the top.
 * All text from the server is written with textContent, never innerHTML. */
(function () {
  'use strict';

  var POLL_MS = 5000;
  var OVERLAP_MS = 15000;      // re-ask a little history so a slow write is never missed
  var MAX_EVENTS = 300;
  var ACTIVE_MS = 15 * 60 * 1000;
  var CHIP_KEY = 'oc-feed-chips';
  var CHIPS = [
    { id: 'tasks', label: 'Tasks', types: ['task_update'] },
    { id: 'writes', label: 'Writes', types: ['brain_write'] },
    { id: 'checkins', label: 'Check-ins', types: ['heartbeat'] },
    { id: 'alerts', label: 'Alerts', types: ['alert'] },
    { id: 'reads', label: 'Reads', types: ['brain_read', 'brain_search', 'brain_list'] }
  ];
  var DEFAULT_ON = { tasks: true, writes: true, checkins: true, alerts: true, reads: false };

  var root = null;
  var els = {};
  var events = [];
  var ids = Object.create(null);
  var skew = 0;
  var lastServerTime = 0;
  var lastOkAt = 0;
  var stats = null;
  var timer = null;
  var polling = false;
  var chipsOn = loadChips();
  var replay = { on: false, label: '' };

  function loadChips() {
    var on = {};
    var saved = null;
    try { saved = JSON.parse(localStorage.getItem(CHIP_KEY) || 'null'); } catch (e) { saved = null; }
    CHIPS.forEach(function (c) {
      on[c.id] = saved && typeof saved[c.id] === 'boolean' ? saved[c.id] : DEFAULT_ON[c.id];
    });
    return on;
  }
  function saveChips() {
    try { localStorage.setItem(CHIP_KEY, JSON.stringify(chipsOn)); } catch (e) { /* private mode */ }
  }

  function norm(s) { return String(s == null ? '' : s).toLowerCase().replace(/[^a-z0-9]/g, ''); }
  function nowMs() { return Date.now() + skew; }
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function relTime(ts) {
    var ms = Math.max(0, nowMs() - ts);
    if (ms < 60000) return 'just now';
    var m = Math.floor(ms / 60000);
    if (m < 60) return m + 'm ago';
    var h = Math.floor(m / 60);
    if (h < 24) return h + 'h ago';
    return Math.floor(h / 24) + 'd ago';
  }

  function agentColor(key) {
    var map = window.__OC_AGENT_COLORS__ || {};
    var n = norm(key);
    if (map[n]) return map[n];
    var h = 0;
    for (var i = 0; i < n.length; i++) h = (h * 31 + n.charCodeAt(i)) >>> 0;
    return 'var(--oc-series-' + ((h % 8) + 1) + ')';
  }
  function agentTextColor(key) {
    var raw = agentColor(key);
    var C = window.OCContrast;
    var bg = (window.ocToken && window.ocToken('--oc-bg-card')) || '';
    var resolved = C && C.resolvePaint ? C.resolvePaint(raw) : raw;
    return (C && bg && C.clampToContrast(resolved, bg, C.AA_TEXT)) || raw;
  }
  function paintDot(dot, key) {
    if (!dot) return;
    var raw = agentColor(key);
    var C = window.OCContrast;
    var bg = (window.ocToken && window.ocToken('--oc-bg-card')) || '';
    var resolved = C && C.resolvePaint ? C.resolvePaint(raw) : raw;
    var fill = (C && bg && C.clampToContrast(resolved, bg, C.AA_UI)) || raw;
    dot.style.background = fill;
    dot.setAttribute('data-oc-fill', raw);
    if (C && C.inkColor) {
      var letter = C.inkColor(C.resolvePaint ? C.resolvePaint(fill) : fill, C.AA_TEXT);
      if (letter) dot.style.color = letter;
    }
  }

  /* Links: agent detail page and the Brain document an event touched. */
  function agentHref(name) { return '/agent?name=' + encodeURIComponent(String(name || '').toLowerCase()); }
  function docHref(e) {
    var p = e && e.detail;
    return p && /\.md$/i.test(p) ? '/brain?path=' + encodeURIComponent(p) : '';
  }
  function clock(ts) {
    return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }

  function chipFor(type) {
    for (var i = 0; i < CHIPS.length; i++) if (CHIPS[i].types.indexOf(type) !== -1) return CHIPS[i].id;
    return 'writes';
  }
  function visible(e) { return !!chipsOn[chipFor(e.type)]; }

  /* ── Panel skeleton ─────────────────────────────────────────────── */
  function build() {
    root.textContent = '';
    var panel = el('section', 'lf-panel');
    panel.setAttribute('aria-label', 'Live swarm feed');

    var head = el('div', 'lf-head');
    head.appendChild(el('h2', 'lf-title', 'Live Swarm Feed'));
    els.live = el('span', 'lf-live');
    els.live.appendChild(el('span', 'lf-pulse'));
    els.liveLabel = el('span', null, 'LIVE');
    els.live.appendChild(els.liveLabel);
    head.appendChild(els.live);
    els.updated = el('span', 'lf-updated', 'connecting');
    head.appendChild(els.updated);
    var full = el('a', 'lf-fulllink', 'Full Activity Log \u2192');
    full.href = '/activity';
    head.appendChild(full);
    panel.appendChild(head);

    var counters = el('div', 'lf-counters');
    els.c15 = counter(counters, '15 min', 'events');
    els.c60 = counter(counters, '1 hour', 'events');
    els.cAgents = counter(counters, 'agents', 'active now');
    var spark = el('div', 'lf-spark');
    els.spark = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    els.spark.setAttribute('viewBox', '0 0 120 26');
    els.spark.setAttribute('preserveAspectRatio', 'none');
    els.spark.setAttribute('role', 'img');
    els.spark.setAttribute('aria-label', 'Events per minute, last 30 minutes');
    spark.appendChild(els.spark);
    spark.appendChild(el('span', null, 'events / min, 30 min'));
    counters.appendChild(spark);
    panel.appendChild(counters);

    var chips = el('div', 'lf-chips');
    chips.setAttribute('role', 'group');
    chips.setAttribute('aria-label', 'Event type filters');
    els.chips = {};
    CHIPS.forEach(function (c) {
      var b = el('button', 'lf-chip', c.label);
      b.type = 'button';
      b.setAttribute('aria-pressed', chipsOn[c.id] ? 'true' : 'false');
      var count = el('small', null, '0');
      b.appendChild(count);
      b.addEventListener('click', function () {
        chipsOn[c.id] = !chipsOn[c.id];
        b.setAttribute('aria-pressed', chipsOn[c.id] ? 'true' : 'false');
        saveChips();
        renderAll();
      });
      els.chips[c.id] = { button: b, count: count };
      chips.appendChild(b);
    });
    panel.appendChild(chips);

    els.list = el('ul', 'lf-list');
    els.list.setAttribute('aria-live', 'off');
    // A click anywhere on a row opens the document it touched (links inside keep their own target).
    els.list.addEventListener('click', function (ev) {
      if (ev.target.closest('a')) return;
      var li = ev.target.closest('li[data-href]');
      if (!li) return;
      var doc = li.getAttribute('data-doc');
      if (!doc) return;
      var href = '/brain?path=' + encodeURIComponent(doc);
      if (ev.metaKey || ev.ctrlKey) window.open(href, '_blank'); else location.href = href;
    });
    panel.appendChild(els.list);
    root.appendChild(panel);
  }

  function counter(parent, label, sub) {
    var box = el('div', 'lf-counter');
    var num = el('b', null, '\u2013');
    box.appendChild(num);
    box.appendChild(el('span', null, label + ' ' + sub));
    parent.appendChild(box);
    return num;
  }

  /* ── Rendering ──────────────────────────────────────────────────── */
  function renderItem(e, animate) {
    var li = el('li', 'lf-item' + (animate ? ' lf-new' : ''));
    li.dataset.id = e.id;
    li.dataset.ts = String(e.ts);

    var href = docHref(e);
    if (href) { li.dataset.href = href; li.dataset.doc = e.detail; li.className += ' lf-has-doc'; li.title = 'Open ' + e.detail; }

    var r1 = el('div', 'lf-r1');
    var time = el('span', 'lf-time', replay.on ? clock(e.ts) : relTime(e.ts));
    time.dataset.ts = String(e.ts);
    r1.appendChild(time);
    var dot = el('span', 'lf-dot', (e.agent || '?').charAt(0));
    paintDot(dot, e.agent);
    dot.setAttribute('aria-hidden', 'true');
    r1.appendChild(dot);
    var who = el('a', 'lf-agent', e.agent);
    who.href = agentHref(e.agent);
    who.title = 'Open ' + e.agent + ' details';
    r1.appendChild(who);
    r1.appendChild(el('span', 'lf-verb lf-verb-' + String(e.verb).replace(/[^a-z-]/g, ''), e.verb));
    var target = el(href ? 'a' : 'span', 'lf-target' + (href ? ' lf-doc-link' : ''), e.target || '');
    if (href) target.href = href;
    target.title = e.detail || e.target || '';
    r1.appendChild(target);
    if (e.ok === false) {
      r1.appendChild(el('span', 'lf-metric is-err', 'ERR'));
    } else if (e.version) {
      r1.appendChild(el('span', 'lf-metric', 'v' + e.version));
    }
    li.appendChild(r1);

    var r2 = el('div', 'lf-r2', e.summary || '');
    r2.title = e.summary || '';
    li.appendChild(r2);
    return li;
  }

  function emptyNote() {
    var li = el('li', 'lf-empty');
    var anyHidden = events.length > 0;
    li.textContent = anyHidden
      ? 'Nothing matches these filters. Turn on Reads to see raw reads and searches.'
      : 'No swarm activity yet.';
    return li;
  }

  function renderAll() {
    els.list.textContent = '';
    var shown = 0;
    for (var i = 0; i < events.length && shown < MAX_EVENTS; i++) {
      if (!visible(events[i])) continue;
      els.list.appendChild(renderItem(events[i], false));
      shown++;
    }
    if (!shown) els.list.appendChild(emptyNote());
    renderChipCounts();
  }

  function renderChipCounts() {
    var counts = {};
    CHIPS.forEach(function (c) { counts[c.id] = 0; });
    events.forEach(function (e) { counts[chipFor(e.type)]++; });
    CHIPS.forEach(function (c) { els.chips[c.id].count.textContent = String(counts[c.id]); });
  }

  function insertLive(fresh) {
    var list = els.list;
    var empty = list.querySelector('.lf-empty');
    if (empty) list.removeChild(empty);
    var scrolled = list.scrollTop > 4;
    // Oldest first, so the newest ends up on top.
    fresh.slice().sort(function (a, b) { return a.ts - b.ts; }).forEach(function (e) {
      if (!visible(e)) return;
      var node = renderItem(e, !scrolled);
      var ref = list.firstChild;
      while (ref && Number(ref.dataset.ts) > e.ts) ref = ref.nextSibling;
      var onTop = ref === list.firstChild;
      list.insertBefore(node, ref);
      // Keep what the reader is looking at in place when new rows land above it.
      if (scrolled && onTop) list.scrollTop += node.offsetHeight;
    });
    while (list.children.length > MAX_EVENTS) list.removeChild(list.lastChild);
    if (!list.children.length) list.appendChild(emptyNote());
  }

  function renderStats() {
    if (!stats) return;
    els.c15.textContent = String(stats.events15m);
    els.c60.textContent = String(stats.events60m);
    els.cAgents.textContent = String(stats.agentsActive);
    els.cAgents.parentNode.title = (stats.activeAgents || []).join(', ');
    var svg = els.spark;
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    var data = stats.sparkline || [];
    var max = Math.max.apply(null, data.concat([1]));
    var w = 120 / (data.length || 1);
    data.forEach(function (v, i) {
      var h = v ? Math.max(3, (v / max) * 24) : 1.5;
      var r = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
      r.setAttribute('x', String(i * w + 0.5));
      r.setAttribute('width', String(Math.max(1, w - 1)));
      r.setAttribute('y', String(26 - h));
      r.setAttribute('height', String(h));
      if (!v) r.setAttribute('class', 'is-zero');
      svg.appendChild(r);
    });
  }

  function setLive(ok) {
    if (ok) lastOkAt = Date.now();
    tickLabel();
  }
  function tickLabel() {
    if (replay.on) {
      els.live.classList.remove('is-stale');
      els.live.classList.add('is-replay');
      els.liveLabel.textContent = 'REPLAY ' + replay.label;
      els.updated.textContent = 'live paused';
      return;
    }
    els.live.classList.remove('is-replay');
    var age = lastOkAt ? Math.round((Date.now() - lastOkAt) / 1000) : null;
    var stale = age === null || age > 20;
    els.live.classList.toggle('is-stale', stale);
    els.liveLabel.textContent = stale ? 'OFFLINE' : 'LIVE';
    els.updated.textContent = age === null ? 'connecting' : (age < 3 ? 'updated now' : 'updated ' + age + 's ago');
  }
  function tickTimes() {
    if (replay.on) return;
    var spans = els.list.querySelectorAll('.lf-time');
    for (var i = 0; i < spans.length; i++) spans[i].textContent = relTime(Number(spans[i].dataset.ts));
  }

  /* ── Data ───────────────────────────────────────────────────────── */
  function getJSON(url) {
    var ctl = typeof AbortController === 'function' ? new AbortController() : null;
    var t = ctl ? setTimeout(function () { ctl.abort(); }, 8000) : null;
    return fetch(url, { cache: 'no-store', signal: ctl ? ctl.signal : undefined }).then(function (r) {
      if (t) clearTimeout(t);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }, function (err) { if (t) clearTimeout(t); throw err; });
  }

  function absorb(data, initial) {
    if (typeof data.serverTime === 'number') {
      skew = data.serverTime - Date.now();
      lastServerTime = data.serverTime;
    }
    stats = data.stats || stats;
    var incoming = (data.events || []).filter(function (e) { return e && e.id && !ids[e.id]; });
    incoming.forEach(function (e) { ids[e.id] = true; });
    if (initial) {
      events = incoming;
      renderAll();
    } else if (incoming.length) {
      events = incoming.concat(events).sort(function (a, b) { return b.ts - a.ts; }).slice(0, MAX_EVENTS * 2);
      if (!replay.on) { insertLive(incoming); renderChipCounts(); }
    }
    renderStats();
    refreshRoster();
    emit('oc-feed', { events: incoming, stats: stats, initial: !!initial, serverTime: lastServerTime, replay: false });
    return incoming.length;
  }

  /* Other widgets on the page (the reactor) listen for these. */
  function emit(name, detail) {
    try { window.dispatchEvent(new CustomEvent(name, { detail: detail })); } catch (e) { /* old browser */ }
  }

  function poll() {
    if (polling) return;
    if (document.hidden) { schedule(); return; }
    polling = true;
    var since = Math.max(1, (lastServerTime || nowMs()) - OVERLAP_MS);
    getJSON('/api/feed?limit=200&since=' + since).then(function (data) {
      absorb(data, false);
      setLive(true);
    }).catch(function () {
      tickLabel();
    }).then(function () {
      polling = false;
      schedule();
    });
  }
  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(poll, POLL_MS);
  }

  function start() {
    getJSON('/api/feed?limit=300').then(function (data) {
      absorb(data, true);
      setLive(true);
    }).catch(function () {
      els.list.textContent = '';
      els.list.appendChild(el('li', 'lf-empty', 'Could not load the feed. Retrying.'));
      tickLabel();
    }).then(schedule);
  }

  /* ── Roster: Working / Idle and what each agent is doing ────────── */
  function taskMatches(cell, key) {
    var toks = String(cell || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    return toks.indexOf(key) !== -1 || norm(cell) === key;
  }
  function cleanTitle(t) {
    var s = String(t || '').replace(/\*\*/g, '').replace(/\u2014.*$/, '').trim();
    return s.length > 90 ? s.slice(0, 89) + '\u2026' : s;
  }
  function tail(p) {
    var parts = String(p || '').split('/');
    return (parts.pop() || '').replace(/\.md$/i, '');
  }

  function refreshRoster() {
    var cards = document.querySelectorAll('.agent-card[data-agent]');
    if (!cards.length) return;
    var summary = window.__OC_SUMMARY__ || {};
    var inprog = (summary.taskBoard && summary.taskBoard.inProgress) || [];
    var brain = {};
    (summary.brainActivity || []).forEach(function (b) { brain[norm(b.agent)] = b; });
    var feedAgents = {};
    var src = (stats && stats.agents) || {};
    Object.keys(src).forEach(function (k) {
      var n = norm(k);
      var cur = feedAgents[n] || { last: null, lastWork: null };
      if (src[k].last && (!cur.last || src[k].last.ts > cur.last.ts)) cur.last = src[k].last;
      if (src[k].lastWork && (!cur.lastWork || src[k].lastWork.ts > cur.lastWork.ts)) cur.lastWork = src[k].lastWork;
      feedAgents[n] = cur;
    });
    var now = nowMs();
    var roster = [];

    // Keep avatar dots in step with the roster colors once the roster has loaded.
    var dots = els.list ? els.list.querySelectorAll('.lf-item') : [];
    for (var d = 0; d < dots.length; d++) {
      var dot = dots[d].querySelector('.lf-dot');
      var nm = dots[d].querySelector('.lf-agent');
      if (dot && nm) paintDot(dot, nm.textContent);
    }

    for (var i = 0; i < cards.length; i++) {
      var card = cards[i];
      var key = card.getAttribute('data-agent');
      var tasks = inprog.filter(function (t) { return taskMatches(t.agent, key); });
      var f = feedAgents[key] || { last: null, lastWork: null };
      var b = brain[key] || null;

      var workTs = Math.max(f.lastWork ? f.lastWork.ts : 0, b && b.last_ts ? b.last_ts : 0);
      var working = tasks.length > 0 || (workTs > 0 && now - workTs < ACTIVE_MS);

      var cand = null;
      [f.lastWork, f.last].forEach(function (c) { if (c && (!cand || c.ts > cand.ts)) cand = c; });
      if (b && b.last_ts && (!cand || b.last_ts > cand.ts)) {
        cand = { ts: b.last_ts, verb: b.last_op || 'activity', target: tail(b.last_path) || 'BRAIN' };
      }

      roster.push({ key: key, name: (card.querySelector('.ac-name') || {}).textContent || key, working: working, color: agentColor(key) });
      card.classList.toggle('is-working', working);
      var state = card.querySelector('.lf-state');
      if (state) {
        state.textContent = working ? 'Working' : 'Idle';
        state.className = 'lf-state ' + (working ? 'is-working' : 'is-idle');
      }
      var line = card.querySelector('.ac-live');
      if (!line) continue;
      line.textContent = '';
      if (tasks.length) {
        line.appendChild(el('span', 'lf-live-verb', 'task'));
        line.appendChild(el('span', 'lf-live-task', cleanTitle(tasks[0].title) || tasks[0].taskId));
        if (tasks.length > 1) line.appendChild(el('span', 'lf-live-when', ' +' + (tasks.length - 1) + ' more'));
      } else if (cand) {
        line.appendChild(el('span', 'lf-live-verb', cand.verb));
        line.appendChild(el('span', null, String(cand.target || '').toUpperCase() + ' '));
        line.appendChild(el('span', 'lf-live-when', relTime(cand.ts)));
      } else {
        line.appendChild(el('span', 'lf-live-when', 'No recent activity'));
      }
    }
    emit('oc-roster', { agents: roster });
  }

  function init() {
    root = document.getElementById('lf-root');
    if (!root) return;
    build();
    start();
    setInterval(tickLabel, 1000);
    setInterval(function () { tickTimes(); refreshRoster(); }, 15000);
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) { clearTimeout(timer); poll(); }
    });
  }

  /* Replay: the timeline pushes historical events through the list instead of live ones. */
  function enterReplay(label) {
    if (!replay.on) { replay.on = true; els.list.textContent = ''; els.list.appendChild(el('li', 'lf-empty', 'Replaying\u2026')); }
    setReplayLabel(label);
  }
  function setReplayLabel(label) { replay.label = label || ''; tickLabel(); }
  function resetReplay(label) {
    if (!replay.on) return;
    els.list.textContent = '';
    els.list.appendChild(el('li', 'lf-empty', 'Replaying\u2026'));
    setReplayLabel(label);
  }
  function replayPush(list) {
    if (!replay.on || !list || !list.length) return;
    insertLive(list);
  }
  function exitReplay() {
    if (!replay.on) return;
    replay.on = false;
    renderAll();
    tickLabel();
  }

  window.OCFeed = {
    agentHref: agentHref, docHref: docHref, enterReplay: enterReplay, setReplayLabel: setReplayLabel,
    resetReplay: resetReplay, replayPush: replayPush, exitReplay: exitReplay, isReplay: function () { return replay.on; },
    refreshRoster: refreshRoster, nowMs: nowMs, agentColor: agentColor, agentTextColor: agentTextColor,
    snapshot: function () { return { events: events.slice(0, 40), stats: stats }; },
    _debug: function () { return { events: events, stats: stats }; },
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
