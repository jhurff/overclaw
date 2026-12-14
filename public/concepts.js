/* Byte-sized work concepts for the Swarm Reactor concept mode.
 * Loaded in the browser as window.OCConcepts, and required from Node as
 * lib/concepts.js (a re-export of this file). Groups feed events by what is
 * being worked on (OverClaw, BoatJobBoard, …) instead of who is working. */
(function (root, factory) {
  var exp = factory();
  if (typeof module === 'object' && module.exports) module.exports = exp;
  if (typeof root === 'object') root.OCConcepts = exp;
})(typeof window !== 'undefined' ? window : typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var OTHER = { id: 'other', label: 'Other work' };
  var CHECKINS = { id: 'check-ins', label: 'Agent check-ins' };
  var COORD = { id: 'coordination', label: 'Task coordination' };

  // First match wins. Keep labels short ("improvements" is implied by the view).
  var RULES = [
    { id: 'overclaw', label: 'OverClaw', re: /\boverclaw\b|\bcadence\b|swarm.?reactor|brain.?archive|mcp.?server|h2fclanker2/i },
    { id: 'boatjobboard', label: 'BoatJobBoard', re: /\bblue.?job.?board\b|\bboat.?job.?board\b|\bbjb\b|boatjobboard\.com|bluejobboard/i },
    { id: 'brightmove', label: 'BrightMove', re: /\bbright.?move\b|\baeo\b|brightmove/i },
    { id: 'here2fish', label: 'Here2Fish', re: /\bhere.?2.?fish\b|\bh2f\b(?![a-z])|here2fish|ft.?marine/i },
    { id: 'wizdom', label: 'Wizdom', re: /\bwizdom\b/i },
    { id: 'security', label: 'Security', re: /\bsecurity\b|\bssrf\b|\bcodeql\b|webhook|turnstile|auth\b/i },
    { id: 'seo', label: 'SEO & content', re: /\bseo\b|\bgeo\b|llms\.txt|structured.?data|indexing|ahrefs/i },
    { id: 'infra', label: 'Infra & deploy', re: /\bdeploy\b|\bcloud.?run\b|\bgcp\b|\bci\b|\bgithub.?actions\b|cache.?cleanup|node.?heap|oom\b/i },
    { id: 'research', label: 'Research', re: /05\s*-\s*research|\bresearch\b/i },
  ];

  var PROJECT_ALIASES = {
    bluejobboard: 'boatjobboard', boatjobboard: 'boatjobboard', bjb: 'boatjobboard',
    brightmove: 'brightmove', aeo: 'brightmove',
    here2fish: 'here2fish', h2f: 'here2fish',
    overclaw: 'overclaw', wizdom: 'wizdom',
  };

  function slug(s) {
    return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
  }

  function titleCase(s) {
    return String(s || '')
      .replace(/[-_]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/\b([a-z])/g, function (m) { return m.toUpperCase(); });
  }

  function projectFromPath(detail) {
    var m = String(detail || '').match(/02\s*-\s*Projects\/([^/]+)/i);
    if (!m) return null;
    var raw = m[1].replace(/\.md$/i, '').trim();
    var key = slug(raw).replace(/-/g, '');
    var alias = PROJECT_ALIASES[key] || PROJECT_ALIASES[slug(raw)];
    if (alias) {
      for (var i = 0; i < RULES.length; i++) if (RULES[i].id === alias) return { id: RULES[i].id, label: RULES[i].label };
    }
    var id = 'project-' + (slug(raw) || 'misc');
    return { id: id, label: titleCase(raw) || 'Project' };
  }

  function haystack(ev) {
    return [ev && ev.detail, ev && ev.target, ev && ev.summary, ev && ev.action]
      .map(function (x) { return x == null ? '' : String(x); })
      .join('\n');
  }

  /** Map one feed event to a concept { id, label }. Always returns a concept. */
  function forEvent(ev) {
    if (!ev || typeof ev !== 'object') return OTHER;
    if (ev.concept && ev.conceptLabel) return { id: String(ev.concept), label: String(ev.conceptLabel) };

    var detail = String(ev.detail || '');
    if (ev.type === 'heartbeat' || /^08\s*-\s*QA-and-Monitoring\/Heartbeats\//i.test(detail)) {
      // Job names often carry the concept (overclaw-cadence-merge, bjb-…).
      var jobHit = matchRules(haystack(ev));
      if (jobHit && jobHit.id !== 'other') return jobHit;
      return CHECKINS;
    }
    if (ev.type === 'alert') {
      var alertHit = matchRules(haystack(ev));
      return alertHit || CHECKINS;
    }

    var fromProject = projectFromPath(detail);
    if (fromProject) return fromProject;

    if (/^03\s*-\s*Agents\/Coordination\/Task Board\.md$/i.test(detail)) return COORD;
    if (/^03\s*-\s*Agents\/Coordination\/Tasks\//i.test(detail) || ev.type === 'task_update') {
      var taskHit = matchRules(haystack(ev));
      if (taskHit) return taskHit;
      return COORD;
    }

    var hit = matchRules(haystack(ev));
    return hit || OTHER;
  }

  function matchRules(text) {
    var s = String(text || '');
    if (!s) return null;
    for (var i = 0; i < RULES.length; i++) {
      if (RULES[i].re.test(s)) return { id: RULES[i].id, label: RULES[i].label };
    }
    return null;
  }

  /** Stamp concept / conceptLabel onto the event (mutates and returns it). */
  function stamp(ev) {
    if (!ev || typeof ev !== 'object') return ev;
    var c = forEvent(ev);
    ev.concept = c.id;
    ev.conceptLabel = c.label;
    return ev;
  }

  /**
   * Group events into concept buckets, newest activity first.
   * Each bucket: { id, label, count, agents: [{key, count}], events: [...] }
   */
  function group(events, opts) {
    var limit = (opts && opts.perConcept) || 40;
    var map = Object.create(null);
    var list = Array.isArray(events) ? events : [];
    for (var i = 0; i < list.length; i++) {
      var ev = list[i];
      if (!ev) continue;
      var c = forEvent(ev);
      var bag = map[c.id];
      if (!bag) {
        bag = map[c.id] = { id: c.id, label: c.label, count: 0, agentCounts: Object.create(null), events: [], lastTs: 0 };
      }
      bag.count += 1;
      bag.lastTs = Math.max(bag.lastTs, Number(ev.ts) || 0);
      if (ev.agent && !ev.system) {
        var a = String(ev.agent).toLowerCase();
        bag.agentCounts[a] = (bag.agentCounts[a] || 0) + 1;
      }
      if (bag.events.length < limit) bag.events.push(ev);
    }
    var out = Object.keys(map).map(function (id) {
      var b = map[id];
      var agents = Object.keys(b.agentCounts)
        .map(function (k) { return { key: k, count: b.agentCounts[k] }; })
        .sort(function (x, y) { return y.count - x.count || (x.key < y.key ? -1 : 1); });
      return { id: b.id, label: b.label, count: b.count, lastTs: b.lastTs, agents: agents, events: b.events };
    });
    out.sort(function (a, b) { return b.count - a.count || b.lastTs - a.lastTs || (a.label < b.label ? -1 : 1); });
    return out;
  }

  return {
    OTHER: OTHER,
    CHECKINS: CHECKINS,
    COORD: COORD,
    RULES: RULES,
    forEvent: forEvent,
    stamp: stamp,
    group: group,
    projectFromPath: projectFromPath,
  };
});
