/* Payload details modal for the Swarm Reactor.
 * window.OCPayload.open(event, { opener, onClose }) shows what an event carried
 * to the Brain: agent, Brain path (linked), event type, time and a content
 * preview. The preview comes from /api/feed/payload, which redacts secrets on
 * the server. Accessible dialog: focus moves in and is trapped, Escape closes,
 * the rest of the page is inert, and focus returns to the opener on close.
 * All text is set with textContent. */
(function () {
  'use strict';

  var backdrop, dialog, els = {};
  var state = null;           // { ev, opener, onClose, token }
  var inerted = [];
  var token = 0;

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function docHref(ev) {
    if (window.OCFeed && window.OCFeed.docHref) return window.OCFeed.docHref(ev);
    return ev && ev.detail && /\.md$/i.test(ev.detail) ? '/brain?path=' + encodeURIComponent(ev.detail) : '';
  }
  function agentHref(name) { return '/agent?name=' + encodeURIComponent(String(name || '').toLowerCase()); }
  function absTime(ts) {
    var d = new Date(ts);
    if (isNaN(d.getTime())) return 'unknown';
    return d.toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' });
  }
  function relTime(ts) {
    var ms = Math.max(0, Date.now() - ts);
    if (ms < 5000) return 'just now';
    if (ms < 60000) return Math.floor(ms / 1000) + 's ago';
    var m = Math.floor(ms / 60000);
    if (m < 60) return m + 'm ago';
    var h = Math.floor(m / 60);
    return h < 24 ? h + 'h ago' : Math.floor(h / 24) + 'd ago';
  }
  function bytes(n) {
    if (n == null) return '';
    if (n < 1024) return n + ' B';
    return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB';
  }
  var TYPE_LABEL = {
    brain_write: 'Brain write', brain_read: 'Brain read', brain_search: 'Brain search', brain_list: 'Brain list',
    task_update: 'Task update', heartbeat: 'Check-in', alert: 'Alert',
  };
  var DIRECTION = {
    brain_write: 'Headed into the Brain', task_update: 'Headed into the Brain', heartbeat: 'Headed into the Brain', alert: 'Headed into the Brain',
    brain_read: 'Read out of the Brain', brain_search: 'A search of the Brain', brain_list: 'A listing of the Brain',
  };

  function build() {
    backdrop = el('div', 'pl-backdrop');
    backdrop.hidden = true;
    dialog = el('div', 'pl-modal');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-labelledby', 'pl-title');
    dialog.setAttribute('aria-describedby', 'pl-desc');
    dialog.tabIndex = -1;

    var head = el('div', 'pl-head');
    var titleWrap = el('div', 'pl-titlewrap');
    els.badge = el('span', 'pl-badge');
    els.title = el('h2', 'pl-title');
    els.title.id = 'pl-title';
    titleWrap.appendChild(els.badge);
    titleWrap.appendChild(els.title);
    els.close = el('button', 'pl-x', '\u00d7');
    els.close.type = 'button';
    els.close.setAttribute('aria-label', 'Close payload details');
    els.close.addEventListener('click', close);
    head.appendChild(titleWrap);
    head.appendChild(els.close);
    dialog.appendChild(head);

    var body = el('div', 'pl-body');
    els.body = body;

    els.desc = el('p', 'pl-desc');
    els.desc.id = 'pl-desc';
    body.appendChild(els.desc);

    els.meta = el('dl', 'pl-meta');
    body.appendChild(els.meta);

    els.status = el('p', 'pl-status');
    els.status.setAttribute('role', 'status');
    els.status.setAttribute('aria-live', 'polite');
    body.appendChild(els.status);

    els.deltaSec = el('section', 'pl-sec');
    els.deltaSec.hidden = true;
    var dh = el('h3', 'pl-h', 'What changed');
    dh.id = 'pl-h-delta';
    els.deltaSec.setAttribute('aria-labelledby', 'pl-h-delta');
    els.deltaSec.appendChild(dh);
    els.delta = el('pre', 'pl-pre');
    els.delta.tabIndex = 0;
    els.delta.setAttribute('aria-label', 'What changed, scrollable');
    els.deltaSec.appendChild(els.delta);
    body.appendChild(els.deltaSec);

    els.prevSec = el('section', 'pl-sec');
    els.prevSec.hidden = true;
    els.prevHead = el('h3', 'pl-h', 'Content preview');
    els.prevHead.id = 'pl-h-prev';
    els.prevSec.setAttribute('aria-labelledby', 'pl-h-prev');
    els.prevSec.appendChild(els.prevHead);
    els.prev = el('pre', 'pl-pre');
    els.prev.tabIndex = 0;
    els.prev.setAttribute('aria-label', 'Content preview, scrollable');
    els.prevSec.appendChild(els.prev);
    body.appendChild(els.prevSec);

    els.note = el('p', 'pl-note');
    body.appendChild(els.note);
    dialog.appendChild(body);

    var foot = el('div', 'pl-foot');
    els.open = el('a', 'pl-btn pl-btn-primary', 'Open document');
    els.agent = el('a', 'pl-btn', 'Agent page');
    els.resume = el('button', 'pl-btn', 'Resume');
    els.resume.type = 'button';
    els.resume.addEventListener('click', close);
    foot.appendChild(els.open);
    foot.appendChild(els.agent);
    foot.appendChild(els.resume);
    dialog.appendChild(foot);

    backdrop.appendChild(dialog);
    backdrop.addEventListener('mousedown', function (e) { if (e.target === backdrop) close(); });
    document.body.appendChild(backdrop);
    document.addEventListener('keydown', onKey, true);
  }

  function addMeta(label, valueNode) {
    var dt = el('dt', null, label);
    var dd = el('dd');
    if (typeof valueNode === 'string') dd.textContent = valueNode; else dd.appendChild(valueNode);
    els.meta.appendChild(dt);
    els.meta.appendChild(dd);
    return dd;
  }
  function link(href, text) {
    var a = el('a', 'pl-link', text);
    a.href = href;
    return a;
  }

  function fill(ev) {
    var type = ev.type || 'brain_write';
    els.badge.textContent = ev.verb || type;
    els.title.textContent = String(ev.target || ev.summary || 'Payload');
    els.desc.textContent = (DIRECTION[type] || 'Brain activity') + '. The reactor is paused while this is open. Closing it resumes.';
    els.meta.textContent = '';
    var who = link(agentHref(ev.agent), String(ev.agent || 'unknown'));
    addMeta('Agent', who);
    var typeText = TYPE_LABEL[type] || type;
    if (ev.action) typeText += ' \u00b7 ' + ev.action;
    addMeta('Event type', typeText);
    var tm = el('span');
    tm.appendChild(document.createTextNode(absTime(ev.ts)));
    tm.appendChild(el('span', 'pl-dim', ' (' + relTime(ev.ts) + ')'));
    addMeta('Time', tm);
    var href = docHref(ev);
    if (ev.detail) {
      addMeta('Brain path', href ? link(href, ev.detail) : String(ev.detail));
    } else {
      addMeta('Brain path', 'No document. This call did not name one.');
    }
    if (ev.version) addMeta('Version', 'v' + ev.version);
    if (ev.ok === false) addMeta('Result', 'Failed');
    els.size = null;
    els.deltaSec.hidden = true;
    els.prevSec.hidden = true;
    els.note.textContent = '';
    els.status.textContent = '';
    if (href) { els.open.href = href; els.open.hidden = false; } else { els.open.removeAttribute('href'); els.open.hidden = true; }
    els.agent.href = agentHref(ev.agent);
    if (!ev.agent) els.agent.hidden = true; else els.agent.hidden = false;
  }

  function applyPayload(p) {
    if (p.size != null) addMeta('Size', bytes(p.size));
    if (p.version && !els.meta.textContent.match(/Version/)) addMeta('Version', 'v' + p.version);
    var notes = [];
    if (p.note) {
      var nt = /[.!?]$/.test(p.note) ? p.note : p.note + '.';
      notes.push(String(p.id || '').charAt(0) === 'v' ? 'Change note: ' + nt : nt);
    }
    if (p.withheld) {
      els.status.textContent = '';
      notes.push(p.withheld);
    }
    if (p.delta && p.delta.text && p.kind !== 'created') {
      els.deltaSec.hidden = false;
      var label = p.kind === 'created' ? 'What was written' : p.kind === 'append' ? 'What was added' : 'What changed';
      els.deltaSec.firstChild.textContent = label;
      els.delta.textContent = p.delta.text + (p.delta.truncated ? '\n\u2026' : '');
    }
    if (p.preview && p.preview.text) {
      els.prevSec.hidden = false;
      els.prevHead.textContent = p.op === 'read' ? 'Document as it is now' : 'Content preview';
      els.prev.textContent = p.preview.text + (p.preview.truncated ? '\n\u2026' : '');
    }
    var red = (p.preview && p.preview.redactions) || (p.delta && p.delta.redactions) || 0;
    if (red) notes.push(red + (red === 1 ? ' value was' : ' values were') + ' redacted on the server because they looked like keys, tokens, passwords or cookies.');
    if (!p.preview && !p.delta && !p.withheld && !p.note) notes.push('There is no content to show for this event.');
    els.note.textContent = notes.join(' ');
    els.status.textContent = '';
  }

  function focusables() {
    return Array.prototype.filter.call(dialog.querySelectorAll('a[href], button, pre[tabindex], [tabindex="0"]'), function (n) {
      return !n.hidden && !n.closest('[hidden]') && n.offsetParent !== null;
    });
  }

  function onKey(e) {
    if (!state) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); return; }
    if (e.key !== 'Tab') return;
    var list = focusables();
    if (!list.length) { e.preventDefault(); dialog.focus(); return; }
    var first = list[0], last = list[list.length - 1];
    var active = document.activeElement;
    if (e.shiftKey && (active === first || active === dialog || !dialog.contains(active))) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && (active === last || !dialog.contains(active))) { e.preventDefault(); first.focus(); }
  }

  function setInert(on) {
    if (on) {
      inerted = [];
      Array.prototype.forEach.call(document.body.children, function (n) {
        if (n === backdrop || n.tagName === 'SCRIPT' || n.hasAttribute('inert')) return;
        n.setAttribute('inert', '');
        inerted.push(n);
      });
    } else {
      inerted.forEach(function (n) { n.removeAttribute('inert'); });
      inerted = [];
    }
  }

  function open(ev, opts) {
    if (!ev) return;
    opts = opts || {};
    if (!backdrop) build();
    if (state) close(true);
    state = { ev: ev, opener: opts.opener || document.activeElement, onClose: opts.onClose, token: ++token };
    fill(ev);
    backdrop.hidden = false;
    document.documentElement.classList.add('pl-open');
    setInert(true);
    dialog.focus();
    if (ev.id && /^[av]\d+$/.test(String(ev.id))) {
      var my = state.token;
      els.status.textContent = 'Loading the payload\u2026';
      fetch('/api/feed/payload?id=' + encodeURIComponent(ev.id), { credentials: 'same-origin', headers: { Accept: 'application/json' } })
        .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
        .then(function (p) { if (state && state.token === my) applyPayload(p); })
        .catch(function (err) {
          if (state && state.token === my) {
            els.status.textContent = '';
            els.note.textContent = 'The payload details could not be loaded (' + (err && err.message ? err.message : 'error') + '). The event details above are still correct.';
          }
        });
    } else {
      els.note.textContent = 'This event has no stored payload to preview.';
    }
  }

  function close(silent) {
    if (!state) return;
    var s = state;
    state = null;
    token++;
    backdrop.hidden = true;
    document.documentElement.classList.remove('pl-open');
    setInert(false);
    var back = s.opener && document.contains(s.opener) ? s.opener : null;
    if (back && typeof back.focus === 'function') { try { back.focus({ preventScroll: true }); } catch (e) { back.focus(); } }
    if (silent !== true && typeof s.onClose === 'function') s.onClose();
  }

  window.OCPayload = {
    open: open,
    close: function () { close(); },
    isOpen: function () { return !!state; },
    _els: function () { return { backdrop: backdrop, dialog: dialog }; },
  };
})();
