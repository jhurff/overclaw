/* Swarm Reactor: the animated hero on /swarm.
 * It listens to the live feed (public/swarm-feed.js emits `oc-feed` and
 * `oc-roster`) and turns each new swarm event into a payload package that
 * leaves a node on the outer ring, flows into the core, flares it, and is
 * emitted as a processed pulse. Default mode is agents ("who is doing what").
 * Concept mode (toggle) flips the ring to work concepts ("what is being done
 * by who") via public/concepts.js; clicking a concept opens the concept modal
 * (public/swarm-concept.js). Load (ops/min and working nodes) drives core
 * intensity, spin speed and particle density.
 *
 * The scene is real 3D drawn on a 2D canvas: a camera (yaw, pitch, perspective)
 * projects every point, far things are dimmer and smaller, and the core sits
 * between a back and a front pass so rings and packages pass behind and in
 * front of it. The pointer adds parallax, dragging orbits the view, and a
 * click on a payload package pauses the reactor and opens a details modal
 * (public/swarm-payload.js). Canvas 2D only, no external libraries. Text is
 * set with textContent. */
(function () {
  'use strict';

  var TAU = Math.PI * 2;
  var MODE_KEY = 'oc-reactor-mode';
  var root, stage, side, canvas, ctx, probe, backdrop, tip;
  var hover = null;          // { kind: 'node'|'packet', node?, ev?, pk? }
  var tickerEv = null;       // event shown in the ticker
  var rp = { on: false, label: '', epm: 0, count: 0 };
  var hud = {};
  var W = 0, H = 0, DPR = 1, cx = 0, cy = 0, R = 0, RN = 0, FLOOR = 0, camD = 1;
  var mq = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };
  var reduced = !!mq.matches;
  var small = false;
  var raf = 0, running = false, onScreen = true, lastT = 0, clock = 0;

  var col = {};
  var agentNodes = [];
  var agentNodeMap = Object.create(null);
  var conceptNodes = [];
  var conceptNodeMap = Object.create(null);
  var conceptBags = Object.create(null); // id -> { id, label, count, agentCounts, events, lastTs }
  var conceptSeen = Object.create(null); // event id -> true (do not double-count across polls)
  var mode = 'agents';
  var nodes = agentNodes;
  var nodeMap = agentNodeMap;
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

  // Camera: yaw/pitch in radians. `auto` drifts, `user*` is what the person dragged, `par*` is pointer parallax.
  var cam = { auto: 0.55, userYaw: 0, userPitch: 0, parYaw: 0, parPitch: 0, parYawT: 0, parPitchT: 0, yaw: 0.55, pitch: 0.5 };
  var BASE_PITCH = 0.5;
  var cosY = 1, sinY = 0, cosP = 1, sinP = 0;
  var PX = 0, PY = 0, PS = 1, PZ = 0;   // output of proj()
  var WX = 0, WY = 0, WZ = 0;           // output of ringWorld()
  var timeScale = 1;                    // soft slow motion while a package is hovered
  var manualPause = false, modalPause = false;
  var selected = null;                  // { pk?, ev }
  var drag = null;
  var tray = { items: [], dirty: false, map: Object.create(null) };

  var LIMITS = { packets: 24, queue: 60, ambientBase: 14, ambientExtra: 46, sparks: 5, seg: 9 };
  var LIMITS_SMALL = { packets: 12, queue: 30, ambientBase: 8, ambientExtra: 18, sparks: 3, seg: 6 };
  function lim() { return small ? LIMITS_SMALL : LIMITS; }
  function paused() { return manualPause || modalPause; }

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
  function loadMode() {
    try {
      var m = localStorage.getItem(MODE_KEY);
      if (m === 'concepts' || m === 'agents') return m;
    } catch (e) { /* private mode */ }
    return 'agents';
  }
  function conceptOf(ev) {
    if (window.OCConcepts && window.OCConcepts.forEvent) return window.OCConcepts.forEvent(ev);
    if (ev && ev.concept) return { id: String(ev.concept), label: String(ev.conceptLabel || ev.concept) };
    return { id: 'other', label: 'Other work' };
  }
  function conceptColor(id) {
    var n = String(id || '');
    var h = 0;
    for (var i = 0; i < n.length; i++) h = (h * 31 + n.charCodeAt(i)) >>> 0;
    return 'var(--oc-series-' + ((h % 8) + 1) + ')';
  }
  function bindRing() {
    if (mode === 'concepts') { nodes = conceptNodes; nodeMap = conceptNodeMap; }
    else { nodes = agentNodes; nodeMap = agentNodeMap; }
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
    col.read = matrix ? resolveColor('var(--oc-text-muted)', '#8a9a8a') : [176, 172, 164];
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

  /* ── 3D camera ───────────────────────────────────────────── */
  function setCam() {
    cam.yaw = cam.auto + cam.userYaw + cam.parYaw;
    cam.pitch = clamp(BASE_PITCH + cam.userPitch + cam.parPitch, 0.08, 1.3);
    cosY = Math.cos(cam.yaw); sinY = Math.sin(cam.yaw);
    cosP = Math.cos(cam.pitch); sinP = Math.sin(cam.pitch);
  }
  /* World -> screen. World units are pixels at the core's depth; +y is up, +z is toward the viewer. */
  function proj(x, y, z) {
    var x1 = x * cosY + z * sinY;
    var z1 = -x * sinY + z * cosY;
    var y2 = y * cosP - z1 * sinP;
    var z2 = y * sinP + z1 * cosP;
    var s = camD / Math.max(camD - z2, camD * 0.25);
    PX = cx + x1 * s; PY = cy - y2 * s; PS = s; PZ = z2;
  }
  /* A point on a ring: radius r, angle a in the ring plane, then tilted about X and Z. */
  function ringWorld(r, a, tx, tz) {
    var lx = Math.cos(a) * r, lz = Math.sin(a) * r;
    var y1 = -lz * Math.sin(tx), z1 = lz * Math.cos(tx);
    WX = lx * Math.cos(tz) - y1 * Math.sin(tz);
    WY = lx * Math.sin(tz) + y1 * Math.cos(tz);
    WZ = z1;
  }
  /* Depth cue: 1 near, about 0.35 far. */
  function depthFade(z) { return clamp(0.68 + 0.32 * z / (RN * 1.4), 0.3, 1.1); }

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
    canvas.setAttribute('role', 'group');
    canvas.setAttribute('tabindex', '0');
    canvas.setAttribute('aria-label', 'Reactor core with agent nodes, drawn in 3D. Drag to rotate. Click a payload package for its details, or a node for the agent page. Arrow keys rotate. Space pauses. The payload list beside the reactor does the same for the keyboard.');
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
    hud.titleText = el('span', null, 'SWARM REACTOR');
    title.appendChild(hud.titleText);
    hud.state = el('span', 'rx-state', 'ONLINE');
    title.appendChild(hud.state);
    tl.appendChild(title);
    hud.count = el('div', 'rx-count', '0');
    tl.appendChild(hud.count);
    hud.countLabel = el('div', 'rx-count-label', 'OPS PROCESSED TODAY');
    tl.appendChild(hud.countLabel);
    stage.appendChild(tl);

    // View controls (top right of the stage)
    var ctl = el('div', 'rx-ctl');
    var modeGroup = el('div', 'rx-mode');
    modeGroup.setAttribute('role', 'group');
    modeGroup.setAttribute('aria-label', 'Reactor view mode');
    hud.modeAgents = el('button', 'rx-ctl-btn', 'Agents');
    hud.modeAgents.type = 'button';
    hud.modeAgents.title = 'Who is doing what (agents on the ring)';
    hud.modeAgents.addEventListener('click', function () { setMode('agents'); });
    hud.modeConcepts = el('button', 'rx-ctl-btn', 'Concepts');
    hud.modeConcepts.type = 'button';
    hud.modeConcepts.title = 'What is being done (work concepts on the ring)';
    hud.modeConcepts.addEventListener('click', function () { setMode('concepts'); });
    modeGroup.appendChild(hud.modeAgents);
    modeGroup.appendChild(hud.modeConcepts);
    ctl.appendChild(modeGroup);
    hud.pause = el('button', 'rx-ctl-btn', 'Pause');
    hud.pause.type = 'button';
    hud.pause.setAttribute('aria-pressed', 'false');
    hud.pause.title = 'Freeze the reactor so you can look at a package (Space)';
    hud.pause.addEventListener('click', function () { setManualPause(!manualPause); });
    var reset = el('button', 'rx-ctl-btn', 'Reset view');
    reset.type = 'button';
    reset.title = 'Return the camera to its starting angle';
    reset.addEventListener('click', resetView);
    ctl.appendChild(hud.pause);
    ctl.appendChild(reset);
    stage.appendChild(ctl);

    var tr = el('div', 'rx-metrics');
    function metric(label) {
      var m = el('div', 'rx-metric');
      var v = el('b', null, '0');
      var lab = el('span', null, label);
      m.appendChild(v);
      m.appendChild(lab);
      tr.appendChild(m);
      return { value: v, label: lab };
    }
    var mEpm = metric('OPS / MIN');
    var mWorking = metric('WORKING');
    var mLoad = metric('CORE LOAD');
    var mQueue = metric('IN FLIGHT');
    hud.epm = mEpm.value;
    hud.working = mWorking.value;
    hud.workingLabel = mWorking.label;
    hud.load = mLoad.value;
    hud.queue = mQueue.value;
    side.appendChild(tr);

    // Payload list: the keyboard and screen reader route to every package.
    var trayBox = el('section', 'rx-tray');
    trayBox.setAttribute('aria-labelledby', 'rx-tray-h');
    var th = el('h3', 'rx-tray-h', 'PAYLOADS');
    th.id = 'rx-tray-h';
    trayBox.appendChild(th);
    hud.trayHint = el('p', 'rx-tray-hint', 'Select one to pause and see what is headed to the Brain.');
    trayBox.appendChild(hud.trayHint);
    hud.tray = el('ul', 'rx-tray-list');
    hud.tray.setAttribute('aria-label', 'Payloads in flight and recently processed');
    trayBox.appendChild(hud.tray);
    hud.trayEmpty = el('p', 'rx-tray-empty', 'Waiting for the next payload.');
    trayBox.appendChild(hud.trayEmpty);
    side.appendChild(trayBox);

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
    buildScrub();
    bindPointer();
  }

  /* ── replay scrubber on the reactor stage (stable; not in the side panel) ── */
  var scrub = { on: false, a: 0, b: 1, t: 0, playing: false, drag: null, preview: null };

  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  function scrubStamp(ts) {
    var d = new Date(ts);
    if (isNaN(d.getTime())) return '--:--:--';
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
  }
  function scrubFrac(t) {
    var span = Math.max(1, scrub.b - scrub.a);
    return clamp((t - scrub.a) / span, 0, 1);
  }
  function scrubTimeAt(clientX) {
    var r = hud.scrubTrack.getBoundingClientRect();
    var f = clamp((clientX - r.left) / Math.max(1, r.width), 0, 1);
    return scrub.a + f * (scrub.b - scrub.a);
  }
  function setScrubThumb(t) {
    var f = scrubFrac(t);
    hud.scrubThumb.style.left = (f * 100) + '%';
    hud.scrubFill.style.width = (f * 100) + '%';
    hud.scrubTime.textContent = scrubStamp(t);
    hud.scrubTrack.setAttribute('aria-valuenow', String(Math.round(t)));
    hud.scrubTrack.setAttribute('aria-valuetext', scrubStamp(t));
  }
  function syncScrubPlayBtn() {
    if (!hud.scrubPlay) return;
    hud.scrubPlay.textContent = scrub.playing ? '\u275A\u275A' : '\u25B6';
    hud.scrubPlay.setAttribute('aria-label', scrub.playing ? 'Pause replay' : 'Play replay');
    hud.scrubPlay.setAttribute('aria-pressed', scrub.playing ? 'true' : 'false');
    hud.scrubPlay.title = scrub.playing ? 'Pause' : 'Play (stays paused after scrub until you press this)';
  }
  function showScrub(on) {
    scrub.on = !!on;
    if (hud.scrub) hud.scrub.hidden = !on;
    root.classList.toggle('rx-scrubbing', !!on);
  }
  function updateScrubFromReplay(d) {
    if (typeof d.a === 'number') scrub.a = d.a;
    if (typeof d.b === 'number') scrub.b = d.b;
    if (typeof d.t === 'number') scrub.t = d.t;
    if (typeof d.playing === 'boolean') scrub.playing = d.playing;
    if (!scrub.drag) setScrubThumb(scrub.t);
    syncScrubPlayBtn();
    if (hud.scrubRange) {
      hud.scrubRange.textContent = scrubStamp(scrub.a) + ' \u2013 ' + scrubStamp(scrub.b);
    }
  }

  function buildScrub() {
    var bar = el('div', 'rx-scrub');
    bar.hidden = true;
    bar.setAttribute('role', 'group');
    bar.setAttribute('aria-label', 'Replay scrubber');

    hud.scrubPlay = el('button', 'rx-scrub-btn', '\u25B6');
    hud.scrubPlay.type = 'button';
    hud.scrubPlay.addEventListener('click', function () {
      if (!window.OCTimeline) return;
      if (scrub.playing) window.OCTimeline.pause();
      else window.OCTimeline.play();
    });
    bar.appendChild(hud.scrubPlay);

    var back = el('button', 'rx-scrub-btn', '\u2039 30s');
    back.type = 'button';
    back.title = 'Back 30 seconds';
    back.addEventListener('click', function () {
      if (window.OCTimeline) window.OCTimeline.skip(-30e3);
    });
    bar.appendChild(back);

    var track = el('div', 'rx-scrub-track');
    track.setAttribute('role', 'slider');
    track.setAttribute('tabindex', '0');
    track.setAttribute('aria-label', 'Replay playhead');
    track.setAttribute('aria-valuemin', '0');
    track.setAttribute('aria-valuemax', '100');
    hud.scrubFill = el('div', 'rx-scrub-fill');
    hud.scrubThumb = el('div', 'rx-scrub-thumb');
    hud.scrubThumb.setAttribute('aria-hidden', 'true');
    track.appendChild(hud.scrubFill);
    track.appendChild(hud.scrubThumb);
    hud.scrubTrack = track;
    bar.appendChild(track);

    var fwd = el('button', 'rx-scrub-btn', '30s \u203A');
    fwd.type = 'button';
    fwd.title = 'Forward 30 seconds';
    fwd.addEventListener('click', function () {
      if (window.OCTimeline) window.OCTimeline.skip(30e3);
    });
    bar.appendChild(fwd);

    hud.scrubTime = el('span', 'rx-scrub-time', '--:--:--');
    bar.appendChild(hud.scrubTime);
    hud.scrubRange = el('span', 'rx-scrub-range', '');
    bar.appendChild(hud.scrubRange);

    var live = el('button', 'rx-scrub-btn rx-scrub-live', 'Live');
    live.type = 'button';
    live.title = 'Leave replay and return to live';
    live.addEventListener('click', function () {
      if (window.OCTimeline) window.OCTimeline.live();
    });
    bar.appendChild(live);

    stage.appendChild(bar);
    hud.scrub = bar;
    bindScrub();
    syncScrubPlayBtn();
  }

  function bindScrub() {
    var track = hud.scrubTrack;
    var seekAt = 0;
    function scrubTo(t, force) {
      if (!window.OCTimeline) return;
      var now = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
      var jump = Math.abs(t - (scrub.t || 0));
      // Throttle tiny moves; always seek on a meaningful playhead jump so fast drags still stream.
      if (!force && now - seekAt < 32 && jump < Math.max(500, (scrub.b - scrub.a) * 0.01)) return;
      seekAt = now;
      window.OCTimeline.seek(t, { pause: true, scrub: true });
      scrub.t = t;
      scrub.playing = false;
      syncScrubPlayBtn();
    }
    function begin(ev) {
      if (!scrub.on || !window.OCTimeline) return;
      if (ev.button != null && ev.button !== 0) return;
      ev.preventDefault();
      ev.stopPropagation();
      // Grabbing the playhead always pauses; drag streams events; release stays paused until Play.
      window.OCTimeline.pause();
      scrub.playing = false;
      syncScrubPlayBtn();
      scrub.drag = { id: ev.pointerId };
      scrub.preview = scrubTimeAt(ev.clientX);
      setScrubThumb(scrub.preview);
      scrubTo(scrub.preview, true);
      try { track.setPointerCapture(ev.pointerId); } catch (e) { /* ignore */ }
      hud.scrub.classList.add('is-dragging');
    }
    function move(ev) {
      if (!scrub.drag || scrub.drag.id !== ev.pointerId) return;
      scrub.preview = scrubTimeAt(ev.clientX);
      setScrubThumb(scrub.preview);
      scrubTo(scrub.preview, false);
    }
    function end(ev) {
      if (!scrub.drag || scrub.drag.id !== ev.pointerId) return;
      var t = scrub.preview != null ? scrub.preview : scrubTimeAt(ev.clientX);
      scrub.drag = null;
      scrub.preview = null;
      hud.scrub.classList.remove('is-dragging');
      try { track.releasePointerCapture(ev.pointerId); } catch (e) { /* ignore */ }
      scrubTo(t, true);
      scrub.playing = false;
      scrub.t = t;
      syncScrubPlayBtn();
    }
    track.addEventListener('pointerdown', begin);
    track.addEventListener('pointermove', move);
    track.addEventListener('pointerup', end);
    track.addEventListener('pointercancel', end);
    track.addEventListener('keydown', function (ev) {
      if (!scrub.on || !window.OCTimeline) return;
      var step = ev.shiftKey ? 5 * 60e3 : 30e3;
      if (ev.key === 'ArrowLeft') { ev.preventDefault(); window.OCTimeline.skip(-step); }
      else if (ev.key === 'ArrowRight') { ev.preventDefault(); window.OCTimeline.skip(step); }
      else if (ev.key === 'Home') { ev.preventDefault(); window.OCTimeline.seek(scrub.a, { pause: true }); }
      else if (ev.key === 'End') { ev.preventDefault(); window.OCTimeline.seek(scrub.b, { pause: true }); }
      else if (ev.key === ' ' || ev.key === 'Spacebar') {
        ev.preventDefault();
        if (scrub.playing) window.OCTimeline.pause();
        else window.OCTimeline.play();
      }
    });
  }

  function resize() {
    root.classList.toggle('rx-narrow', root.clientWidth < 880);
    var rect = stage.getBoundingClientRect();
    small = rect.width < 560;
    DPR = Math.min(window.devicePixelRatio || 1, small ? 1.75 : 2);
    W = Math.max(280, Math.round(rect.width));
    H = Math.round(small ? clamp(W * 0.98, 320, 400) : clamp(W * 0.64, 420, 520));
    stage.style.height = H + 'px';
    canvas.width = Math.round(W * DPR);
    canvas.height = Math.round(H * DPR);
    canvas.style.width = W + 'px';
    canvas.style.height = H + 'px';
    cx = W / 2;
    cy = small ? H * 0.47 : H * 0.45;
    RN = Math.min(W * 0.4, H * (small ? 0.34 : 0.4));
    R = RN * 0.2;
    FLOOR = -RN * 0.62;
    camD = RN * 3.6;
    readTheme();
    buildBackdrop();
    layoutNodes(true);
    seedAmbient();
    setCam();
    if (!running) drawFrame(clock);
  }

  var BD_PAD = 18;
  function buildBackdrop() {
    backdrop = document.createElement('canvas');
    backdrop.width = Math.round((W + BD_PAD * 2) * DPR);
    backdrop.height = Math.round((H + BD_PAD * 2) * DPR);
    var b = backdrop.getContext('2d');
    b.setTransform(DPR, 0, 0, DPR, BD_PAD * DPR, BD_PAD * DPR);
    var g = b.createRadialGradient(cx, cy, R * 0.5, cx, cy, Math.max(W, H) * 0.75);
    g.addColorStop(0, rgba(col.core, 0.12));
    g.addColorStop(0.45, rgba(col.core, 0.035));
    g.addColorStop(1, 'rgba(0,0,0,0)');
    b.fillStyle = g;
    b.fillRect(-BD_PAD, -BD_PAD, W + BD_PAD * 2, H + BD_PAD * 2);
    // far starfield: a fixed scatter, drawn with the backdrop so it parallaxes against the scene
    var seed = 7;
    function rnd() { seed = (seed * 16807) % 2147483647; return seed / 2147483647; }
    var stars = small ? 46 : 90;
    for (var i = 0; i < stars; i++) {
      var sx = -BD_PAD + rnd() * (W + BD_PAD * 2), sy = -BD_PAD + rnd() * (H + BD_PAD * 2);
      var bright = rnd();
      b.fillStyle = rgba(bright > 0.85 ? col.white : col.ring, 0.12 + bright * 0.3);
      var sz = bright > 0.93 ? 2 : 1;
      b.fillRect(sx, sy, sz, sz);
    }
  }

  /* ── nodes on the outer ring (agents or concepts) ────────── */
  function ensureOn(map, list, key, name, color) {
    var n = map[key];
    if (!n) {
      n = map[key] = {
        key: key, name: cleanName(name) || key, colorRaw: color || '', color: null, working: false,
        angle: 0, target: 0, flash: 0, sat: Math.random() * TAU, transient: true, fresh: true,
        y: 0, sx: 0, sy: 0, sz: 0, ss: 1, count: 0,
      };
      list.push(n);
    }
    if (name && cleanName(name)) n.name = cleanName(name);
    if (color && color !== n.colorRaw) { n.colorRaw = color; n.color = null; }
    if (!n.color) n.color = resolveColor(n.colorRaw || 'var(--oc-accent)', '#ff9a3c');
    return n;
  }
  function ensureNode(key, name, color) {
    return ensureOn(nodeMap, nodes, key, name, color);
  }

  function layoutNodes(snap) {
    nodes.sort(function (a, b) { return a.key < b.key ? -1 : a.key > b.key ? 1 : 0; });
    var n = nodes.length || 1;
    for (var i = 0; i < nodes.length; i++) {
      nodes[i].target = -Math.PI / 2 + (i / n) * TAU;
      nodes[i].y = Math.sin(i * 2.1 + 0.6) * RN * 0.09;   // a gentle wave, so the ring has height
      if (snap) nodes[i].angle = nodes[i].target;
    }
  }

  function nodeWorld(n) {
    var a = n.angle + ringSpin;
    WX = Math.cos(a) * RN; WY = n.y; WZ = Math.sin(a) * RN;
  }

  /** Drop concept bags/nodes so a replay window rebuilds activity from history. */
  function resetConceptBags() {
    conceptBags = Object.create(null);
    conceptSeen = Object.create(null);
    conceptNodes.length = 0;
    for (var k in conceptNodeMap) delete conceptNodeMap[k];
  }

  /** Returns true when this event was newly recorded into a concept bag. */
  function trackConcept(ev) {
    var c = conceptOf(ev);
    ev.concept = c.id;
    ev.conceptLabel = c.label;
    var eid = ev.id;
    // Feed polls re-emit on a schedule; never re-count or reshuffle on a seen id.
    // Replay may re-fire the same id after a seek — still refresh lastTs so working
    // tracks the playhead.
    if (eid && conceptSeen[eid]) {
      var seen = conceptBags[c.id];
      if (seen) {
        seen.lastTs = Math.max(seen.lastTs, Number(ev.ts) || 0);
        seen.label = c.label;
      }
      return false;
    }
    if (eid) conceptSeen[eid] = true;
    var bag = conceptBags[c.id];
    if (!bag) {
      bag = conceptBags[c.id] = {
        id: c.id, label: c.label, count: 0, agentCounts: Object.create(null), events: [], lastTs: 0,
      };
    }
    bag.label = c.label;
    bag.count += 1;
    bag.lastTs = Math.max(bag.lastTs, Number(ev.ts) || Date.now());
    if (ev.agent && !ev.system) {
      var a = String(ev.agent).toLowerCase();
      bag.agentCounts[a] = (bag.agentCounts[a] || 0) + 1;
    }
    bag.events.unshift(ev);
    if (bag.events.length > 40) bag.events.length = 40;
    return true;
  }

  /**
   * Keep concept nodes stable across feed polls. Only add/remove when the top-N
   * membership changes; otherwise update working/count in place so the ring
   * does not reset angles every 5s.
   * @returns {boolean} true when layoutNodes should run
   */
  function syncConceptRing() {
    var ids = Object.keys(conceptBags).sort(function (a, b) {
      var ba = conceptBags[a], bb = conceptBags[b];
      return bb.count - ba.count || bb.lastTs - ba.lastTs || (ba.label < bb.label ? -1 : 1);
    });
    var max = small ? 8 : 12;
    var want = ids.slice(0, max);
    var wantSet = Object.create(null);
    for (var w = 0; w < want.length; w++) wantSet[want[w]] = true;
    var membershipChanged = false;
    for (var i = conceptNodes.length - 1; i >= 0; i--) {
      var drop = conceptNodes[i];
      if (!wantSet[drop.key]) {
        conceptNodes.splice(i, 1);
        delete conceptNodeMap[drop.key];
        membershipChanged = true;
      }
    }
    var ACTIVE_MS = 15 * 60 * 1000;
    // During replay, activity is relative to the scrub playhead — not wall clock.
    var now = rp.on ? (scrub.t || Date.now()) : Date.now();
    for (var j = 0; j < want.length; j++) {
      var id = want[j];
      var b = conceptBags[id];
      var existed = !!conceptNodeMap[id];
      var n = ensureOn(conceptNodeMap, conceptNodes, id, b.label, conceptColor(id));
      if (!existed) membershipChanged = true;
      n.fresh = false;
      n.transient = false;
      n.working = b.lastTs > 0 && b.lastTs <= now + 1000 && (now - b.lastTs) < ACTIVE_MS;
      n.count = b.count;
      if (b.label) n.name = b.label;
    }
    return membershipChanged;
  }

  function bagAgents(bag) {
    return Object.keys(bag.agentCounts)
      .map(function (k) { return { key: k, count: bag.agentCounts[k] }; })
      .sort(function (x, y) { return y.count - x.count || (x.key < y.key ? -1 : 1); });
  }

  function setMode(next) {
    if (next !== 'agents' && next !== 'concepts') return;
    if (mode === next && nodes === (next === 'concepts' ? conceptNodes : agentNodes)) {
      syncModeUi();
      return;
    }
    mode = next;
    try { localStorage.setItem(MODE_KEY, mode); } catch (e) { /* private mode */ }
    packets.length = 0;
    if (mode === 'concepts') syncConceptRing();
    bindRing();
    layoutNodes(true);
    syncModeUi();
    updateHud();
    if (!running) drawFrame(clock);
  }

  function syncModeUi() {
    if (hud.titleText) hud.titleText.textContent = mode === 'concepts' ? 'CONCEPT REACTOR' : 'SWARM REACTOR';
    if (hud.workingLabel) hud.workingLabel.textContent = mode === 'concepts' ? 'CONCEPTS' : 'WORKING';
    if (hud.trayHint) {
      hud.trayHint.textContent = mode === 'concepts'
        ? 'Select a package, or click a concept on the ring for who is on it.'
        : 'Select one to pause and see what is headed to the Brain.';
    }
    if (hud.modeAgents) hud.modeAgents.setAttribute('aria-pressed', mode === 'agents' ? 'true' : 'false');
    if (hud.modeConcepts) hud.modeConcepts.setAttribute('aria-pressed', mode === 'concepts' ? 'true' : 'false');
    root.classList.toggle('rx-concept-mode', mode === 'concepts');
    if (canvas) {
      canvas.setAttribute('aria-label', mode === 'concepts'
        ? 'Concept reactor: work concepts on the outer ring. Drag to rotate. Click a concept for who is on it, or a payload for details. Arrow keys rotate. Space pauses.'
        : 'Reactor core with agent nodes, drawn in 3D. Drag to rotate. Click a payload package for its details, or a node for the agent page. Arrow keys rotate. Space pauses. The payload list beside the reactor does the same for the keyboard.');
    }
  }

  function onRoster(e) {
    var list = (e.detail && e.detail.agents) || [];
    var changed = false;
    list.forEach(function (a) {
      var key = norm(a.key || a.name);
      if (!key) return;
      if (!agentNodeMap[key]) changed = true;
      var n = ensureOn(agentNodeMap, agentNodes, key, a.name, a.color);
      n.fresh = false;
      n.transient = false;
      n.working = !!a.working;
    });
    if (mode === 'agents') {
      bindRing();
      if (changed) layoutNodes(!running);
    }
    updateHud();
    if (!running) drawFrame(clock);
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
    var all = (d.events || []).slice().sort(function (a, b) { return a.ts - b.ts; });
    var grew = false;
    all.forEach(function (ev) { if (trackConcept(ev)) grew = true; });
    // Empty 5s polls still emit oc-feed for stats — do not wipe/rebuild the ring.
    if (mode === 'concepts' && (grew || !conceptNodes.length) && Object.keys(conceptBags).length) {
      var changed = syncConceptRing();
      bindRing();
      if (changed || !conceptNodes.length) layoutNodes(false);
    }
    var evs = all;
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
    if (reduced) { load = loadTarget; while (queue.length) intakeNow(queue.shift()); drawFrame(clock); trayRender(); }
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

  function isSystemEvent(ev) { return !!(ev && ev.system); }

  function ringNodeFor(ev) {
    var c = conceptOf(ev);
    ev.concept = c.id;
    ev.conceptLabel = c.label;
    if (mode === 'concepts') {
      return ensureOn(conceptNodeMap, conceptNodes, c.id, c.label, conceptColor(c.id));
    }
    var key = norm(ev.agent) || 'unknown';
    return ensureOn(agentNodeMap, agentNodes, key, ev.agent,
      window.OCFeed && window.OCFeed.agentColor ? window.OCFeed.agentColor(key) : '');
  }

  function spawn(ev, now) {
    if (isSystemEvent(ev) && mode !== 'concepts') return; // system sources are not agents on the ring
    trackConcept(ev);
    if (isSystemEvent(ev) && mode === 'concepts') {
      // still attribute the work to a concept node, but skip the cube flight
      var cn = ringNodeFor(ev);
      if (cn.fresh) { cn.fresh = false; layoutNodes(false); cn.angle = cn.target; }
      cn.flash = 1;
      cn.working = true;
      processedLocal++;
      if (rp.on && ev.__replay) rp.count++;
      opsDisp = opsShownTarget = Math.max(opsShownTarget, opsTarget - queue.length);
      trayAdd(ev, 'processed');
      setTicker('PROCESSED', ev);
      return;
    }
    var n = ringNodeFor(ev);
    if (n.fresh) { n.fresh = false; layoutNodes(false); n.angle = n.target; }
    n.flash = 1;
    n.working = true;
    var read = isRead(ev.type);
    var pk = {
      ev: ev, node: n, t0: now, dur: (read ? 1.1 : 1.6) / (0.8 + load * 0.6),
      curl: (Math.random() < 0.5 ? -1 : 1) * (0.7 + Math.random() * 0.5),
      lift: (Math.random() < 0.5 ? -1 : 1) * (0.18 + Math.random() * 0.34),
      color: typeColor(ev.type), size: read ? 1.8 : ev.type === 'alert' ? 4 : 3, replay: !!ev.__replay,
      cube: !read, ay: Math.random() * TAU, ax: Math.random() * TAU, vy: 1.6 + Math.random() * 1.6, vx: 0.9 + Math.random() * 1.2,
      sx: 0, sy: 0, ss: 1, sz: 0, sr: 6, t: 0,
    };
    packets.push(pk);
    trayAdd(ev, 'in flight');
    setTicker('PROCESSING', ev);
  }

  function intakeNow(ev) {
    trackConcept(ev);
    if (isSystemEvent(ev) && mode !== 'concepts') {
      processedLocal++;
      if (rp.on && ev.__replay) rp.count++;
      opsDisp = opsShownTarget = Math.max(opsShownTarget, opsTarget - queue.length);
      trayAdd(ev, 'processed');
      setTicker('PROCESSED', ev);
      return;
    }
    var n = ringNodeFor(ev);
    n.working = true;
    processedLocal++;
    if (rp.on && ev.__replay) rp.count++;
    opsDisp = opsShownTarget = Math.max(opsShownTarget, opsTarget - queue.length);
    flare = Math.min(1.6, flare + (ev.type === 'alert' ? 0.9 : isRead(ev.type) ? 0.2 : 0.5));
    trayAdd(ev, 'processed');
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
      var a = Math.random() * TAU, b = (Math.random() - 0.5) * Math.PI;
      var sp = R * (2.2 + Math.random() * 2.4);
      sparks.push({
        x: 0, y: 0, z: 0, vx: Math.cos(a) * Math.cos(b) * sp, vy: Math.sin(b) * sp, vz: Math.sin(a) * Math.cos(b) * sp,
        life: 1, color: p.color,
      });
    }
    if (sparks.length > 80) sparks.splice(0, sparks.length - 80);
    processedLocal++;
    if (rp.on && p.replay) rp.count++;
    trayState(ev, 'processed');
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
    var total = nodes.filter(function (n) { return !n.transient; }).length;
    hud.epm.textContent = epm().toFixed(1);
    hud.working.textContent = mode === 'concepts' ? String(total) : (w + '/' + total);
    hud.load.textContent = Math.round(load * 100) + '%';
    hud.queue.textContent = String(packets.length + queue.length);
    var tag = paused() ? 'PAUSED' : '';
    if (rp.on) {
      hud.count.textContent = fmt(rp.count);
      hud.state.textContent = tag || ('REPLAY ' + rp.label);
      return;
    }
    hud.count.textContent = fmt(opsDisp);
    hud.state.textContent = tag || (load > 0.7 ? 'HIGH LOAD' : load > 0.35 ? 'ACTIVE' : 'ONLINE');
  }

  /* ── payload list (keyboard route to every package) ──────── */
  var TRAY_MAX = 6, TRAY_KEEP_MS = 25000;
  function trayLabel(ev) {
    var t = String(ev.target || ev.summary || '').toLowerCase();
    return t.length > 34 ? t.slice(0, 33) + '\u2026' : t;
  }
  function trayAdd(ev, state) {
    var id = ev.id || (ev.ts + ':' + ev.agent + ':' + ev.target);
    var it = tray.map[id];
    if (it) { it.state = state; tray.dirty = true; return; }
    it = { id: id, ev: ev, state: state, at: Date.now(), li: null };
    tray.map[id] = it;
    tray.items.unshift(it);
    tray.dirty = true;
  }
  function trayState(ev, state) {
    var id = ev.id || (ev.ts + ':' + ev.agent + ':' + ev.target);
    var it = tray.map[id];
    if (it && it.state !== state) { it.state = state; tray.dirty = true; }
  }
  function trayRender() {
    if (!tray.dirty || !hud.tray) return;
    var now = Date.now();
    var active = document.activeElement;
    // Drop old items, but never the one a keyboard user is on.
    tray.items = tray.items.filter(function (it, i) {
      var keep = i < TRAY_MAX && now - it.at < TRAY_KEEP_MS || (it.li && it.li.contains(active));
      if (!keep) { if (it.li && it.li.parentNode) it.li.parentNode.removeChild(it.li); delete tray.map[it.id]; }
      return keep;
    });
    tray.items.forEach(function (it, i) {
      if (!it.li) {
        var li = el('li', 'rx-tray-item');
        var b = el('button', 'rx-tray-btn');
        b.type = 'button';
        var verb = el('span', 'rx-tray-verb', it.ev.verb || it.ev.type || '');
        var who = el('span', 'rx-tray-who', String(it.ev.agent || 'agent').toLowerCase());
        var what = el('span', 'rx-tray-what', trayLabel(it.ev));
        var st = el('span', 'rx-tray-state');
        b.appendChild(verb); b.appendChild(who); b.appendChild(what); b.appendChild(st);
        b.setAttribute('aria-haspopup', 'dialog');
        b.addEventListener('click', function () { select(it.ev, b, packetFor(it.ev)); });
        b.addEventListener('mouseenter', function () { trayHot = it.id; if (!running) drawFrame(clock); });
        b.addEventListener('mouseleave', function () { trayHot = ''; if (!running) drawFrame(clock); });
        li.appendChild(b);
        it.li = li; it.st = st;
        hud.tray.insertBefore(li, hud.tray.children[i] || null);
      } else if (hud.tray.children[i] !== it.li && !(it.li.contains(active))) {
        hud.tray.insertBefore(it.li, hud.tray.children[i] || null);
      }
      if (it.st.textContent !== it.state) it.st.textContent = it.state;
      it.li.firstChild.setAttribute('aria-label', (it.ev.agent || 'agent') + ' ' + (it.ev.verb || '') + ' ' + trayLabel(it.ev) + ', ' + it.state + '. Open details.');
    });
    hud.trayEmpty.hidden = tray.items.length > 0;
    tray.dirty = false;
  }
  var trayHot = '';
  function packetFor(ev) {
    for (var i = 0; i < packets.length; i++) if (packets[i].ev === ev || (ev.id && packets[i].ev.id === ev.id)) return packets[i];
    return null;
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
        y: (Math.random() - 0.5) * R * 2.6,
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
      packets[p].ay += dt * packets[p].vy;
      packets[p].ax += dt * packets[p].vx;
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
      sp.x += sp.vx * dt; sp.y += sp.vy * dt; sp.z += sp.vz * dt;
      var dmp = Math.exp(-dt * 1.5);
      sp.vx *= dmp; sp.vy *= dmp; sp.vz *= dmp;
      sp.life -= dt * 1.2;
      if (sp.life <= 0) sparks.splice(s, 1);
    }
    for (var a = 0; a < ambient.length; a++) ambient[a].a += dt * ambient[a].s * (0.4 + load * 1.6) / ambient[a].z;

    opsShownTarget = Math.max(opsShownTarget, opsTarget - queue.length - packets.length);
    if (opsDisp < opsShownTarget) opsDisp = Math.min(opsShownTarget, opsDisp + Math.max(dt * 8, (opsShownTarget - opsDisp) * Math.min(1, dt * 5)));
    if (opsDisp > opsShownTarget) opsDisp = opsShownTarget;
  }

  /* ── drawing ─────────────────────────────────────────────── */
  /* Package position at t along its path: a quadratic curve from the node to the core, lifted above or below the ring plane. */
  var BX = 0, BY = 0, BZ = 0;
  function bez(p, t) {
    nodeWorld(p.node);
    var x0 = WX, y0 = WY, z0 = WZ;
    var a0 = Math.atan2(z0, x0);
    var mid = a0 + p.curl;
    var c1x = Math.cos(mid) * RN * 0.62, c1z = Math.sin(mid) * RN * 0.62, c1y = p.lift * RN;
    var u = 1 - t;
    BX = u * u * x0 + 2 * u * t * c1x;
    BY = u * u * y0 + 2 * u * t * c1y;
    BZ = u * u * z0 + 2 * u * t * c1z;
  }

  /* A path through projected points of a circle in a tilted plane; returns the mean depth. */
  function arcPath(r, a0, a1, steps, tx, tz, yOff) {
    var zs = 0;
    for (var i = 0; i <= steps; i++) {
      ringWorld(r, a0 + (a1 - a0) * i / steps, tx, tz);
      proj(WX, WY + (yOff || 0), WZ);
      zs += PZ;
      if (i === 0) ctx.moveTo(PX, PY); else ctx.lineTo(PX, PY);
    }
    return zs / (steps + 1);
  }

  function drawFloor() {
    var seg = small ? 36 : 56;
    ctx.lineWidth = 1;
    var radii = [0.45, 0.85, 1.25, 1.65];
    for (var ri = 0; ri < radii.length; ri++) {
      var r = RN * radii[ri];
      ctx.strokeStyle = rgba(col.ring, 0.05 + 0.05 * (1 - ri / radii.length));
      ctx.beginPath();
      for (var i = 0; i <= seg; i++) {
        var a = i / seg * TAU;
        proj(Math.cos(a) * r, FLOOR, Math.sin(a) * r);
        if (i === 0) ctx.moveTo(PX, PY); else ctx.lineTo(PX, PY);
      }
      ctx.stroke();
    }
    var spokes = small ? 12 : 20;
    ctx.strokeStyle = rgba(col.ring, 0.05);
    ctx.beginPath();
    for (var k = 0; k < spokes; k++) {
      var ka = k / spokes * TAU + ringSpin * 0.2;
      proj(Math.cos(ka) * RN * 0.3, FLOOR, Math.sin(ka) * RN * 0.3);
      ctx.moveTo(PX, PY);
      proj(Math.cos(ka) * RN * 1.65, FLOOR, Math.sin(ka) * RN * 1.65);
      ctx.lineTo(PX, PY);
    }
    ctx.stroke();
    // a soft pool of light under the core
    proj(0, FLOOR, 0);
    var gx = PX, gy = PY, gs = PS;
    var gr = RN * 1.1 * gs;
    var g = ctx.createRadialGradient(gx, gy, 0, gx, gy, gr);
    g.addColorStop(0, rgba(col.core, 0.12 + load * 0.1 + flare * 0.06));
    g.addColorStop(1, rgba(col.core, 0));
    ctx.save();
    ctx.translate(gx, gy);
    ctx.scale(1, Math.max(0.25, Math.abs(sinP)) * 0.9);
    ctx.translate(-gx, -gy);
    ctx.fillStyle = g;
    ctx.beginPath(); ctx.arc(gx, gy, gr, 0, TAU); ctx.fill();
    ctx.restore();
  }

  function drawRings(pass) {
    var L = lim();
    ctx.lineCap = 'round';
    // ring C: segmented containment, horizontal plane, slow
    var rc = R * 3.05;
    ctx.lineWidth = small ? 2 : 3;
    for (var i = 0; i < 6; i++) {
      var a0 = spin * 0.35 + i * TAU / 6;
      ctx.beginPath();
      var z = arcPath(rc, a0 + 0.12, a0 + TAU / 6 - 0.12, L.seg, 0, 0, 0);
      if ((z > 0) === (pass === 1)) {
        ctx.strokeStyle = rgba(col.ring, (0.28 + load * 0.35 + flare * 0.15) * depthFade(z));
        ctx.stroke();
      }
    }
    // ring B: ticks on a plane tilted about X, counter-rotating
    var rb = R * 2.3;
    ctx.lineWidth = 1;
    var txb = 1.05, tzb = 0.25;
    ctx.beginPath();
    var zsum = 0, cnt = 0;
    for (var t = 0; t < 48; t++) {
      var ta = -spin * 0.6 + t * TAU / 48;
      var len = t % 4 === 0 ? R * 0.22 : R * 0.1;
      ringWorld(rb, ta, txb, tzb); proj(WX, WY, WZ);
      if ((PZ > 0) !== (pass === 1)) continue;
      var x1 = PX, y1 = PY; zsum += PZ; cnt++;
      ringWorld(rb + len, ta, txb, tzb); proj(WX, WY, WZ);
      ctx.moveTo(x1, y1); ctx.lineTo(PX, PY);
    }
    ctx.strokeStyle = rgba(col.ring, (0.32 + load * 0.25) * depthFade(cnt ? zsum / cnt : 0));
    ctx.stroke();
    ctx.setLineDash([2, 7]);
    ctx.beginPath();
    var zd = arcPath(rb - 3, 0, TAU, small ? 40 : 64, txb, tzb, 0);
    void zd;
    // the dotted rim is a full circle, so draw it in the pass of its nearer half using a clip by depth: keep it in the back pass only
    if (pass === 0) { ctx.strokeStyle = rgba(col.ring, 0.2 + load * 0.12); ctx.stroke(); }
    ctx.setLineDash([]);
    // ring A: tilted about Z, fast bright arcs
    var ra = R * 1.6;
    var txa = 0.35, tza = -0.85;
    ctx.lineWidth = 1;
    ctx.beginPath();
    var za = arcPath(ra, 0, TAU, small ? 32 : 48, txa, tza, 0);
    void za;
    if (pass === 0) { ctx.strokeStyle = rgba(col.ring, 0.2); ctx.stroke(); }
    ctx.lineWidth = 2;
    for (var k = 0; k < 3; k++) {
      var ka = spin * 1.4 + k * TAU / 3;
      ctx.beginPath();
      var zk = arcPath(ra, ka, ka + 0.55 + load * 0.4, 10, txa, tza, 0);
      if ((zk > 0) === (pass === 1)) {
        ctx.strokeStyle = rgba(mix(col.ring, col.white, 0.35), (0.55 + flare * 0.3) * depthFade(zk));
        ctx.stroke();
      }
    }
    // node ring on the plane
    if (pass === 0) {
      ctx.lineWidth = 1;
      ctx.strokeStyle = rgba(col.ring, 0.16);
      ctx.beginPath();
      arcPath(RN, 0, TAU, small ? 48 : 72, 0, 0, 0);
      ctx.stroke();
    }
  }

  function drawAmbient(pass) {
    var L = lim();
    var visible = Math.round(L.ambientBase + L.ambientExtra * load);
    ctx.lineWidth = 1.2;
    for (var m = 0; m < Math.min(visible, ambient.length); m++) {
      var am = ambient[m];
      var x = Math.cos(am.a) * am.r, z = Math.sin(am.a) * am.r;
      proj(x, am.y, z);
      if ((PZ > 0) !== (pass === 1)) continue;
      var x0 = PX, y0 = PY;
      var a2 = am.a - (0.08 + load * 0.12) * (am.s > 0 ? 1 : -1);
      proj(Math.cos(a2) * am.r, am.y, Math.sin(a2) * am.r);
      ctx.strokeStyle = rgba(col.core, (0.25 + 0.35 * load) * depthFade(PZ));
      ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(PX, PY); ctx.stroke();
    }
  }

  function drawWaves(pass) {
    for (var w = 0; w < waves.length; w++) {
      var wv = waves[w];
      ctx.lineWidth = wv.w;
      ctx.strokeStyle = rgba(wv.color, wv.a * 0.8);
      ctx.beginPath();
      var z = arcPath(wv.r, 0, TAU, small ? 32 : 48, 0, 0, 0);
      void z;
      if (pass === 1) ctx.stroke();
    }
  }

  function drawCore(intensity, pulse) {
    proj(0, 0, 0);
    var gx = PX, gy = PY;
    var glowR = R * (2.1 + flare * 0.9 + pulse * 0.08);
    var g = ctx.createRadialGradient(gx, gy, 0, gx, gy, glowR);
    g.addColorStop(0, rgba(col.core, 0.55 * intensity));
    g.addColorStop(0.35, rgba(col.core, 0.22 * intensity));
    g.addColorStop(1, rgba(col.core, 0));
    ctx.fillStyle = g;
    ctx.beginPath(); ctx.arc(gx, gy, glowR, 0, TAU); ctx.fill();

    // lit sphere: light from the upper left, a darker terminator, and a cool rim
    var cr = R * (0.78 + pulse * 0.05 + flare * 0.18);
    var b = ctx.createRadialGradient(gx - cr * 0.38, gy - cr * 0.42, cr * 0.04, gx + cr * 0.1, gy + cr * 0.1, cr * 1.05);
    b.addColorStop(0, rgba(col.white, 0.98));
    b.addColorStop(0.28, rgba(mix(col.core, col.white, 0.55), 0.95));
    b.addColorStop(0.7, rgba(col.core, 0.85));
    b.addColorStop(1, rgba(mix(col.core, col.bg, 0.65), 0.9));
    ctx.fillStyle = b;
    ctx.beginPath(); ctx.arc(gx, gy, cr, 0, TAU); ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = rgba(mix(col.core, col.white, 0.4), 0.45 + flare * 0.2);
    ctx.beginPath(); ctx.arc(gx, gy, cr, 0, TAU); ctx.stroke();

    // wireframe shell turning with the core: latitude and longitude lines, near side bright, far side faint
    var front = new Path2D(), back = new Path2D();
    var sr = cr * 1.01;
    var lats = small ? 3 : 5, lons = small ? 4 : 6, N = small ? 18 : 28;
    var first;
    for (var li = 1; li <= lats; li++) {
      var phi = -Math.PI / 2 + li / (lats + 1) * Math.PI;
      var ry = Math.sin(phi) * sr, rr = Math.cos(phi) * sr;
      first = true;
      var px0 = 0, py0 = 0, pz0 = 0;
      for (var i = 0; i <= N; i++) {
        var th = i / N * TAU + spin * 0.7;
        proj(Math.cos(th) * rr, ry, Math.sin(th) * rr);
        if (!first) { var path = (PZ + pz0) > 0 ? front : back; path.moveTo(px0, py0); path.lineTo(PX, PY); }
        first = false; px0 = PX; py0 = PY; pz0 = PZ;
      }
    }
    for (var lo = 0; lo < lons; lo++) {
      var lam = lo / lons * Math.PI + spin * 0.7;
      first = true;
      var qx0 = 0, qy0 = 0, qz0 = 0;
      for (var j = 0; j <= N; j++) {
        var ph = j / N * TAU;
        var cxp = Math.cos(ph) * sr, cyp = Math.sin(ph) * sr;
        proj(cxp * Math.cos(lam), cyp, cxp * Math.sin(lam));
        if (!first) { var pth = (PZ + qz0) > 0 ? front : back; pth.moveTo(qx0, qy0); pth.lineTo(PX, PY); }
        first = false; qx0 = PX; qy0 = PY; qz0 = PZ;
      }
    }
    ctx.lineWidth = 1;
    ctx.strokeStyle = rgba(col.white, 0.1);
    ctx.stroke(back);
    ctx.strokeStyle = rgba(col.white, 0.34 + flare * 0.25);
    ctx.stroke(front);
  }

  /* A small shaded cube: the payload package. Draws the three faces turned toward the viewer. */
  var CUBE = [[-1, -1, -1], [1, -1, -1], [1, 1, -1], [-1, 1, -1], [-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]];
  var FACES = [[0, 1, 2, 3, 0, 0, -1], [4, 5, 6, 7, 0, 0, 1], [0, 1, 5, 4, 0, -1, 0], [3, 2, 6, 7, 0, 1, 0], [0, 3, 7, 4, -1, 0, 0], [1, 2, 6, 5, 1, 0, 0]];
  var cubeX = new Array(8), cubeY = new Array(8), cubeZ = new Array(8);
  function drawCube(pk, wx, wy, wz, edge, alpha) {
    var ca = Math.cos(pk.ay), sa = Math.sin(pk.ay), cb = Math.cos(pk.ax), sb = Math.sin(pk.ax);
    var i;
    for (i = 0; i < 8; i++) {
      var vx = CUBE[i][0] * edge, vy = CUBE[i][1] * edge, vz = CUBE[i][2] * edge;
      var x1 = vx * ca + vz * sa, z1 = -vx * sa + vz * ca;
      var y1 = vy * cb - z1 * sb, z2 = vy * sb + z1 * cb;
      proj(wx + x1, wy + y1, wz + z2);
      cubeX[i] = PX; cubeY[i] = PY; cubeZ[i] = PZ;
    }
    // light from the upper left front, expressed in view space
    var order = [];
    for (var f = 0; f < 6; f++) {
      var F = FACES[f];
      var nx = F[4], ny = F[5], nz = F[6];
      var x1n = nx * ca + nz * sa, z1n = -nx * sa + nz * ca;
      var y1n = ny * cb - z1n * sb, z2n = ny * sb + z1n * cb;
      // to view space (the same rotation proj uses)
      var vx2 = x1n * cosY + z2n * sinY;
      var vz2 = -x1n * sinY + z2n * cosY;
      var vy2 = y1n * cosP - vz2 * sinP;
      var vz3 = y1n * sinP + vz2 * cosP;
      if (vz3 <= 0.02) continue;                 // facing away
      var lit = clamp(0.35 + 0.65 * (-vx2 * 0.45 + vy2 * 0.55 + vz3 * 0.7), 0.15, 1);
      order.push([f, lit, vz3]);
    }
    order.sort(function (a, b) { return a[2] - b[2]; });
    for (var o = 0; o < order.length; o++) {
      var Fc = FACES[order[o][0]];
      ctx.beginPath();
      ctx.moveTo(cubeX[Fc[0]], cubeY[Fc[0]]);
      ctx.lineTo(cubeX[Fc[1]], cubeY[Fc[1]]);
      ctx.lineTo(cubeX[Fc[2]], cubeY[Fc[2]]);
      ctx.lineTo(cubeX[Fc[3]], cubeY[Fc[3]]);
      ctx.closePath();
      var shade = mix(col.bg, mix(pk.color, col.white, order[o][1] * 0.35), order[o][1]);
      ctx.fillStyle = rgba(shade, alpha);
      ctx.fill();
      ctx.lineWidth = 1;
      ctx.strokeStyle = rgba(mix(pk.color, col.white, 0.45), alpha * 0.9);
      ctx.stroke();
    }
  }

  function drawPackets(pass, now) {
    for (var p = 0; p < packets.length; p++) {
      var pk = packets[p];
      var tt = clamp((now - pk.t0) / pk.dur, 0, 1);
      var te = Math.pow(tt, 1.5);
      bez(pk, te);
      var hx = BX, hy = BY, hz = BZ;
      proj(hx, hy, hz);
      var headZ = PZ;
      pk.sx = PX; pk.sy = PY; pk.ss = PS; pk.sz = headZ;
      pk.sr = Math.max(7, pk.size * 2.4 * PS);
      pk.t = tt;
      if ((headZ > 0) !== (pass === 1)) continue;
      var fade = depthFade(headZ);
      var steps = 6;
      // trail
      for (var s = steps; s >= 1; s--) {
        var ts = Math.max(0, te - s * 0.035);
        bez(pk, ts);
        proj(BX, BY, BZ);
        var alpha = (1 - s / (steps + 1)) * (0.25 + 0.75 * (1 - tt * 0.3)) * fade;
        ctx.globalCompositeOperation = 'lighter';
        ctx.fillStyle = rgba(pk.color, alpha * 0.5);
        var sz = pk.size * (1 - s / (steps + 2)) * PS;
        ctx.beginPath(); ctx.arc(PX, PY, Math.max(0.6, sz), 0, TAU); ctx.fill();
      }
      ctx.globalCompositeOperation = 'lighter';
      proj(hx, hy, hz);
      ctx.fillStyle = rgba(pk.color, 0.18 * fade);
      ctx.beginPath(); ctx.arc(PX, PY, pk.size * 3.2 * PS, 0, TAU); ctx.fill();
      ctx.globalCompositeOperation = 'source-over';
      if (pk.cube) {
        drawCube(pk, hx, hy, hz, pk.size * 1.35, 0.95 * Math.min(fade, 1));
      } else {
        proj(hx, hy, hz);
        var rg = ctx.createRadialGradient(PX - pk.size * 0.4 * PS, PY - pk.size * 0.4 * PS, 0, PX, PY, pk.size * 1.3 * PS);
        rg.addColorStop(0, rgba(col.white, 0.95 * fade));
        rg.addColorStop(1, rgba(pk.color, 0.9 * fade));
        ctx.fillStyle = rg;
        ctx.beginPath(); ctx.arc(PX, PY, pk.size * 1.3 * PS, 0, TAU); ctx.fill();
      }
      // a shadow on the floor under each package, so height reads
      if (pass === 0 || pass === 1) {
        proj(hx, FLOOR, hz);
        ctx.fillStyle = rgba(pk.color, 0.1 * fade);
        ctx.beginPath();
        ctx.ellipse(PX, PY, pk.size * 1.6 * PS, pk.size * 0.7 * PS, 0, 0, TAU);
        ctx.fill();
      }
      // hover and selection marks
      var isSel = selected && selected.pk === pk;
      var isHot = (hover && hover.pk === pk) || (trayHot && pk.ev.id === trayHot) || (trayHot && !pk.ev.id && trayHot === (pk.ev.ts + ':' + pk.ev.agent + ':' + pk.ev.target));
      if (isSel || isHot) {
        proj(hx, hy, hz);
        ctx.lineWidth = isSel ? 2 : 1.5;
        ctx.strokeStyle = rgba(col.white, isSel ? 0.95 : 0.75);
        ctx.beginPath(); ctx.arc(PX, PY, pk.sr + 5 + (isSel ? Math.sin(clock * 6) * 1.5 : 0), 0, TAU); ctx.stroke();
        if (isSel) {
          ctx.setLineDash([3, 4]);
          ctx.strokeStyle = rgba(col.white, 0.5);
          ctx.beginPath(); ctx.moveTo(PX, PY); proj(0, 0, 0); ctx.lineTo(PX, PY); ctx.stroke();
          ctx.setLineDash([]);
        }
      }
    }
  }

  function drawSparks(pass) {
    ctx.globalCompositeOperation = 'lighter';
    for (var s = 0; s < sparks.length; s++) {
      var sp = sparks[s];
      proj(sp.x, sp.y, sp.z);
      if ((PZ > 0) !== (pass === 1)) continue;
      ctx.fillStyle = rgba(sp.color, sp.life * depthFade(PZ));
      var d = 2 * PS;
      ctx.fillRect(PX - d / 2, PY - d / 2, d, d);
    }
    ctx.globalCompositeOperation = 'source-over';
  }

  function drawNodes(pass, pulse) {
    var showLabels = !small || nodes.length <= 8;
    ctx.font = (small ? '9px ' : '10px ') + 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    ctx.textBaseline = 'middle';
    for (var n = 0; n < nodes.length; n++) {
      var nd = nodes[n];
      nodeWorld(nd);
      var wy = WY, wx = WX, wz = WZ;
      proj(wx, wy, wz);
      nd.sx = PX; nd.sy = PY; nd.ss = PS; nd.sz = PZ;
      if ((PZ > 0) !== (pass === 1)) continue;
      var pos = { x: PX, y: PY };
      var fade = depthFade(PZ);
      var c = nd.color || col.ring;
      var on = nd.working;
      var r0 = (small ? 4.5 : 6) * PS;
      // stalk to the floor and a ground ring
      var sx = PX, sy = PY;
      proj(wx, FLOOR, wz);
      ctx.lineWidth = 1;
      ctx.strokeStyle = rgba(c, 0.14 * fade);
      ctx.beginPath(); ctx.moveTo(sx, sy); ctx.lineTo(PX, PY); ctx.stroke();
      ctx.strokeStyle = rgba(c, (on ? 0.4 : 0.2) * fade);
      ctx.beginPath(); ctx.ellipse(PX, PY, r0 * 1.8, r0 * 0.8, 0, 0, TAU); ctx.stroke();
      if (on || nd.flash > 0.05) {
        ctx.globalCompositeOperation = 'lighter';
        ctx.fillStyle = rgba(c, (0.18 + nd.flash * 0.4 + (on ? 0.08 * (1 + pulse) : 0)) * fade);
        ctx.beginPath(); ctx.arc(sx, sy, r0 * (2.2 + nd.flash), 0, TAU); ctx.fill();
        ctx.globalCompositeOperation = 'source-over';
      }
      // lit sphere
      var g = ctx.createRadialGradient(sx - r0 * 0.4, sy - r0 * 0.4, 0, sx, sy, r0 * 1.15);
      g.addColorStop(0, rgba(mix(c, col.white, 0.6), on ? 1 : 0.55));
      g.addColorStop(1, on ? rgba(c, 0.95) : 'rgba(10,10,10,0.85)');
      ctx.fillStyle = g;
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = rgba(c, (on ? 0.95 : 0.55) * Math.min(fade, 1));
      ctx.beginPath(); ctx.arc(sx, sy, r0, 0, TAU); ctx.fill(); ctx.stroke();
      if (hover && hover.node === nd) {
        ctx.lineWidth = 1;
        ctx.strokeStyle = rgba(col.text, 0.8);
        ctx.beginPath(); ctx.arc(sx, sy, r0 + 6, 0, TAU); ctx.stroke();
      }
      if (on) {
        var sa = nd.sat;
        ctx.fillStyle = rgba(c, 0.95);
        ctx.beginPath(); ctx.arc(sx + Math.cos(sa) * r0 * 2, sy + Math.sin(sa) * r0 * 1.2, 1.6 * PS, 0, TAU); ctx.fill();
      }
      if (showLabels) {
        var dx = sx - cx, dy = sy - cy;
        var len = Math.max(1, Math.hypot(dx, dy));
        var lx = sx + dx / len * (r0 + 8), ly = sy + dy / len * (r0 + 8);
        var right = dx >= 0;
        ctx.textAlign = Math.abs(dx / len) < 0.25 ? 'center' : right ? 'left' : 'right';
        if (dy / len > 0.7) { // front of the ring: label beside the node, clear of the ticker
          lx = sx + (right ? r0 + 6 : -(r0 + 6)); ly = sy;
          ctx.textAlign = right ? 'left' : 'right';
        }
        var fs = clamp((small ? 9 : 10) * (0.85 + (nd.ss - 1) * 0.9), 8.5, 13);
        ctx.font = fs.toFixed(1) + 'px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
        ctx.fillStyle = rgba(on ? col.text : col.read, clamp(0.78 + 0.2 * (fade - 0.68) / 0.4, 0.78, 1));
        var rawLabel = String(nd.name || nd.key);
        var label = mode === 'concepts' ? rawLabel : rawLabel.toLowerCase();
        var maxLen = mode === 'concepts' ? 14 : 12;
        ctx.fillText(label.length > maxLen ? label.slice(0, maxLen - 1) + '\u2026' : label, lx, ly);
      }
      void pos;
    }
  }

  function drawFrame(now) {
    if (!ctx) return;
    setCam();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    if (backdrop) {
      // parallax: the far layer slides against the scene as the pointer or camera moves
      var ox = -cam.parYaw * 26 - Math.sin(cam.yaw) * 6, oy = cam.parPitch * 26;
      ctx.drawImage(backdrop, -BD_PAD + ox, -BD_PAD + oy, W + BD_PAD * 2, H + BD_PAD * 2);
    }

    var intensity = 0.5 + load * 0.5 + flare * 0.35;
    var pulse = Math.sin(clock * TAU * (0.55 + load * 1.3));

    drawFloor();
    ctx.globalCompositeOperation = 'source-over';
    // back half of the scene
    drawRings(0);
    ctx.globalCompositeOperation = 'lighter';
    drawAmbient(0);
    ctx.globalCompositeOperation = 'source-over';
    drawNodes(0, pulse);
    drawPackets(0, now);
    drawSparks(0);
    // the core sits in the middle of the depth range
    ctx.globalCompositeOperation = 'lighter';
    drawWaves(0);
    ctx.globalCompositeOperation = 'source-over';
    drawCore(intensity, pulse);
    // front half
    ctx.globalCompositeOperation = 'lighter';
    drawWaves(1);
    drawAmbient(1);
    ctx.globalCompositeOperation = 'source-over';
    drawRings(1);
    drawSparks(1);
    drawPackets(1, now);
    drawNodes(1, pulse);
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
    // camera: ease the parallax, drift slowly, never while the person is dragging
    cam.parYaw += (cam.parYawT - cam.parYaw) * Math.min(1, dt * 4);
    cam.parPitch += (cam.parPitchT - cam.parPitch) * Math.min(1, dt * 4);
    if (!drag && !paused()) cam.auto += dt * (0.07 + load * 0.05);
    if (!paused()) {
      var want = hover && hover.kind === 'packet' ? 0.14 : 1;   // slow motion over a package makes it easy to click
      timeScale += (want - timeScale) * Math.min(1, dt * 9);
      var sdt = dt * timeScale;
      clock += sdt;
      step(sdt, clock);
    }
    drawFrame(clock);
    hudTick += dt;
    if (hudTick > 0.12) { hudTick = 0; updateHud(); trayRender(); }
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
    if (reduced) {
      stop();
      cam.auto = 0.55; cam.parYaw = cam.parPitch = cam.parYawT = cam.parPitchT = 0;
      while (queue.length) intakeNow(queue.shift());
      packets.length = 0; drawFrame(clock); updateHud();
    } else start();
  }

  /* ── pause / resume / view ───────────────────────────────── */
  function syncPauseUi() {
    if (hud.pause) {
      hud.pause.textContent = manualPause ? 'Resume' : 'Pause';
      hud.pause.setAttribute('aria-pressed', manualPause ? 'true' : 'false');
    }
    root.classList.toggle('rx-paused', paused());
    updateHud();
    if (!running) drawFrame(clock);
  }
  function setManualPause(v) { manualPause = !!v; if (!paused()) nextSpawnAt = clock; syncPauseUi(); }
  function resetView() {
    cam.userYaw = 0; cam.userPitch = 0; cam.parYawT = 0; cam.parPitchT = 0;
    if (reduced) { cam.parYaw = 0; cam.parPitch = 0; }
    if (!running) drawFrame(clock);
  }

  /* ── pointer: hover tooltips, drag to orbit, click a package or node ── */
  function hitTest(x, y) {
    var best = null, bd = 1e9;
    for (var p = 0; p < packets.length; p++) {
      var pk = packets[p];
      var d = Math.hypot(pk.sx - x, pk.sy - y);
      var reach = Math.max(18, pk.sr + 9);
      if (d < reach && d - (pk.sz > 0 ? 3 : 0) < bd) { bd = d - (pk.sz > 0 ? 3 : 0); best = { kind: 'packet', ev: pk.ev, pk: pk }; }
    }
    if (best) return best;
    for (var i = 0; i < nodes.length; i++) {
      var nd = nodes[i];
      var r0 = (small ? 4.5 : 6) * nd.ss;
      var dn = Math.hypot(nd.sx - x, nd.sy - y);
      if (dn < r0 + 12 && dn < bd) { bd = dn; best = { kind: 'node', node: nd, x: nd.sx, y: nd.sy }; }
    }
    if (!best && tickerEv) {
      proj(0, 0, 0);
      if (Math.hypot(PX - x, PY - y) < R * 1.1) best = { kind: 'packet', ev: tickerEv, core: true };
    }
    return best;
  }

  function showTip(h, x, y) {
    if (!h) { tip.hidden = true; return; }
    tip.textContent = '';
    if (h.kind === 'node') {
      var b = el('b', null, h.node.name);
      tip.appendChild(b);
      if (mode === 'concepts') {
        var bag = conceptBags[h.node.key];
        var agents = bag ? Object.keys(bag.agentCounts).length : 0;
        tip.appendChild(el('span', null, ' \u00b7 ' + (bag ? bag.count : 0) + ' ops \u00b7 ' + agents + ' agent' + (agents === 1 ? '' : 's')));
        tip.appendChild(el('small', null, 'Click for who is on this concept'));
      } else {
        tip.appendChild(el('span', null, h.node.working ? ' \u00b7 working' : ' \u00b7 idle'));
        tip.appendChild(el('small', null, 'Click for agent details'));
      }
    } else {
      var e = h.ev;
      tip.appendChild(el('b', null, (e.agent || '') + ' ' + (e.verb || '')));
      tip.appendChild(el('span', null, ' ' + String(e.target || '').toUpperCase()));
      tip.appendChild(el('small', null, (h.core ? 'Last processed. ' : '') + 'Click to pause and see the payload'));
    }
    tip.hidden = false;
    var w = tip.offsetWidth, hgt = tip.offsetHeight;
    tip.style.left = clamp(x + 14, 4, W - w - 4) + 'px';
    tip.style.top = clamp(y - hgt - 10, 4, H - hgt - 4) + 'px';
  }

  function select(ev, opener, pk) {
    if (!ev) return;
    if (!window.OCPayload) { var href = docHref(ev); if (href) location.href = href; return; }
    selected = { pk: pk || null, ev: ev };
    modalPause = true;
    syncPauseUi();
    window.OCPayload.open(ev, {
      opener: opener || canvas,
      onClose: function () {
        selected = null;
        modalPause = false;
        if (!paused()) nextSpawnAt = clock;
        syncPauseUi();
      },
    });
  }

  function selectConcept(node, opener) {
    if (!node || !window.OCConceptModal) return;
    var bag = conceptBags[node.key];
    if (!bag) return;
    selected = { pk: null, ev: null, concept: node.key };
    modalPause = true;
    syncPauseUi();
    window.OCConceptModal.open({
      id: bag.id,
      label: bag.label,
      count: bag.count,
      agents: bagAgents(bag),
      events: bag.events.slice(),
    }, {
      opener: opener || canvas,
      onClose: function () {
        selected = null;
        modalPause = false;
        if (!paused()) nextSpawnAt = clock;
        syncPauseUi();
      },
      onEvent: function (ev) {
        if (window.OCPayload) {
          window.OCPayload.open(ev, { opener: opener || canvas });
        }
      },
    });
  }

  function bindPointer() {
    function local(ev) {
      var r = canvas.getBoundingClientRect();
      return { x: ev.clientX - r.left, y: ev.clientY - r.top };
    }
    function parallax(p) {
      if (reduced) return;
      cam.parYawT = ((p.x / W) - 0.5) * 0.3;
      cam.parPitchT = -((p.y / H) - 0.5) * 0.16;
    }
    canvas.addEventListener('pointerdown', function (ev) {
      if (ev.button !== 0 && ev.pointerType === 'mouse') return;
      drag = { x: ev.clientX, y: ev.clientY, yaw: cam.userYaw, pitch: cam.userPitch, moved: false, id: ev.pointerId, touch: ev.pointerType !== 'mouse' };
    });
    canvas.addEventListener('pointermove', function (ev) {
      var p = local(ev);
      if (drag && drag.id === ev.pointerId) {
        var dx = ev.clientX - drag.x, dy = ev.clientY - drag.y;
        if (!drag.moved && Math.hypot(dx, dy) > 6) {
          drag.moved = true;
          try { canvas.setPointerCapture(ev.pointerId); } catch (e) { /* ignore */ }
          canvas.classList.add('rx-dragging');
          tip.hidden = true;
        }
        if (drag.moved) {
          cam.userYaw = drag.yaw + dx * 0.008;
          if (!drag.touch) cam.userPitch = clamp(drag.pitch + dy * 0.006, -0.35, 0.8);
          if (!running) drawFrame(clock);
          return;
        }
      }
      parallax(p);
      hover = hitTest(p.x, p.y);
      var linkable = hover && (hover.kind === 'node' || hover.kind === 'packet');
      canvas.style.cursor = linkable ? 'pointer' : 'grab';
      showTip(hover, p.x, p.y);
      if (!running) drawFrame(clock);
    });
    function endDrag(ev) {
      if (!drag || drag.id !== ev.pointerId) return;
      var moved = drag.moved;
      drag = null;
      canvas.classList.remove('rx-dragging');
      try { canvas.releasePointerCapture(ev.pointerId); } catch (e) { /* ignore */ }
      if (moved) { dragMovedAt = Date.now(); }
    }
    var dragMovedAt = 0;
    canvas.addEventListener('pointerup', endDrag);
    canvas.addEventListener('pointercancel', endDrag);
    canvas.addEventListener('pointerleave', function () {
      hover = null; tip.hidden = true; canvas.style.cursor = 'grab';
      cam.parYawT = 0; cam.parPitchT = 0;
      if (!running) drawFrame(clock);
    });
    canvas.addEventListener('click', function (ev) {
      if (Date.now() - dragMovedAt < 250) return;   // that was a drag, not a click
      var p = local(ev);
      var h = hitTest(p.x, p.y);
      if (!h) return;
      if (h.kind === 'node') {
        if (mode === 'concepts') {
          selectConcept(h.node, canvas);
          return;
        }
        var href = agentHref(h.node.key);
        if (ev.metaKey || ev.ctrlKey) window.open(href, '_blank'); else location.href = href;
        return;
      }
      select(h.ev, canvas, h.pk || null);
    });
    canvas.addEventListener('keydown', function (ev) {
      var k = ev.key;
      if (k === ' ' || k === 'Spacebar') { ev.preventDefault(); setManualPause(!manualPause); return; }
      var step = 0.12, used = true;
      if (k === 'ArrowLeft') cam.userYaw -= step;
      else if (k === 'ArrowRight') cam.userYaw += step;
      else if (k === 'ArrowUp') cam.userPitch = clamp(cam.userPitch - 0.08, -0.35, 0.8);
      else if (k === 'ArrowDown') cam.userPitch = clamp(cam.userPitch + 0.08, -0.35, 0.8);
      else if (k === '0' || k === 'Home') resetView();
      else used = false;
      if (used) { ev.preventDefault(); if (!running) drawFrame(clock); }
    });
  }

  /* ── replay (driven by public/swarm-timeline.js) ─────────────── */
  function clearReplayFlight() {
    queue.length = 0;
    packets.length = 0;
    sparks.length = 0;
    waves.length = 0;
    flare = 0;
    tray.items = [];
    tray.map = Object.create(null);
    tray.dirty = true;
  }

  /**
   * Instantly pulse ring nodes for a scrub burst so drag speed matches reactor activity.
   * opts.seed: rebuild bags from a lookback window; only flash the tip (last ~12).
   */
  function intakeScrubBurst(list, opts) {
    opts = opts || {};
    var MAX = opts.seed ? 400 : 48;
    var slice = list.length > MAX ? list.slice(list.length - MAX) : list;
    var flashFrom = opts.seed ? Math.max(0, slice.length - 12) : 0;
    var grew = false;
    for (var i = 0; i < slice.length; i++) {
      var ev = slice[i];
      ev.__replay = true;
      if (trackConcept(ev)) grew = true;
      var pulse = i >= flashFrom;
      if (isSystemEvent(ev) && mode !== 'concepts') {
        if (pulse) {
          processedLocal++;
          rp.count++;
          trayAdd(ev, 'processed');
        }
        continue;
      }
      var n = ringNodeFor(ev);
      if (n.fresh) { n.fresh = false; layoutNodes(false); n.angle = n.target; }
      if (pulse) {
        n.flash = 1;
        n.working = true;
        processedLocal++;
        rp.count++;
        flare = Math.min(1.6, flare + (ev.type === 'alert' ? 0.7 : isRead(ev.type) ? 0.15 : 0.35));
        trayAdd(ev, 'processed');
        setTicker('SCRUB', ev);
      }
    }
    if (mode === 'concepts' && (grew || Object.keys(conceptBags).length)) {
      if (syncConceptRing()) layoutNodes(false);
      bindRing();
    }
    opsDisp = opsShownTarget = Math.max(opsShownTarget, opsTarget - queue.length);
    trayRender();
    if (!running) drawFrame(clock);
  }

  function onReplay(e) {
    var d = e.detail || {};
    if (d.action === 'start') {
      rp.on = true; rp.count = 0; rp.label = d.label || ''; rp.epm = 0;
      clearReplayFlight();
      // Rebuild concept activity from the replay stream (not live wall-clock bags).
      resetConceptBags();
      if (mode === 'concepts') { bindRing(); layoutNodes(true); }
      root.classList.add('rx-replaying');
      hud.countLabel.textContent = 'OPS REPLAYED';
      showScrub(true);
      updateScrubFromReplay(d);
    } else if (d.action === 'seek') {
      // Rewind / skip / hard scrub: drop in-flight packages so the jump is coherent.
      if (!rp.on) return;
      clearReplayFlight();
      resetConceptBags();
      if (mode === 'concepts') { bindRing(); layoutNodes(true); }
      rp.count = 0;
      rp.label = d.label || rp.label;
      rp.epm = 0;
      updateScrubFromReplay(d);
      trayRender();
      if (!running) drawFrame(clock);
    } else if (d.action === 'tick') {
      rp.label = d.label || rp.label;
      if (typeof d.epm === 'number') rp.epm = d.epm;
      updateScrubFromReplay(d);
      if (mode === 'concepts' && Object.keys(conceptBags).length) syncConceptRing();
      retarget();
    } else if (d.action === 'events' && rp.on) {
      var list = d.events || [];
      if (d.scrub) {
        // Live scrub / hard-seek seed: process immediately so the swarm tracks the thumb.
        if (typeof d.t === 'number') scrub.t = d.t;
        intakeScrubBurst(list, { seed: !!d.seed });
      } else {
        var grewPlay = false;
        list.forEach(function (ev) {
          ev.__replay = true;
          if (trackConcept(ev)) grewPlay = true;
          queue.push(ev);
        });
        if (mode === 'concepts' && grewPlay) {
          if (syncConceptRing()) layoutNodes(false);
          bindRing();
        }
        var L = lim();
        while (queue.length > L.queue) queue.shift();
        if (reduced) { while (queue.length) intakeNow(queue.shift()); drawFrame(clock); trayRender(); }
      }
    } else if (d.action === 'stop') {
      rp.on = false;
      clearReplayFlight();
      resetConceptBags();
      root.classList.remove('rx-replaying');
      hud.countLabel.textContent = 'OPS PROCESSED TODAY';
      showScrub(false);
      retarget();
      trayRender();
    }
    updateHud();
  }

  function init() {
    root = document.getElementById('rx-root');
    if (!root || !document.createElement('canvas').getContext) return;
    build();
    mode = loadMode();
    bindRing();
    syncModeUi();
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
    new MutationObserver(function () {
      readTheme();
      agentNodes.forEach(function (n) { n.color = null; ensureOn(agentNodeMap, agentNodes, n.key); });
      conceptNodes.forEach(function (n) { n.color = null; ensureOn(conceptNodeMap, conceptNodes, n.key); });
      buildBackdrop();
      if (!running) drawFrame(clock);
    }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    // pick up anything the feed already loaded
    if (window.OCFeed && window.OCFeed.snapshot) {
      var snap = window.OCFeed.snapshot();
      if (snap && snap.stats) onFeed({ detail: { events: snap.events, stats: snap.stats, initial: true } });
    }
    if (mode === 'concepts') {
      syncConceptRing();
      bindRing();
      layoutNodes(true);
    }
    start();
    updateHud();
    if (reduced) trayRender();
  }

  window.OCReactor = {
    typeColor: function (t) { return typeColor(t); },
    _nodes: function () {
      return nodes.map(function (n) { return { key: n.key, name: n.name, x: n.sx, y: n.sy }; });
    },
    _packets: function () {
      return packets.map(function (p) { return { id: p.ev.id, x: p.sx, y: p.sy, cube: !!p.cube, t: p.t }; });
    },
    select: function (ev) { select(ev, canvas, packetFor(ev)); },
    setMode: setMode,
    mode: function () { return mode; },
    pause: function () { setManualPause(true); },
    resume: function () { setManualPause(false); },
    resetView: resetView,
    rgba: rgba,
    _debug: function () {
      return { running: running, reduced: reduced, mode: mode, nodes: nodes.length, working: workingCount(), packets: packets.length,
        queue: queue.length, processed: processedLocal, load: load, ops: Math.floor(opsDisp), small: small,
        concepts: Object.keys(conceptBags).length, replay: rp.on, replayCount: rp.count, paused: paused(), selected: !!selected,
        scrub: scrub.on, scrubT: scrub.t, scrubPlaying: scrub.playing,
        camera: { yaw: cam.yaw, pitch: cam.pitch, userYaw: cam.userYaw, auto: cam.auto }, tray: tray.items.length };
    },
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
