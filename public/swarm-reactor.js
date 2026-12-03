/* Swarm Reactor: the animated hero on /swarm.
 * It listens to the live feed (public/swarm-feed.js emits `oc-feed` and
 * `oc-roster`) and turns each new swarm event into a packet that leaves the
 * agent's node on the outer ring, flows into the core, flares it, and is
 * emitted as a processed pulse. Load (ops/min and working agents) drives core
 * intensity, spin speed and particle density.
 * Canvas 2D only, no external libraries. Text is set with textContent. */
(function () {
  'use strict';

  var TAU = Math.PI * 2;
  var root, stage, side, canvas, ctx, probe, backdrop, tip;
  var hover = null;          // { kind: 'node'|'packet', node?, ev? }
  var tickerEv = null;       // event shown in the ticker
  var rp = { on: false, label: '', epm: 0, count: 0 };
  var hud = {};
  var W = 0, H = 0, DPR = 1, cx = 0, cy = 0, R = 0, RN = 0;
  var mq = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };
  var reduced = !!mq.matches;
  var small = false;
  var raf = 0, running = false, onScreen = true, lastT = 0, clock = 0;

  var col = {};
  var nodes = [];
  var nodeMap = Object.create(null);
  var packets = [];
  var queue = [];
  var sparks = [];
  var waves = [];
  var ambient = [];
  var flare = 0, load = 0.2, loadTarget = 0.2, spin = 0, ringSpin = 0;
  var stats = null;
  var opsTarget = 0, opsShownTarget = 0, opsDisp = 0, opsInit = false;
  var nextSpawnAt = 0;
  var processedLocal = 0;

  var LIMITS = { packets: 24, queue: 60, ambientBase: 14, ambientExtra: 46, sparks: 5 };
  var LIMITS_SMALL = { packets: 12, queue: 30, ambientBase: 8, ambientExtra: 18, sparks: 3 };
  function lim() { return small ? LIMITS_SMALL : LIMITS; }

  /* ── helpers ─────────────────────────────────────────────── */
  function norm(s) { return String(s == null ? '' : s).toLowerCase().replace(/[^a-z0-9]/g, ''); }
  /* Display name: drop wiki-link markup such as [[#name]] or [[page|name]]. */
  function cleanName(s) {
    var t = String(s == null ? '' : s).trim();
    var m = /^\[\[([^\]]*)\]\]$/.exec(t);
    if (m) t = m[1].split('|').pop();
    return t.replace(/^[#@]+/, '').trim();
  }
  function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function resolveColor(c, fallback) {
    if (!probe) return fallback;
    probe.style.color = '';
    probe.style.color = c || fallback;
    var v = getComputedStyle(probe).color;
    var m = /rgba?\(([^)]+)\)/.exec(v || '');
    if (!m) return parseRgb(fallback);
    var p = m[1].split(',').map(function (x) { return parseFloat(x); });
    return [p[0] | 0, p[1] | 0, p[2] | 0];
  }
  function parseRgb(hex) {
    var h = String(hex || '#ff9a3c').replace('#', '');
    if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    var n = parseInt(h, 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  function rgba(c, a) { return 'rgba(' + c[0] + ',' + c[1] + ',' + c[2] + ',' + clamp(a, 0, 1).toFixed(3) + ')'; }
  function mix(c, d, t) { return [Math.round(c[0] + (d[0] - c[0]) * t), Math.round(c[1] + (d[1] - c[1]) * t), Math.round(c[2] + (d[2] - c[2]) * t)]; }

  function readTheme() {
    var matrix = document.documentElement.getAttribute('data-theme') === 'matrix';
    var accent = resolveColor('var(--oc-accent)', '#00ff66');
    var orange = parseRgb('#ff9a3c');
    col.matrix = matrix;
    col.core = matrix ? accent : orange;
    col.ring = matrix ? accent : orange;
    col.task = orange;
    col.write = matrix ? accent : resolveColor('var(--oc-accent)', '#ff9a3c');
    if (!matrix && col.write.join() === orange.join()) col.write = parseRgb('#ffd27a');
    col.checkin = resolveColor('var(--oc-success-text, var(--oc-success))', '#4ade80');
    col.alert = resolveColor('var(--oc-danger-text, var(--oc-danger))', '#ff4d4f');
    // The reactor panel is always dark, so light themes get fixed light text.
    col.read = matrix ? resolveColor('var(--oc-text-muted)', '#8a9a8a') : [150, 146, 140];
    col.text = matrix ? resolveColor('var(--oc-text)', '#e6e6e6') : [242, 239, 232];
    col.white = [255, 248, 235];
    col.bg = [0, 0, 0];
  }

  function typeColor(t) {
    if (t === 'task_update') return col.task;
    if (t === 'alert') return col.alert;
    if (t === 'heartbeat') return col.checkin;
    if (t === 'brain_write') return col.write;
    return col.read;
  }
  function isRead(t) { return t === 'brain_read' || t === 'brain_search' || t === 'brain_list'; }

  /* ── DOM ─────────────────────────────────────────────────── */
  function build() {
    root.textContent = '';
    root.classList.add('rx-panel');
    root.setAttribute('aria-label', 'Swarm reactor: live visualization of agent activity');

    stage = el('div', 'rx-stage');
    root.appendChild(stage);
    side = el('div', 'rx-side');
    root.appendChild(side);
    var detail = el('div', 'rx-detail');
    detail.id = 'rx-detail';
    detail.hidden = true;
    root.appendChild(detail);

    canvas = el('canvas', 'rx-canvas');
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', 'Reactor core with agent nodes. Click a node for agent details, or a packet for its document.');
    stage.appendChild(canvas);
    ctx = canvas.getContext('2d');

    probe = el('span', 'rx-probe');
    stage.appendChild(probe);
    tip = el('div', 'rx-tip');
    tip.hidden = true;
    stage.appendChild(tip);

    var tl = el('div', 'rx-hud rx-tl');
    var title = el('div', 'rx-title');
    hud.dot = el('span', 'rx-dot');
    title.appendChild(hud.dot);
    title.appendChild(el('span', null, 'SWARM REACTOR'));
    hud.state = el('span', 'rx-state', 'ONLINE');
    title.appendChild(hud.state);
    tl.appendChild(title);
    hud.count = el('div', 'rx-count', '0');
    tl.appendChild(hud.count);
    hud.countLabel = el('div', 'rx-count-label', 'OPS PROCESSED TODAY');
    tl.appendChild(hud.countLabel);
    stage.appendChild(tl);

    var tr = el('div', 'rx-metrics');
    function metric(label) {
      var m = el('div', 'rx-metric');
      var v = el('b', null, '0');
      m.appendChild(v);
      m.appendChild(el('span', null, label));
      tr.appendChild(m);
      return v;
    }
    hud.epm = metric('OPS / MIN');
    hud.working = metric('WORKING');
    hud.load = metric('CORE LOAD');
    hud.queue = metric('IN FLIGHT');
    side.appendChild(tr);
    var tlRoot = el('div', 'rx-timeline');
    tlRoot.id = 'rx-timeline';
    side.appendChild(tlRoot);

    var tk = el('a', 'rx-hud rx-ticker');
    tk.addEventListener('click', function (ev) { if (!tk.getAttribute('href')) ev.preventDefault(); });
    hud.tkLabel = el('span', 'rx-tk-label', 'STANDBY');
    hud.tkAgent = el('span', 'rx-tk-agent');
    hud.tkVerb = el('span', 'rx-tk-verb');
    hud.tkTarget = el('span', 'rx-tk-target');
    tk.appendChild(hud.tkLabel);
    tk.appendChild(hud.tkAgent);
    tk.appendChild(hud.tkVerb);
    tk.appendChild(hud.tkTarget);
    stage.appendChild(tk);
    hud.ticker = tk;
    bindPointer();
  }

  function resize() {
    root.classList.toggle('rx-narrow', root.clientWidth < 880);
    var rect = stage.getBoundingClientRect();
    small = rect.width < 560;
    DPR = Math.min(window.devicePixelRatio || 1, small ? 1.75 : 2);
    W = Math.max(280, Math.round(rect.width));
    H = Math.round(small ? clamp(W * 0.95, 300, 380) : clamp(W * 0.62, 400, 500));
    stage.style.height = H + 'px';
    canvas.width = Math.round(W * DPR);
    canvas.height = Math.round(H * DPR);
    canvas.style.width = W + 'px';
    canvas.style.height = H + 'px';
    cx = W / 2;
    cy = small ? H * 0.52 : H * 0.47;
    RN = Math.min(W * 0.42, H * (small ? 0.35 : 0.38));
    R = RN * 0.2;
    readTheme();
    buildBackdrop();
    layoutNodes(true);
    seedAmbient();
    if (!running) drawFrame(0);
  }

  function buildBackdrop() {
    backdrop = document.createElement('canvas');
    backdrop.width = canvas.width;
    backdrop.height = canvas.height;
    var b = backdrop.getContext('2d');
    b.setTransform(DPR, 0, 0, DPR, 0, 0);
    var g = b.createRadialGradient(cx, cy, R * 0.5, cx, cy, Math.max(W, H) * 0.75);
    g.addColorStop(0, rgba(col.core, 0.10));
    g.addColorStop(0.45, rgba(col.core, 0.03));
    g.addColorStop(1, 'rgba(0,0,0,0)');
    b.fillStyle = g;
    b.fillRect(0, 0, W, H);
    // dot grid
    b.fillStyle = rgba(col.ring, 0.10);
    var step = small ? 18 : 22;
    for (var y = (cy % step); y < H; y += step) {
      for (var x = (cx % step); x < W; x += step) b.fillRect(x, y, 1, 1);
    }
    // crosshair + range rings
    b.strokeStyle = rgba(col.ring, 0.08);
    b.lineWidth = 1;
    b.beginPath();
    b.moveTo(0, cy); b.lineTo(W, cy);
    b.moveTo(cx, 0); b.lineTo(cx, H);
    b.stroke();
    [RN * 1.18, RN * 1.5].forEach(function (r) {
      b.beginPath(); b.arc(cx, cy, r, 0, TAU); b.stroke();
    });
  }

  /* ── agents on the outer ring ────────────────────────────── */
  function ensureNode(key, name, color) {
    var n = nodeMap[key];
    if (!n) {
      n = nodeMap[key] = {
        key: key, name: cleanName(name) || key, colorRaw: color || '', color: null, working: false,
        angle: 0, target: 0, flash: 0, sat: Math.random() * TAU, transient: true, fresh: true,
      };
      nodes.push(n);
    }
    if (name && cleanName(name)) n.name = cleanName(name);
    if (color && color !== n.colorRaw) { n.colorRaw = color; n.color = null; }
    if (!n.color) n.color = resolveColor(n.colorRaw || 'var(--oc-accent)', '#ff9a3c');
    return n;
  }

  function layoutNodes(snap) {
    nodes.sort(function (a, b) { return a.key < b.key ? -1 : a.key > b.key ? 1 : 0; });
    var n = nodes.length || 1;
    for (var i = 0; i < nodes.length; i++) {
      nodes[i].target = -Math.PI / 2 + (i / n) * TAU;
      if (snap) nodes[i].angle = nodes[i].target;
    }
  }

  function nodePos(n) {
    var a = n.angle + ringSpin;
    return { x: cx + Math.cos(a) * RN, y: cy + Math.sin(a) * RN, a: a };
  }

  function onRoster(e) {
    var list = (e.detail && e.detail.agents) || [];
    var changed = false;
    list.forEach(function (a) {
      var key = norm(a.key || a.name);
      if (!key) return;
      if (!nodeMap[key]) changed = true;
      var n = ensureNode(key, a.name, a.color);
      n.fresh = false;
      n.transient = false;
      n.working = !!a.working;
    });
    if (changed) layoutNodes(!running);
    updateHud();
    if (!running) drawFrame(0);
  }

  /* ── feed intake ─────────────────────────────────────────── */
  function onFeed(e) {
    var d = e.detail || {};
    stats = d.stats || stats;
    if (rp.on) { updateHud(); return; } // live events wait while a replay runs
    if (stats && typeof stats.opsToday === 'number') {
      if (opsInit && stats.opsToday + 50 < opsTarget) { opsShownTarget = 0; opsDisp = 0; } // new day
      opsTarget = stats.opsToday;
    }
    var evs = (d.events || []).slice().sort(function (a, b) { return a.ts - b.ts; });
    if (d.initial) evs = evs.slice(-6); // a short boot sequence, not the whole backlog
    evs.forEach(function (ev) { queue.push(ev); });
    var L = lim();
    while (queue.length > L.queue) {
      var idx = -1;
      for (var i = 0; i < queue.length; i++) if (isRead(queue[i].type)) { idx = i; break; }
      queue.splice(idx === -1 ? 0 : idx, 1);
    }
    if (!opsInit && stats) {
      opsInit = true;
      opsShownTarget = Math.max(0, opsTarget - queue.length);
      opsDisp = opsShownTarget;
    }
    retarget();
    if (reduced) { load = loadTarget; while (queue.length) intakeNow(queue.shift()); drawFrame(0); }
    updateHud();
  }

  function workingCount() {
    var c = 0;
    for (var i = 0; i < nodes.length; i++) if (nodes[i].working) c++;
    return c;
  }
  function epm() { return rp.on ? rp.epm : (stats ? stats.events15m / 15 : 0); }

  function retarget() {
    var w = workingCount();
    loadTarget = clamp(0.12 + Math.min(epm() / 8, 1) * 0.5 + Math.min(w / 4, 1) * 0.38, 0, 1);
  }

  function spawn(ev, now) {
    var key = norm(ev.agent) || 'unknown';
    var n = ensureNode(key, ev.agent, window.OCFeed && window.OCFeed.agentColor ? window.OCFeed.agentColor(key) : '');
    if (n.fresh) { n.fresh = false; layoutNodes(false); n.angle = n.target; }
    n.flash = 1;
    var read = isRead(ev.type);
    packets.push({
      ev: ev, node: n, t0: now, dur: (read ? 1.1 : 1.6) / (0.8 + load * 0.6),
      curl: (Math.random() < 0.5 ? -1 : 1) * (0.7 + Math.random() * 0.5),
      color: typeColor(ev.type), size: read ? 1.8 : ev.type === 'alert' ? 4 : 3, replay: !!ev.__replay,
      hx: 0, hy: 0,
    });
    setTicker('PROCESSING', ev);
  }

  function intakeNow(ev) {
    var key = norm(ev.agent) || 'unknown';
    ensureNode(key, ev.agent, window.OCFeed && window.OCFeed.agentColor ? window.OCFeed.agentColor(key) : '');
    processedLocal++;
    if (rp.on && ev.__replay) rp.count++;
    opsDisp = opsShownTarget = Math.max(opsShownTarget, opsTarget - queue.length);
    flare = Math.min(1.6, flare + (ev.type === 'alert' ? 0.9 : isRead(ev.type) ? 0.2 : 0.5));
    setTicker('PROCESSED', ev);
  }

  function arrive(p) {
    var ev = p.ev;
    var read = isRead(ev.type);
    flare = Math.min(1.6, flare + (ev.type === 'alert' ? 0.9 : read ? 0.18 : 0.5));
    waves.push({ r: R * 1.05, a: read ? 0.35 : 0.9, color: p.color, w: read ? 1 : 2 });
    var L = lim();
    var count = read ? 1 : L.sparks;
    for (var i = 0; i < count; i++) {
      var a = Math.random() * TAU;
      var sp = R * (2.2 + Math.random() * 2.4);
      sparks.push({ x: cx + Math.cos(a) * R, y: cy + Math.sin(a) * R, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp, life: 1, color: p.color });
    }
    if (sparks.length > 80) sparks.splice(0, sparks.length - 80);
    processedLocal++;
    if (rp.on && p.replay) rp.count++;
    setTicker('PROCESSED', ev);
  }

  var tickerTimer = 0;
  function docHref(ev) {
    if (window.OCFeed && window.OCFeed.docHref) return window.OCFeed.docHref(ev);
    return ev && ev.detail && /\.md$/i.test(ev.detail) ? '/brain?path=' + encodeURIComponent(ev.detail) : '';
  }
  function agentHref(name) { return '/agent?name=' + encodeURIComponent(String(name || '').toLowerCase()); }

  function setTicker(label, ev) {
    tickerEv = ev;
    var href = docHref(ev);
    if (href) { hud.ticker.setAttribute('href', href); hud.ticker.title = 'Open ' + ev.detail; }
    else { hud.ticker.removeAttribute('href'); hud.ticker.title = ''; }
    if (rp.on) label = label === 'PROCESSING' ? 'REPLAY' : 'REPLAYED';
    hud.tkLabel.textContent = label;
    hud.tkAgent.textContent = ev.agent || 'agent';
    hud.tkVerb.textContent = ev.verb || ev.type || '';
    var t = String(ev.target || ev.summary || '').toUpperCase();
    hud.tkTarget.textContent = t.length > 60 ? t.slice(0, 59) + '\u2026' : t;
    var c = typeColor(ev.type);
    hud.tkVerb.style.color = rgba(c, 1);
    hud.tkVerb.style.borderColor = rgba(c, 0.45);
    hud.ticker.classList.remove('rx-tk-flash');
    void hud.ticker.offsetWidth;
    hud.ticker.classList.add('rx-tk-flash');
    clearTimeout(tickerTimer);
    tickerTimer = setTimeout(function () {
      if (!packets.length && !queue.length) hud.tkLabel.textContent = 'IDLE SCAN';
    }, 6000);
  }

  function fmt(n) { return Math.floor(n).toLocaleString('en-US'); }

  function updateHud() {
    var w = workingCount();
    hud.epm.textContent = epm().toFixed(1);
    hud.working.textContent = w + '/' + nodes.filter(function (n) { return !n.transient; }).length;
    hud.load.textContent = Math.round(load * 100) + '%';
    hud.queue.textContent = String(packets.length + queue.length);
    if (rp.on) {
      hud.count.textContent = fmt(rp.count);
      hud.state.textContent = 'REPLAY ' + rp.label;
      return;
    }
    hud.count.textContent = fmt(opsDisp);
    hud.state.textContent = load > 0.7 ? 'HIGH LOAD' : load > 0.35 ? 'ACTIVE' : 'ONLINE';
  }

  /* ── simulation ──────────────────────────────────────────── */
  function seedAmbient() {
    var L = lim();
    var want = Math.round(L.ambientBase + L.ambientExtra);
    ambient = [];
    for (var i = 0; i < want; i++) {
      ambient.push({
        a: Math.random() * TAU,
        r: R * (1.35 + Math.random() * 1.7),
        s: (0.25 + Math.random() * 0.9) * (Math.random() < 0.3 ? -1 : 1),
        z: 0.6 + Math.random() * 1.2,
      });
    }
  }

  function step(dt, now) {
    load += (loadTarget - load) * Math.min(1, dt * 0.8);
    var spinRate = 0.18 + load * 0.95;
    spin += dt * spinRate;
    ringSpin += dt * (0.02 + load * 0.05);
    flare *= Math.exp(-dt * 2.4);

    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      n.angle += (n.target - n.angle) * Math.min(1, dt * 3);
      n.flash *= Math.exp(-dt * 3);
      n.sat += dt * (n.working ? 2.2 : 0);
    }

    // release queued events, spread across the poll interval
    var L = lim();
    if (queue.length && now >= nextSpawnAt && packets.length < L.packets) {
      spawn(queue.shift(), now);
      nextSpawnAt = now + clamp(4200 / Math.max(queue.length + 1, 1), 140, 750) / 1000;
    }

    for (var p = packets.length - 1; p >= 0; p--) {
      if ((now - packets[p].t0) / packets[p].dur >= 1) {
        arrive(packets[p]);
        packets.splice(p, 1);
      }
    }
    for (var w = waves.length - 1; w >= 0; w--) {
      var wv = waves[w];
      wv.r += dt * (RN - R) * 1.1;
      wv.a -= dt * 0.9;
      if (wv.a <= 0 || wv.r > RN * 1.15) waves.splice(w, 1);
    }
    for (var s = sparks.length - 1; s >= 0; s--) {
      var sp = sparks[s];
      sp.x += sp.vx * dt; sp.y += sp.vy * dt;
      sp.vx *= Math.exp(-dt * 1.5); sp.vy *= Math.exp(-dt * 1.5);
      sp.life -= dt * 1.2;
      if (sp.life <= 0) sparks.splice(s, 1);
    }
    for (var a = 0; a < ambient.length; a++) ambient[a].a += dt * ambient[a].s * (0.4 + load * 1.6) / ambient[a].z;

    opsShownTarget = Math.max(opsShownTarget, opsTarget - queue.length - packets.length);
    if (opsDisp < opsShownTarget) opsDisp = Math.min(opsShownTarget, opsDisp + Math.max(dt * 8, (opsShownTarget - opsDisp) * Math.min(1, dt * 5)));
    if (opsDisp > opsShownTarget) opsDisp = opsShownTarget;
  }

  /* ── drawing ─────────────────────────────────────────────── */
  function bez(p, t) {
    var pos = nodePos(p.node);
    var mid = pos.a + p.curl;
    var c1x = cx + Math.cos(mid) * RN * 0.62, c1y = cy + Math.sin(mid) * RN * 0.62;
    var u = 1 - t;
    return {
      x: u * u * pos.x + 2 * u * t * c1x + t * t * cx,
      y: u * u * pos.y + 2 * u * t * c1y + t * t * cy,
    };
  }

  function drawFrame(now) {
    if (!ctx) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (backdrop) ctx.drawImage(backdrop, 0, 0);
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);

    var intensity = 0.5 + load * 0.5 + flare * 0.35;
    var pulse = Math.sin(clock * TAU * (0.55 + load * 1.3));

    // containment rings
    ctx.lineCap = 'round';
    // ring C: segmented containment, slow cw
    var rc = R * 3.05;
    ctx.lineWidth = small ? 2 : 3;
    ctx.strokeStyle = rgba(col.ring, 0.28 + load * 0.35 + flare * 0.15);
    for (var i = 0; i < 6; i++) {
      var a0 = spin * 0.35 + i * TAU / 6;
      ctx.beginPath(); ctx.arc(cx, cy, rc, a0 + 0.12, a0 + TAU / 6 - 0.12); ctx.stroke();
    }
    // ring B: ticks, ccw
    var rb = R * 2.3;
    ctx.lineWidth = 1;
    ctx.strokeStyle = rgba(col.ring, 0.30 + load * 0.25);
    ctx.beginPath();
    for (var t = 0; t < 48; t++) {
      var ta = -spin * 0.6 + t * TAU / 48;
      var len = t % 4 === 0 ? R * 0.22 : R * 0.1;
      ctx.moveTo(cx + Math.cos(ta) * rb, cy + Math.sin(ta) * rb);
      ctx.lineTo(cx + Math.cos(ta) * (rb + len), cy + Math.sin(ta) * (rb + len));
    }
    ctx.stroke();
    ctx.setLineDash([2, 7]);
    ctx.beginPath(); ctx.arc(cx, cy, rb - 3, 0, TAU); ctx.stroke();
    ctx.setLineDash([]);
    // ring A: thin circle with fast bright arcs, cw
    var ra = R * 1.6;
    ctx.strokeStyle = rgba(col.ring, 0.22);
    ctx.beginPath(); ctx.arc(cx, cy, ra, 0, TAU); ctx.stroke();
    ctx.lineWidth = 2;
    ctx.strokeStyle = rgba(mix(col.ring, col.white, 0.35), 0.55 + flare * 0.3);
    for (var k = 0; k < 3; k++) {
      var ka = spin * 1.4 + k * TAU / 3;
      ctx.beginPath(); ctx.arc(cx, cy, ra, ka, ka + 0.55 + load * 0.4); ctx.stroke();
    }
    // node ring
    ctx.lineWidth = 1;
    ctx.strokeStyle = rgba(col.ring, 0.14);
    ctx.beginPath(); ctx.arc(cx, cy, RN, 0, TAU); ctx.stroke();

    ctx.globalCompositeOperation = 'lighter';

    // ambient particles orbiting the core (density follows load)
    var L = lim();
    var visibleAmbient = Math.round(L.ambientBase + L.ambientExtra * load);
    ctx.lineWidth = 1.2;
    for (var m = 0; m < Math.min(visibleAmbient, ambient.length); m++) {
      var am = ambient[m];
      ctx.strokeStyle = rgba(col.core, 0.25 + 0.35 * load);
      ctx.beginPath();
      ctx.arc(cx, cy, am.r, am.a, am.a + 0.08 + load * 0.12);
      ctx.stroke();
    }

    // shockwaves (processed pulses)
    for (var w = 0; w < waves.length; w++) {
      ctx.lineWidth = waves[w].w;
      ctx.strokeStyle = rgba(waves[w].color, waves[w].a * 0.8);
      ctx.beginPath(); ctx.arc(cx, cy, waves[w].r, 0, TAU); ctx.stroke();
    }

    // core glow
    var glowR = R * (2.1 + flare * 0.9 + pulse * 0.08);
    var g = ctx.createRadialGradient(cx, cy, 0, cx, cy, glowR);
    g.addColorStop(0, rgba(col.core, 0.55 * intensity));
    g.addColorStop(0.35, rgba(col.core, 0.22 * intensity));
    g.addColorStop(1, rgba(col.core, 0));
    ctx.fillStyle = g;
    ctx.beginPath(); ctx.arc(cx, cy, glowR, 0, TAU); ctx.fill();

    // core body
    var cr = R * (0.78 + pulse * 0.05 + flare * 0.18);
    var b = ctx.createRadialGradient(cx - cr * 0.15, cy - cr * 0.15, cr * 0.05, cx, cy, cr);
    b.addColorStop(0, rgba(col.white, 0.95));
    b.addColorStop(0.35, rgba(mix(col.core, col.white, 0.5), 0.9));
    b.addColorStop(0.8, rgba(col.core, 0.75));
    b.addColorStop(1, rgba(col.core, 0.15));
    ctx.fillStyle = b;
    ctx.beginPath(); ctx.arc(cx, cy, cr, 0, TAU); ctx.fill();

    // plasma arcs inside the core
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = rgba(col.white, 0.35 + flare * 0.3);
    for (var q = 0; q < 3; q++) {
      var qa = -spin * 2.2 + q * TAU / 3;
      ctx.beginPath(); ctx.arc(cx, cy, cr * (0.45 + q * 0.15), qa, qa + 1.2); ctx.stroke();
    }

    // packets flowing into the core
    for (var p = 0; p < packets.length; p++) {
      var pk = packets[p];
      var tt = clamp((now - pk.t0) / pk.dur, 0, 1);
      var te = Math.pow(tt, 1.5);
      var steps = 6;
      for (var s = steps; s >= 0; s--) {
        var ts = Math.max(0, te - s * 0.035);
        var pt = bez(pk, ts);
        var alpha = (1 - s / (steps + 1)) * (0.25 + 0.75 * (1 - tt * 0.3));
        ctx.fillStyle = rgba(pk.color, alpha * (s === 0 ? 1 : 0.5));
        var sz = s === 0 ? pk.size : pk.size * (1 - s / (steps + 2));
        ctx.beginPath(); ctx.arc(pt.x, pt.y, sz, 0, TAU); ctx.fill();
      }
      var head = bez(pk, te);
      pk.hx = head.x; pk.hy = head.y;
      ctx.fillStyle = rgba(pk.color, 0.18);
      ctx.beginPath(); ctx.arc(head.x, head.y, pk.size * 3.2, 0, TAU); ctx.fill();
    }

    // emitted sparks
    for (var sp = 0; sp < sparks.length; sp++) {
      ctx.fillStyle = rgba(sparks[sp].color, sparks[sp].life);
      ctx.fillRect(sparks[sp].x - 1, sparks[sp].y - 1, 2, 2);
    }

    ctx.globalCompositeOperation = 'source-over';

    // agent nodes
    var showLabels = !small || nodes.length <= 8;
    ctx.font = (small ? '9px ' : '10px ') + 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    ctx.textBaseline = 'middle';
    for (var n = 0; n < nodes.length; n++) {
      var nd = nodes[n];
      var pos = nodePos(nd);
      var c = nd.color || col.ring;
      var on = nd.working;
      var r0 = small ? 4.5 : 6;
      if (on || nd.flash > 0.05) {
        ctx.globalCompositeOperation = 'lighter';
        ctx.fillStyle = rgba(c, 0.18 + nd.flash * 0.4 + (on ? 0.08 * (1 + pulse) : 0));
        ctx.beginPath(); ctx.arc(pos.x, pos.y, r0 * (2.2 + nd.flash), 0, TAU); ctx.fill();
        ctx.globalCompositeOperation = 'source-over';
      }
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = rgba(c, on ? 0.95 : 0.4);
      ctx.fillStyle = on ? rgba(c, 0.9) : 'rgba(0,0,0,0.6)';
      ctx.beginPath(); ctx.arc(pos.x, pos.y, r0, 0, TAU); ctx.fill(); ctx.stroke();
      if (hover && hover.node === nd) {
        ctx.lineWidth = 1;
        ctx.strokeStyle = rgba(col.text, 0.8);
        ctx.beginPath(); ctx.arc(pos.x, pos.y, r0 + 6, 0, TAU); ctx.stroke();
      }
      if (on) {
        // orbiting satellite marks a working agent
        var sa = nd.sat;
        ctx.fillStyle = rgba(c, 0.95);
        ctx.beginPath(); ctx.arc(pos.x + Math.cos(sa) * r0 * 2, pos.y + Math.sin(sa) * r0 * 2, 1.6, 0, TAU); ctx.fill();
      }
      if (showLabels) {
        var lx = cx + Math.cos(pos.a) * (RN + r0 + 8);
        var ly = cy + Math.sin(pos.a) * (RN + r0 + 8);
        var right = Math.cos(pos.a) >= 0;
        ctx.textAlign = Math.abs(Math.cos(pos.a)) < 0.25 ? 'center' : right ? 'left' : 'right';
        if (Math.sin(pos.a) > 0.7) { // bottom of the ring: label beside the node, clear of the ticker
          lx = pos.x + (right ? r0 + 6 : -(r0 + 6)); ly = pos.y;
          ctx.textAlign = right ? 'left' : 'right';
        }
        ctx.fillStyle = rgba(on ? col.text : col.read, on ? 0.95 : 0.55);
        var label = String(nd.name || nd.key).toLowerCase();
        ctx.fillText(label.length > 12 ? label.slice(0, 11) + '\u2026' : label, lx, ly);
      }
    }
  }

  function frame(ts) {
    if (!running) return;
    raf = requestAnimationFrame(frame);
    var now = ts / 1000;
    if (!lastT) { lastT = now; return; }
    var dt = now - lastT;
    if (small && dt < 1 / 34) return; // ~30 fps on phones
    lastT = now;
    dt = Math.min(dt, 0.1);
    clock += dt;
    step(dt, clock);
    drawFrame(clock);
    hudTick += dt;
    if (hudTick > 0.12) { hudTick = 0; updateHud(); }
  }
  var hudTick = 0;

  function start() {
    if (running || reduced || document.hidden || !onScreen) return;
    running = true;
    lastT = 0;
    raf = requestAnimationFrame(frame);
  }
  function stop() {
    running = false;
    cancelAnimationFrame(raf);
  }

  function setReduced(v) {
    reduced = v;
    root.classList.toggle('rx-reduced', reduced);
    if (reduced) { stop(); while (queue.length) intakeNow(queue.shift()); packets.length = 0; drawFrame(0); updateHud(); }
    else start();
  }

  /* ── pointer: hover tooltips, click through to agent or document ── */
  function hitTest(x, y) {
    var best = null, bd = 1e9;
    for (var p = 0; p < packets.length; p++) {
      var pk = packets[p];
      var d = Math.hypot(pk.hx - x, pk.hy - y);
      if (d < 16 && d < bd) { bd = d; best = { kind: 'packet', ev: pk.ev }; }
    }
    if (best) return best;
    var r0 = small ? 4.5 : 6;
    for (var i = 0; i < nodes.length; i++) {
      var pos = nodePos(nodes[i]);
      var dn = Math.hypot(pos.x - x, pos.y - y);
      if (dn < r0 + 12 && dn < bd) { bd = dn; best = { kind: 'node', node: nodes[i], x: pos.x, y: pos.y }; }
    }
    if (!best && tickerEv && Math.hypot(cx - x, cy - y) < R * 1.1) best = { kind: 'packet', ev: tickerEv, core: true };
    return best;
  }

  function showTip(h, x, y) {
    if (!h) { tip.hidden = true; return; }
    tip.textContent = '';
    if (h.kind === 'node') {
      var b = el('b', null, h.node.name);
      tip.appendChild(b);
      tip.appendChild(el('span', null, h.node.working ? ' \u00b7 working' : ' \u00b7 idle'));
      tip.appendChild(el('small', null, 'Click for agent details'));
    } else {
      var e = h.ev;
      tip.appendChild(el('b', null, (e.agent || '') + ' ' + (e.verb || '')));
      tip.appendChild(el('span', null, ' ' + String(e.target || '').toUpperCase()));
      tip.appendChild(el('small', null, docHref(e) ? (h.core ? 'Last processed. ' : '') + 'Click to open the document' : 'No document for this event'));
    }
    tip.hidden = false;
    var w = tip.offsetWidth, hgt = tip.offsetHeight;
    tip.style.left = clamp(x + 14, 4, W - w - 4) + 'px';
    tip.style.top = clamp(y - hgt - 10, 4, H - hgt - 4) + 'px';
  }

  function bindPointer() {
    function local(ev) {
      var r = canvas.getBoundingClientRect();
      return { x: ev.clientX - r.left, y: ev.clientY - r.top };
    }
    canvas.addEventListener('pointermove', function (ev) {
      var p = local(ev);
      hover = hitTest(p.x, p.y);
      var linkable = hover && (hover.kind === 'node' || docHref(hover.ev));
      canvas.style.cursor = linkable ? 'pointer' : 'default';
      showTip(hover, p.x, p.y);
      if (!running) drawFrame(clock);
    });
    canvas.addEventListener('pointerleave', function () { hover = null; tip.hidden = true; canvas.style.cursor = 'default'; });
    canvas.addEventListener('click', function (ev) {
      var p = local(ev);
      var h = hitTest(p.x, p.y);
      if (!h) return;
      var href = h.kind === 'node' ? agentHref(h.node.key) : docHref(h.ev);
      if (!href) return;
      if (ev.metaKey || ev.ctrlKey) window.open(href, '_blank'); else location.href = href;
    });
  }

  /* ── replay (driven by public/swarm-timeline.js) ─────────────── */
  function onReplay(e) {
    var d = e.detail || {};
    if (d.action === 'start') {
      rp.on = true; rp.count = 0; rp.label = d.label || ''; rp.epm = 0;
      queue.length = 0;
      root.classList.add('rx-replaying');
      hud.countLabel.textContent = 'OPS REPLAYED';
    } else if (d.action === 'tick') {
      rp.label = d.label || rp.label;
      if (typeof d.epm === 'number') rp.epm = d.epm;
      retarget();
    } else if (d.action === 'events' && rp.on) {
      (d.events || []).forEach(function (ev) { ev.__replay = true; queue.push(ev); });
      var L = lim();
      while (queue.length > L.queue) queue.shift();
      if (reduced) { while (queue.length) intakeNow(queue.shift()); drawFrame(0); }
    } else if (d.action === 'stop') {
      rp.on = false;
      queue.length = 0;
      root.classList.remove('rx-replaying');
      hud.countLabel.textContent = 'OPS PROCESSED TODAY';
      retarget();
    }
    updateHud();
  }

  function init() {
    root = document.getElementById('rx-root');
    if (!root || !document.createElement('canvas').getContext) return;
    build();
    resize();
    root.classList.toggle('rx-reduced', reduced);
    window.addEventListener('oc-feed', onFeed);
    window.addEventListener('oc-roster', onRoster);
    window.addEventListener('oc-replay', onReplay);
    var rt = 0;
    window.addEventListener('resize', function () { clearTimeout(rt); rt = setTimeout(resize, 150); });
    document.addEventListener('visibilitychange', function () { if (document.hidden) stop(); else start(); });
    if (mq.addEventListener) mq.addEventListener('change', function (e) { setReduced(e.matches); });
    if ('IntersectionObserver' in window) {
      new IntersectionObserver(function (entries) {
        onScreen = entries[0].isIntersecting;
        if (onScreen) start(); else stop();
      }).observe(root);
    }
    // re-read colors when the theme changes
    new MutationObserver(function () { readTheme(); nodes.forEach(function (n) { n.color = null; ensureNode(n.key); }); buildBackdrop(); if (!running) drawFrame(0); })
      .observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    // pick up anything the feed already loaded
    if (window.OCFeed && window.OCFeed.snapshot) {
      var snap = window.OCFeed.snapshot();
      if (snap && snap.stats) onFeed({ detail: { events: snap.events, stats: snap.stats, initial: true } });
    }
    start();
    updateHud();
  }

  window.OCReactor = {
    typeColor: function (t) { return typeColor(t); },
    _nodes: function () {
      return nodes.map(function (n) { var p = nodePos(n); return { key: n.key, name: n.name, x: p.x, y: p.y }; });
    },
    rgba: rgba,
    _debug: function () {
      return { running: running, reduced: reduced, nodes: nodes.length, working: workingCount(), packets: packets.length,
        queue: queue.length, processed: processedLocal, load: load, ops: Math.floor(opsDisp), small: small,
        replay: rp.on, replayCount: rp.count };
    },
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
