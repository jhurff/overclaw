/* Concept details modal for Swarm Reactor concept mode.
 * window.OCConceptModal.open(bucket, { opener, onClose, onEvent }) shows what
 * agents are doing on one concept. bucket shape matches OCConcepts.group().
 * Reuses the payload modal chrome classes (pl-*). All text via textContent. */
(function () {
  'use strict';

  var backdrop, dialog, els = {};
  var state = null;
  var inerted = [];
  var token = 0;

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function agentHref(name) { return '/agent?name=' + encodeURIComponent(String(name || '').toLowerCase()); }
  function docHref(ev) {
    if (window.OCFeed && window.OCFeed.docHref) return window.OCFeed.docHref(ev);
    return ev && ev.detail && /\.md$/i.test(ev.detail) ? '/brain?path=' + encodeURIComponent(ev.detail) : '';
  }
  function relTime(ts) {
    var ms = Math.max(0, Date.now() - (Number(ts) || 0));
    if (ms < 5000) return 'just now';
    if (ms < 60000) return Math.floor(ms / 1000) + 's ago';
    var m = Math.floor(ms / 60000);
    if (m < 60) return m + 'm ago';
    var h = Math.floor(m / 60);
    return h < 24 ? h + 'h ago' : Math.floor(h / 24) + 'd ago';
  }

  function build() {
    backdrop = el('div', 'pl-backdrop cx-backdrop');
    backdrop.hidden = true;
    dialog = el('div', 'pl-modal cx-modal');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-labelledby', 'cx-title');
    dialog.setAttribute('aria-describedby', 'cx-desc');
    dialog.tabIndex = -1;

    var head = el('div', 'pl-head');
    var titleWrap = el('div', 'pl-titlewrap');
    els.badge = el('span', 'pl-badge', 'Concept');
    els.title = el('h2', 'pl-title');
    els.title.id = 'cx-title';
    titleWrap.appendChild(els.badge);
    titleWrap.appendChild(els.title);
    els.close = el('button', 'pl-x', '\u00d7');
    els.close.type = 'button';
    els.close.setAttribute('aria-label', 'Close concept details');
    els.close.addEventListener('click', close);
    head.appendChild(titleWrap);
    head.appendChild(els.close);
    dialog.appendChild(head);

    var body = el('div', 'pl-body');
    els.body = body;
    els.desc = el('p', 'pl-desc');
    els.desc.id = 'cx-desc';
    body.appendChild(els.desc);

    els.agentsSec = el('section', 'pl-sec');
    var ah = el('h3', 'pl-h', 'Agents on this concept');
    ah.id = 'cx-h-agents';
    els.agentsSec.setAttribute('aria-labelledby', 'cx-h-agents');
    els.agentsSec.appendChild(ah);
    els.agents = el('ul', 'cx-agents');
    els.agentsSec.appendChild(els.agents);
    body.appendChild(els.agentsSec);

    els.eventsSec = el('section', 'pl-sec');
    var eh = el('h3', 'pl-h', 'Recent activity');
    eh.id = 'cx-h-events';
    els.eventsSec.setAttribute('aria-labelledby', 'cx-h-events');
    els.eventsSec.appendChild(eh);
    els.events = el('ul', 'cx-events');
    els.eventsSec.appendChild(els.events);
    body.appendChild(els.eventsSec);

    dialog.appendChild(body);

    var foot = el('div', 'pl-foot');
    els.done = el('button', 'pl-btn pl-btn-primary', 'Done');
    els.done.type = 'button';
    els.done.addEventListener('click', close);
    foot.appendChild(els.done);
    dialog.appendChild(foot);

    backdrop.appendChild(dialog);
    backdrop.addEventListener('click', function (ev) { if (ev.target === backdrop) close(); });
    document.addEventListener('keydown', onKey);
    document.body.appendChild(backdrop);
  }

  function onKey(ev) {
    if (!state || backdrop.hidden) return;
    if (ev.key === 'Escape') { ev.preventDefault(); close(); return; }
    if (ev.key !== 'Tab') return;
    var focusable = dialog.querySelectorAll('a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])');
    if (!focusable.length) return;
    var first = focusable[0], last = focusable[focusable.length - 1];
    if (ev.shiftKey && document.activeElement === first) { ev.preventDefault(); last.focus(); }
    else if (!ev.shiftKey && document.activeElement === last) { ev.preventDefault(); first.focus(); }
  }

  function setInert(on) {
    inerted.forEach(function (n) { try { n.inert = false; } catch (e) { /* ignore */ } n.removeAttribute('aria-hidden'); });
    inerted = [];
    if (!on) return;
    Array.prototype.forEach.call(document.body.children, function (n) {
      if (n === backdrop) return;
      inerted.push(n);
      try { n.inert = true; } catch (e) { /* ignore */ }
      n.setAttribute('aria-hidden', 'true');
    });
  }

  function fill(bucket) {
    els.title.textContent = bucket.label || bucket.id || 'Concept';
    var agentN = (bucket.agents || []).length;
    var ops = bucket.count || (bucket.events || []).length;
    els.desc.textContent = ops + ' recent op' + (ops === 1 ? '' : 's') + ' \u00b7 ' + agentN + ' agent' + (agentN === 1 ? '' : 's');

    els.agents.textContent = '';
    (bucket.agents || []).forEach(function (a) {
      var li = el('li', 'cx-agent');
      var link = el('a', 'pl-link cx-agent-link', a.key);
      link.href = agentHref(a.key);
      li.appendChild(link);
      li.appendChild(el('span', 'cx-agent-count', String(a.count) + ' op' + (a.count === 1 ? '' : 's')));
      els.agents.appendChild(li);
    });
    els.agentsSec.hidden = !(bucket.agents && bucket.agents.length);

    els.events.textContent = '';
    (bucket.events || []).forEach(function (ev) {
      var li = el('li', 'cx-event');
      var btn = el('button', 'cx-event-btn');
      btn.type = 'button';
      btn.appendChild(el('span', 'cx-event-when', relTime(ev.ts)));
      btn.appendChild(el('span', 'cx-event-who', String(ev.agent || 'agent').toLowerCase()));
      btn.appendChild(el('span', 'cx-event-verb', ev.verb || ev.type || ''));
      var what = String(ev.target || ev.summary || '');
      btn.appendChild(el('span', 'cx-event-what', what.length > 72 ? what.slice(0, 71) + '\u2026' : what));
      btn.setAttribute('aria-label', (ev.agent || 'agent') + ' ' + (ev.verb || '') + ' ' + what);
      btn.addEventListener('click', function () {
        if (state && typeof state.onEvent === 'function') state.onEvent(ev);
        else if (window.OCPayload) window.OCPayload.open(ev, { opener: btn });
      });
      li.appendChild(btn);
      var href = docHref(ev);
      if (href) {
        var doc = el('a', 'pl-link cx-event-doc', 'Open doc');
        doc.href = href;
        li.appendChild(doc);
      }
      els.events.appendChild(li);
    });
    els.eventsSec.hidden = !(bucket.events && bucket.events.length);
  }

  function open(bucket, opts) {
    if (!backdrop) build();
    opts = opts || {};
    token += 1;
    state = { bucket: bucket, opener: opts.opener || null, onClose: opts.onClose || null, onEvent: opts.onEvent || null, token: token };
    fill(bucket || { label: 'Concept', agents: [], events: [], count: 0 });
    backdrop.hidden = false;
    document.documentElement.classList.add('pl-open');
    setInert(true);
    (els.close || dialog).focus();
  }

  function close() {
    if (!state || backdrop.hidden) return;
    var opener = state.opener;
    var onClose = state.onClose;
    state = null;
    backdrop.hidden = true;
    document.documentElement.classList.remove('pl-open');
    setInert(false);
    if (typeof onClose === 'function') onClose();
    if (opener && typeof opener.focus === 'function') {
      try { opener.focus(); } catch (e) { /* ignore */ }
    }
  }

  window.OCConceptModal = { open: open, close: close };
})();
