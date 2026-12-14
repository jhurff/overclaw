/*
 * Swarm activity timeline + replay (mounts into #rx-timeline / #rx-detail,
 * which public/swarm-reactor.js builds). Data: GET /api/feed/range.
 *
 *  - stacked-by-type chart of Brain actions over a window (15m .. 7d, custom)
 *  - hover a bucket: type counts + top agents; click or drag: list who did what when
 *  - replay: plays the window (or the selection) back through the reactor and the
 *    live feed list at 1x..300x, with a playhead; transport skips ±30s / ±5m
 *    (arrow keys while replaying; Shift = 5m); LIVE returns to the live stream
 */
(function () {
  'use strict';

  var WINDOWS = [
    { id: '15m', label: '15m', ms: 15 * 60e3 },
    { id: '1h', label: '1h', ms: 60 * 60e3 },
    { id: '6h', label: '6h', ms: 6 * 3600e3 },
    { id: '24h', label: '24h', ms: 24 * 3600e3 },
    { id: '7d', label: '7d', ms: 7 * 86400e3 },
  ];
  var TYPES = [
    { id: 'task_update', label: 'Tasks' },
    { id: 'brain_write', label: 'Writes' },
    { id: 'heartbeat', label: 'Check-ins' },
    { id: 'alert', label: 'Alerts' },
    { id: 'brain_read', label: 'Reads' },
    { id: 'brain_search', label: 'Searches' },
    { id: 'brain_list', label: 'Lists' },
  ];
  var SPEEDS = [1, 5, 20, 60, 300];
  var SKIP_SHORT_MS = 30e3;
  var SKIP_LONG_MS = 5 * 60e3;
  var REFRESH_MS = 15000;
  var DETAIL_MAX = 400;

  var root, detail, els = {};
  var st = {
    win: '1h', custom: null, agent: '', type: '', q: '',
    data: null, loading: false, err: '', reqId: 0,
    sel: null, hover: -1, drag: null,
    roster: [],
  };
  var rp = { on: false, playing: false, t: 0, a: 0, b: 0, speed: 20, events: [], idx: 0, lo: 0, raf: 0, last: 0, lastTick: 0 };

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function nowMs() { return window.OCFeed && window.OCFeed.nowMs ? window.OCFeed.nowMs() : Date.now(); }
  function emit(detailObj) {
    try { window.dispatchEvent(new CustomEvent('oc-replay', { detail: detailObj })); } catch (_) { /* old browser */ }
  }
  // Fixed palette so the chart reads the same on every theme (the panel is always dark).
  var PALETTE = {
    task_update: [255, 154, 60], brain_write: [79, 195, 247], heartbeat: [43, 212, 106], alert: [255, 77, 77],
    brain_read: [138, 146, 156], brain_search: [179, 157, 219], brain_list: [95, 102, 112],
  };
  function color(type, a) {
    var c = PALETTE[type] || PALETTE.brain_read;
    return 'rgba(' + c[0] + ',' + c[1] + ',' + c[2] + ',' + (a == null ? 0.9 : a) + ')';
  }
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function hhmm(ts, secs) {
    var d = new Date(ts);
    return pad(d.getHours()) + ':' + pad(d.getMinutes()) + (secs ? ':' + pad(d.getSeconds()) : '');
  }
  function dayLabel(ts) {
    var d = new Date(ts);
    return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
  }
  function span() { var d = st.data; return d ? d.to - d.from : 0; }
  function stamp(ts) {
    var long = span() > 20 * 3600e3;
    return (long ? dayLabel(ts) + ' ' : '') + hhmm(ts, !long || span() <= 26 * 3600e3);
  }
  function agentHref(n) { return '/agent?name=' + encodeURIComponent(String(n || '').toLowerCase()); }
  function docHref(e) {
    if (window.OCFeed && window.OCFeed.docHref) return window.OCFeed.docHref(e);
    return e && e.detail && /\.md$/i.test(e.detail) ? '/brain?path=' + encodeURIComponent(e.detail) : '';
  }
  function openDoc(doc, ev) {
    var href = '/brain?path=' + encodeURIComponent(doc);
    if (ev && (ev.metaKey || ev.ctrlKey)) window.open(href, '_blank'); else location.href = href;
  }

  /* ── DOM ─────────────────────────────────────────────────── */
  function build() {
    root.textContent = '';

    var head = el('div', 'tl-row tl-head');
    head.appendChild(el('span', 'tl-title', 'ACTIVITY TIMELINE'));
    els.mode = el('span', 'tl-mode is-live', 'LIVE');
    els.mode.setAttribute('aria-live', 'polite');
    head.appendChild(els.mode);
    root.appendChild(head);

    var wins = el('div', 'tl-row');
    wins.setAttribute('role', 'group');
    wins.setAttribute('aria-label', 'Time window');
    els.win = {};
    WINDOWS.concat([{ id: 'custom', label: 'Custom' }]).forEach(function (w) {
      var b = el('button', 'tl-btn', w.label);
      b.type = 'button';
      b.dataset.win = w.id;
      b.addEventListener('click', function () { setWindow(w.id); });
      els.win[w.id] = b;
      wins.appendChild(b);
    });
    root.appendChild(wins);

    var custom = el('div', 'tl-row tl-custom');
    custom.hidden = true;
    els.cFrom = el('input');
    els.cFrom.type = 'datetime-local';
    els.cFrom.setAttribute('aria-label', 'From');
    els.cTo = el('input');
    els.cTo.type = 'datetime-local';
    els.cTo.setAttribute('aria-label', 'To');
    var apply = el('button', 'tl-btn', 'Apply');
    apply.type = 'button';
    apply.addEventListener('click', applyCustom);
    custom.appendChild(els.cFrom);
    custom.appendChild(el('span', null, '\u2192'));
    custom.appendChild(els.cTo);
    custom.appendChild(apply);
    els.custom = custom;
    root.appendChild(custom);

    var filters = el('div', 'tl-row');
    els.agent = el('select', 'tl-sel');
    els.agent.setAttribute('aria-label', 'Filter by agent');
    els.agent.addEventListener('change', function () { st.agent = els.agent.value; refetch(); });
    els.type = el('select', 'tl-sel');
    els.type.setAttribute('aria-label', 'Filter by type');
    addOpt(els.type, '', 'All types');
    TYPES.forEach(function (t) { addOpt(els.type, t.id, t.label); });
    els.type.addEventListener('change', function () { st.type = els.type.value; refetch(); });
    els.q = el('input', 'tl-input');
    els.q.type = 'search';
    els.q.placeholder = 'Search docs, tasks, text';
    els.q.setAttribute('aria-label', 'Search events');
    var qt = 0;
    els.q.addEventListener('input', function () { clearTimeout(qt); qt = setTimeout(function () { st.q = els.q.value.trim(); refetch(); }, 350); });
    filters.appendChild(els.agent);
    filters.appendChild(els.type);
    filters.appendChild(els.q);
    root.appendChild(filters);

    var wrap = el('div', 'tl-chartwrap');
    els.canvas = el('canvas', 'tl-chart');
    els.canvas.setAttribute('role', 'img');
    els.canvas.setAttribute('aria-label', 'Brain actions over time, stacked by type. Click or drag to list events.');
    wrap.appendChild(els.canvas);
    els.tip = el('div', 'tl-tip');
    els.tip.hidden = true;
    wrap.appendChild(els.tip);
    root.appendChild(wrap);
    els.wrap = wrap;

    els.axis = el('div', 'tl-axis');
    root.appendChild(els.axis);

    var legend = el('div', 'tl-legend');
    els.legend = legend;
    root.appendChild(legend);

    var ctl = el('div', 'tl-row tl-replay');
    ctl.setAttribute('role', 'group');
    ctl.setAttribute('aria-label', 'Replay controls');
    function skipBtn(label, ms, title) {
      var b = el('button', 'tl-btn tl-skip', label);
      b.type = 'button';
      b.title = title;
      b.disabled = true;
      b.addEventListener('click', function () { skip(ms); });
      return b;
    }
    els.back5 = skipBtn('\u00AB 5m', -SKIP_LONG_MS, 'Back 5 minutes (Shift+\u2190)');
    els.back30 = skipBtn('\u2039 30s', -SKIP_SHORT_MS, 'Back 30 seconds (\u2190)');
    els.play = el('button', 'tl-btn', '\u25B6 Replay');
    els.play.type = 'button';
    els.play.title = 'Play or pause replay';
    els.play.addEventListener('click', togglePlay);
    els.fwd30 = skipBtn('30s \u203A', SKIP_SHORT_MS, 'Forward 30 seconds (\u2192)');
    els.fwd5 = skipBtn('5m \u00BB', SKIP_LONG_MS, 'Forward 5 minutes (Shift+\u2192)');
    els.speed = el('select', 'tl-sel');
    els.speed.setAttribute('aria-label', 'Replay speed');
    SPEEDS.forEach(function (s) { addOpt(els.speed, String(s), s + 'x'); });
    els.speed.value = String(rp.speed);
    els.speed.addEventListener('change', function () { rp.speed = Number(els.speed.value) || 20; });
    els.live = el('button', 'tl-btn', '\u25CF Live');
    els.live.type = 'button';
    els.live.disabled = true;
    els.live.title = 'Leave replay and return to the live feed';
    els.live.addEventListener('click', goLive);
    ctl.appendChild(els.back5);
    ctl.appendChild(els.back30);
    ctl.appendChild(els.play);
    ctl.appendChild(els.fwd30);
    ctl.appendChild(els.fwd5);
    ctl.appendChild(els.speed);
    ctl.appendChild(els.live);
    root.appendChild(ctl);

    els.note = el('div', 'tl-note', 'Loading activity\u2026');
    root.appendChild(els.note);

    bindChart();
    renderWinButtons();
  }

  function addOpt(sel, v, label) { var o = el('option', null, label); o.value = v; sel.appendChild(o); }

  function renderWinButtons() {
    Object.keys(els.win).forEach(function (id) { els.win[id].setAttribute('aria-pressed', id === st.win ? 'true' : 'false'); });
    els.custom.hidden = st.win !== 'custom';
  }

  function renderLegend() {
    els.legend.textContent = '';
    TYPES.forEach(function (t) {
      var s = el('span');
      var i = el('i');
      i.style.background = color(t.id);
      s.appendChild(i);
      s.appendChild(document.createTextNode(t.label));
      els.legend.appendChild(s);
    });
  }

  function renderAgentOptions() {
    var cur = st.agent;
    var seen = {};
    st.roster.forEach(function (a) { seen[a.key] = a.name || a.key; });
    var d = st.data;
    if (d) {
      (d.buckets || []).forEach(function (b) { Object.keys(b.agents || {}).forEach(function (k) { if (!seen[k]) seen[k] = k; }); });
      (d.events || []).forEach(function (e) { if (e.agent && !seen[e.agent]) seen[e.agent] = e.agent; });
    }
    var keys = Object.keys(seen).sort();
    var sig = keys.join('|');
    if (sig === els.agent.dataset.sig) return;
    els.agent.dataset.sig = sig;
    els.agent.textContent = '';
    addOpt(els.agent, '', 'All agents');
    keys.forEach(function (k) { addOpt(els.agent, k, seen[k]); });
    els.agent.value = cur;
  }

  /* ── data ────────────────────────────────────────────────── */
  function windowRange() {
    if (st.win === 'custom' && st.custom) return { from: st.custom.from, to: st.custom.to };
    var w = WINDOWS.filter(function (x) { return x.id === st.win; })[0] || WINDOWS[1];
    var to = nowMs();
    return { from: to - w.ms, to: to };
  }

  function rangeUrl(from, to, limit) {
    var p = ['from=' + Math.floor(from), 'to=' + Math.ceil(to), 'limit=' + (limit || 5000)];
    if (st.agent) p.push('agent=' + encodeURIComponent(st.agent));
    if (st.type) p.push('type=' + encodeURIComponent(st.type));
    if (st.q) p.push('q=' + encodeURIComponent(st.q));
    return '/api/feed/range?' + p.join('&');
  }

  function getJSON(url) {
    return fetch(url, { cache: 'no-store', credentials: 'same-origin' }).then(function (r) {
      if (r.status === 401) throw new Error('signed out');
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    });
  }

  function refetch() {
    if (rp.on) stopReplay(false);
    st.sel = null;
    hideDetail();
    load();
  }

  function load() {
    var r = windowRange();
    var id = ++st.reqId;
    st.loading = true;
    return getJSON(rangeUrl(r.from, r.to)).then(function (d) {
      if (id !== st.reqId) return;
      st.data = d;
      st.err = '';
      st.loading = false;
      renderAgentOptions();
      draw();
      renderNote();
    }).catch(function (e) {
      if (id !== st.reqId) return;
      st.loading = false;
      st.err = e.message === 'signed out' ? 'Signed out. Reload to sign in.' : 'Timeline unavailable (' + e.message + ')';
      renderNote();
    });
  }

  /** Events for [a, b), fetching that slice if the window's sample doesn't cover it. */
  function eventsIn(a, b) {
    var d = st.data;
    if (!d) return Promise.resolve([]);
    var covered = !d.truncated || (d.oldestEventTs != null && a >= d.oldestEventTs);
    if (covered) {
      return Promise.resolve(d.events.filter(function (e) { return e.ts >= a && e.ts < b; }).sort(function (x, y) { return x.ts - y.ts; }));
    }
    return getJSON(rangeUrl(a, b, 5000)).then(function (r) {
      return (r.events || []).slice().sort(function (x, y) { return x.ts - y.ts; });
    });
  }

  function renderNote() {
    if (st.err) { els.note.textContent = st.err; return; }
    var d = st.data;
    if (!d) return;
    var parts = [d.total + ' event' + (d.total === 1 ? '' : 's') + ' ' + stamp(d.from) + '\u2013' + stamp(d.to)];
    if (d.filtered) parts.push('filtered');
    if (d.truncated) parts.push('list sampled; select a range for full detail');
    if (rp.on) parts.push(rp.events.length + ' queued for replay');
    els.note.textContent = parts.join(' \u00b7 ');
    var w = windowAxis();
    els.axis.textContent = '';
    w.forEach(function (t) { els.axis.appendChild(el('span', null, t)); });
  }

  function windowAxis() {
    var d = st.data;
    if (!d) return [];
    var out = [];
    for (var i = 0; i <= 4; i++) out.push(stamp(d.from + (d.to - d.from) * i / 4));
    return out;
  }

  /* ── chart ───────────────────────────────────────────────── */
  var cw = 0, ch = 0, dpr = 1;
  function sizeCanvas() {
    var r = els.wrap.getBoundingClientRect();
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    cw = Math.max(50, Math.floor(r.width));
    ch = Math.max(40, Math.floor(r.height));
    els.canvas.width = Math.round(cw * dpr);
    els.canvas.height = Math.round(ch * dpr);
  }
  function xOf(t) { var d = st.data; return (t - d.from) / (d.to - d.from) * cw; }
  function tOf(x) { var d = st.data; return d.from + Math.max(0, Math.min(1, x / cw)) * (d.to - d.from); }
  function bucketAt(x) {
    var d = st.data;
    if (!d || !d.buckets.length) return -1;
    var i = Math.floor((tOf(x) - d.buckets[0].t) / d.bucketMs);
    return Math.max(0, Math.min(d.buckets.length - 1, i));
  }

  function draw() {
    var d = st.data;
    if (!els.canvas || !d) return;
    if (!cw) sizeCanvas();
    var c = els.canvas.getContext('2d');
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, cw, ch);
    var top = 8, base = ch - 4, hgt = base - top;
    var max = 1;
    d.buckets.forEach(function (b) { if (b.total > max) max = b.total; });
    // grid
    c.strokeStyle = 'rgba(255,255,255,0.07)';
    c.lineWidth = 1;
    for (var g = 1; g <= 3; g++) {
      var gy = Math.round(base - hgt * g / 4) + 0.5;
      c.beginPath(); c.moveTo(0, gy); c.lineTo(cw, gy); c.stroke();
    }
    c.fillStyle = 'rgba(255,255,255,0.45)';
    c.font = '9px ui-monospace, Menlo, monospace';
    c.fillText(String(max), 3, top + 8);
    // selection
    if (st.sel) {
      var sx = xOf(st.sel.a), ex = xOf(st.sel.b);
      c.fillStyle = 'rgba(255,154,60,0.16)';
      c.fillRect(sx, 0, Math.max(2, ex - sx), ch);
      c.strokeStyle = 'rgba(255,154,60,0.7)';
      c.strokeRect(sx + 0.5, 0.5, Math.max(2, ex - sx) - 1, ch - 1);
    }
    // stacked bars
    var bw = cw / Math.max(1, d.buckets.length);
    d.buckets.forEach(function (b, i) {
      if (!b.total) return;
      var x = xOf(b.t), y = base;
      var w = Math.max(1, bw - (bw > 4 ? 1 : 0));
      var dim = rp.on && b.t > rp.t;
      TYPES.forEach(function (t) {
        var n = b.types[t.id];
        if (!n) return;
        var h = n / max * hgt;
        c.fillStyle = color(t.id, dim ? 0.25 : (i === st.hover ? 1 : 0.8));
        c.fillRect(x, y - h, w, h);
        y -= h;
      });
    });
    // live edge / playhead
    if (rp.on) {
      var px = Math.round(xOf(rp.t)) + 0.5;
      c.strokeStyle = '#ff9a3c';
      c.lineWidth = 2;
      c.beginPath(); c.moveTo(px, 0); c.lineTo(px, ch); c.stroke();
      c.fillStyle = '#ff9a3c';
      c.beginPath(); c.moveTo(px - 5, 0); c.lineTo(px + 5, 0); c.lineTo(px, 6); c.fill();
    }
    // drag brush
    if (st.drag && st.drag.moved) {
      var a = Math.min(st.drag.x0, st.drag.x1), z = Math.max(st.drag.x0, st.drag.x1);
      c.fillStyle = 'rgba(255,255,255,0.12)';
      c.fillRect(a, 0, z - a, ch);
    }
  }

  function showTip(i, x) {
    var d = st.data;
    if (i < 0 || !d) { els.tip.hidden = true; return; }
    var b = d.buckets[i];
    els.tip.textContent = '';
    var head = el('div');
    head.appendChild(el('b', null, stamp(b.t) + '\u2013' + stamp(b.t + d.bucketMs)));
    head.appendChild(document.createTextNode('  ' + b.total + ' action' + (b.total === 1 ? '' : 's')));
    els.tip.appendChild(head);
    TYPES.forEach(function (t) {
      var n = b.types[t.id];
      if (!n) return;
      var row = el('div');
      var sw = el('i');
      sw.style.background = color(t.id);
      row.appendChild(sw);
      row.appendChild(document.createTextNode(t.label + ' ' + n));
      els.tip.appendChild(row);
    });
    var ags = Object.keys(b.agents || {}).sort(function (p, q) { return b.agents[q] - b.agents[p]; }).slice(0, 5);
    if (ags.length) {
      els.tip.appendChild(el('div', 'tl-tip-ag', ags.map(function (k) { return k + ' ' + b.agents[k]; }).join(' \u00b7 ')));
    }
    if (b.total) els.tip.appendChild(el('div', 'tl-tip-ag', 'Click to list, drag to select'));
    els.tip.hidden = false;
    var tw = els.tip.offsetWidth;
    els.tip.style.left = Math.max(2, Math.min(cw - tw - 2, x + 10)) + 'px';
    els.tip.style.top = '4px';
  }

  function bindChart() {
    var cv = els.canvas;
    function lx(ev) { return ev.clientX - cv.getBoundingClientRect().left; }
    cv.addEventListener('pointerdown', function (ev) {
      if (!st.data) return;
      st.drag = { x0: lx(ev), x1: lx(ev), moved: false };
      try { cv.setPointerCapture(ev.pointerId); } catch (_) { /* ignore */ }
    });
    cv.addEventListener('pointermove', function (ev) {
      if (!st.data) return;
      var x = lx(ev);
      if (st.drag) {
        st.drag.x1 = x;
        if (Math.abs(st.drag.x1 - st.drag.x0) > 4) st.drag.moved = true;
        draw();
        return;
      }
      var i = bucketAt(x);
      if (i !== st.hover) { st.hover = i; draw(); }
      showTip(i, x);
    });
    cv.addEventListener('pointerleave', function () { if (!st.drag) { st.hover = -1; els.tip.hidden = true; draw(); } });
    cv.addEventListener('pointerup', function (ev) {
      if (!st.drag || !st.data) return;
      var dr = st.drag;
      st.drag = null;
      var d = st.data, a, b;
      if (dr.moved) {
        a = tOf(Math.min(dr.x0, dr.x1));
        b = tOf(Math.max(dr.x0, dr.x1));
      } else {
        var i = bucketAt(dr.x0);
        if (i < 0) return;
        a = d.buckets[i].t;
        b = Math.min(d.to, a + d.bucketMs);
      }
      select(a, b);
      if (rp.on) seek(a, { pause: true });
      ev.preventDefault();
    });
    cv.addEventListener('pointercancel', function () { st.drag = null; draw(); });
  }

  /* ── selection list (who did what when) ─────────────────── */
  function select(a, b) {
    st.sel = { a: a, b: b };
    draw();
    detail.hidden = false;
    detail.textContent = '';
    var head = el('div', 'tl-dhead');
    var title = el('b', null, stamp(a) + '\u2013' + stamp(b));
    head.appendChild(title);
    var count = el('span', null, 'loading\u2026');
    head.appendChild(count);
    var play = el('button', 'tl-btn', '\u25B6 Replay selection');
    play.type = 'button';
    play.addEventListener('click', function () { startReplay(st.sel.a, st.sel.b); });
    head.appendChild(play);
    var close = el('button', 'tl-btn', 'Clear');
    close.type = 'button';
    close.addEventListener('click', function () { st.sel = null; hideDetail(); draw(); });
    head.appendChild(close);
    detail.appendChild(head);
    var list = el('ul', 'tl-dlist');
    list.addEventListener('click', function (ev) {
      if (ev.target.closest('a')) return;
      var li = ev.target.closest('li[data-href]');
      if (li && li.getAttribute('data-doc')) openDoc(li.getAttribute('data-doc'), ev);
    });
    detail.appendChild(list);
    var mySel = st.sel;
    eventsIn(a, b).then(function (evs) {
      if (st.sel !== mySel) return;
      count.textContent = evs.length + ' event' + (evs.length === 1 ? '' : 's') + (evs.length > DETAIL_MAX ? ' (first ' + DETAIL_MAX + ' shown)' : '');
      if (!evs.length) { list.appendChild(el('li', null, 'Nothing in this range.')); return; }
      evs.slice(0, DETAIL_MAX).forEach(function (e) { list.appendChild(detailRow(e)); });
    }).catch(function (e) { count.textContent = 'Could not load (' + e.message + ')'; });
  }

  function detailRow(e) {
    var li = el('li');
    var href = docHref(e);
    if (href) { li.dataset.href = href; li.dataset.doc = e.detail; li.title = 'Open ' + e.detail; }
    li.appendChild(el('span', 'tl-dt', stamp(e.ts)));
    var who = el('a', 'tl-dagent', e.agent);
    who.href = agentHref(e.agent);
    who.title = 'Open ' + e.agent + ' details';
    who.style.color = window.OCFeed && window.OCFeed.agentColor ? window.OCFeed.agentColor(e.agent) : '';
    li.appendChild(who);
    var verb = el('span', 'tl-dverb', e.verb || e.type);
    verb.style.borderColor = color(e.type, 0.7);
    li.appendChild(verb);
    var what = el('span', 'tl-dwhat');
    var tgt = el(href ? 'a' : 'span', null, e.target || '');
    if (href) tgt.href = href;
    what.appendChild(tgt);
    if (e.summary && e.summary !== e.target) what.appendChild(el('span', 'tl-dsum', e.summary));
    li.appendChild(what);
    return li;
  }

  function hideDetail() { if (detail) { detail.hidden = true; detail.textContent = ''; } }

  /* ── replay ──────────────────────────────────────────────── */
  function setMode() {
    var on = rp.on;
    els.mode.className = 'tl-mode ' + (on ? 'is-replay' : 'is-live');
    els.mode.textContent = on
      ? (rp.t >= rp.b && !rp.playing ? 'REPLAY END ' : (rp.playing ? 'REPLAY ' : 'PAUSED ')) + hhmm(rp.t, true)
      : 'LIVE';
    els.play.textContent = rp.playing ? '\u275A\u275A Pause' : (on ? '\u25B6 Play' : '\u25B6 Replay');
    els.play.setAttribute('aria-pressed', rp.playing ? 'true' : 'false');
    els.live.disabled = !on;
    els.live.setAttribute('aria-pressed', on ? 'false' : 'true');
    var skips = [els.back5, els.back30, els.fwd30, els.fwd5];
    for (var i = 0; i < skips.length; i++) {
      skips[i].disabled = !on;
      skips[i].setAttribute('aria-disabled', on ? 'false' : 'true');
    }
  }

  function togglePlay() {
    if (!rp.on) {
      var r = st.sel || (st.data ? { a: st.data.from, b: st.data.to } : null);
      if (r) startReplay(r.a, r.b);
      return;
    }
    if (rp.playing) { rp.playing = false; cancelAnimationFrame(rp.raf); pushTick(); draw(); setMode(); return; }
    if (rp.t >= rp.b) seek(rp.a);
    rp.playing = true;
    rp.last = 0;
    rp.raf = requestAnimationFrame(step);
    setMode();
  }

  function startReplay(a, b) {
    if (rp.on) stopReplay(true);
    els.note.textContent = 'Loading events for replay\u2026';
    return eventsIn(a, b).then(function (evs) {
      rp.on = true;
      rp.playing = true;
      rp.a = a; rp.b = b; rp.t = a;
      rp.events = evs;
      rp.idx = 0; rp.lo = 0; rp.last = 0; rp.lastTick = 0;
      if (window.OCFeed && window.OCFeed.enterReplay) window.OCFeed.enterReplay(hhmm(a, true));
      emit({ action: 'start', label: hhmm(a, true), t: a, a: a, b: b, playing: true });
      setMode();
      renderNote();
      rp.raf = requestAnimationFrame(step);
    }).catch(function (e) { els.note.textContent = 'Replay failed (' + e.message + ')'; });
  }

  /**
   * Jump the playhead.
   * opts.pause: stop playback after the seek.
   * opts.scrub: live scrub — push traversed events to the reactor so the swarm
   *   animates at drag speed (forward = stream those events; back = hard reset).
   */
  function seek(t, opts) {
    if (!rp.on) return;
    opts = opts || {};
    if (opts.pause) {
      rp.playing = false;
      cancelAnimationFrame(rp.raf);
    }
    var from = rp.t;
    var next = Math.max(rp.a, Math.min(rp.b, t));
    var goingBack = next < from - 1;
    var fromIdx = rp.idx;
    rp.t = next;
    rp.idx = lowerBound(rp.t);
    rp.lo = lowerBound(rp.t - 60000);
    rp.last = 0;
    var label = hhmm(rp.t, true);

    if (opts.scrub && !goingBack && next >= from) {
      // Soft forward scrub: keep reactor state, stream the events we just crossed.
      var burst = rp.events.slice(fromIdx, rp.idx);
      if (burst.length) {
        emit({ action: 'events', events: burst, scrub: true, t: rp.t });
        if (window.OCFeed && window.OCFeed.replayPush) window.OCFeed.replayPush(burst);
      }
      emit({ action: 'tick', label: label, epm: rp.idx - rp.lo, t: rp.t, a: rp.a, b: rp.b, playing: false });
      if (window.OCFeed && window.OCFeed.setReplayLabel) window.OCFeed.setReplayLabel(label);
    } else {
      // Hard seek (rewind, skip, or scrub jump back): reset, then seed reactor at playhead.
      emit({ action: 'seek', label: label, t: rp.t, a: rp.a, b: rp.b, playing: rp.playing });
      if (window.OCFeed && window.OCFeed.resetReplay) window.OCFeed.resetReplay(label);
      var seed = rp.events.slice(rp.lo, rp.idx);
      if (seed.length && window.OCFeed && window.OCFeed.replayPush) window.OCFeed.replayPush(seed);
      // Seed bags from the lookback window; flash the tip so the stage is never blank.
      if (seed.length) emit({ action: 'events', events: seed, scrub: true, seed: true, t: rp.t });
      pushTick();
    }
    draw();
    setMode();
  }

  function skip(ms) {
    if (!rp.on || !ms) return;
    seek(rp.t + ms, { pause: true });
  }

  function lowerBound(t) {
    var lo = 0, hi = rp.events.length;
    while (lo < hi) { var m = (lo + hi) >> 1; if (rp.events[m].ts < t) lo = m + 1; else hi = m; }
    return lo;
  }

  function pushTick() {
    while (rp.lo < rp.idx && rp.events[rp.lo].ts < rp.t - 60000) rp.lo++;
    var label = hhmm(rp.t, true);
    emit({
      action: 'tick', label: label, epm: rp.idx - rp.lo,
      t: rp.t, a: rp.a, b: rp.b, playing: rp.playing,
    });
    if (window.OCFeed && window.OCFeed.setReplayLabel) window.OCFeed.setReplayLabel(label);
  }

  function step(ts) {
    if (!rp.on || !rp.playing) return;
    var dt = rp.last ? Math.min(250, ts - rp.last) : 0;
    rp.last = ts;
    rp.t = Math.min(rp.b, rp.t + dt * rp.speed);
    var out = [];
    while (rp.idx < rp.events.length && rp.events[rp.idx].ts <= rp.t) out.push(rp.events[rp.idx++]);
    if (out.length) {
      emit({ action: 'events', events: out });
      if (window.OCFeed && window.OCFeed.replayPush) window.OCFeed.replayPush(out);
    }
    if (ts - rp.lastTick > 200 || out.length) {
      rp.lastTick = ts;
      pushTick();
      draw();
      setMode();
    }
    if (rp.t >= rp.b) {
      rp.playing = false;
      pushTick();
      draw();
      setMode();
      return;
    }
    rp.raf = requestAnimationFrame(step);
  }

  function stopReplay(quiet) {
    cancelAnimationFrame(rp.raf);
    var was = rp.on;
    rp.on = false;
    rp.playing = false;
    rp.events = [];
    if (was) {
      emit({ action: 'stop' });
      if (window.OCFeed && window.OCFeed.exitReplay) window.OCFeed.exitReplay();
    }
    if (!quiet) setMode();
  }

  function goLive() {
    stopReplay(false);
    if (st.win === 'custom') { st.win = '1h'; st.custom = null; renderWinButtons(); }
    st.sel = null;
    hideDetail();
    load();
  }

  /* ── windows ─────────────────────────────────────────────── */
  function toLocalInput(ts) {
    var d = new Date(ts);
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }
  function setWindow(id) {
    st.win = id;
    renderWinButtons();
    if (id === 'custom') {
      var r = st.data ? { from: st.data.from, to: st.data.to } : windowRange();
      if (!els.cFrom.value) els.cFrom.value = toLocalInput(r.from);
      if (!els.cTo.value) els.cTo.value = toLocalInput(r.to);
      return;
    }
    st.custom = null;
    refetch();
  }
  function applyCustom() {
    var f = new Date(els.cFrom.value).getTime();
    var t = new Date(els.cTo.value).getTime();
    if (!(f > 0) || !(t > f)) { els.note.textContent = 'Pick a start before the end.'; return; }
    st.custom = { from: f, to: Math.min(t, nowMs()) };
    refetch();
  }

  /* ── boot ────────────────────────────────────────────────── */
  function init() {
    root = document.getElementById('rx-timeline');
    detail = document.getElementById('rx-detail');
    if (!root || !window.fetch) return;
    build();
    renderLegend();
    sizeCanvas();
    load();
    window.addEventListener('oc-roster', function (e) {
      st.roster = ((e.detail || {}).agents || []).map(function (a) { return { key: a.key, name: a.name }; });
      renderAgentOptions();
    });
    var rt = 0;
    window.addEventListener('resize', function () { clearTimeout(rt); rt = setTimeout(function () { sizeCanvas(); draw(); }, 150); });
    document.addEventListener('keydown', function (ev) {
      if (!rp.on) return;
      var tag = ((ev.target && ev.target.tagName) || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || (ev.target && ev.target.isContentEditable)) return;
      if (ev.key === 'ArrowLeft') {
        ev.preventDefault();
        skip(ev.shiftKey ? -SKIP_LONG_MS : -SKIP_SHORT_MS);
      } else if (ev.key === 'ArrowRight') {
        ev.preventDefault();
        skip(ev.shiftKey ? SKIP_LONG_MS : SKIP_SHORT_MS);
      } else if (ev.key === ' ' || ev.key === 'Spacebar') {
        // Space toggles replay pause when focus is not the reactor canvas (that one freezes the 3D scene).
        if (ev.target && ev.target.classList && ev.target.classList.contains('rx-canvas')) return;
        ev.preventDefault();
        togglePlay();
      }
    });
    setInterval(function () {
      if (rp.on || st.win === 'custom' || document.hidden || st.drag) return;
      load();
    }, REFRESH_MS);
    setMode();
  }

  window.OCTimeline = {
    _state: function () {
      return { win: st.win, loaded: !!st.data, total: st.data ? st.data.total : 0, buckets: st.data ? st.data.buckets.length : 0,
        bucketMs: st.data ? st.data.bucketMs : 0, sel: st.sel, replay: rp.on, playing: rp.playing, t: rp.t, a: rp.a, b: rp.b,
        queued: rp.events.length, idx: rp.idx, speed: rp.speed };
    },
    select: function (a, b) { select(a, b); },
    replay: function (a, b) { return startReplay(a, b); },
    seek: seek,
    skip: skip,
    pause: function () { if (rp.on && rp.playing) togglePlay(); },
    play: function () { if (rp.on && !rp.playing) togglePlay(); },
    live: goLive,
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
