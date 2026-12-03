'use strict';

/**
 * Map an attribution string to the swarm registry key (lowercase, no title).
 *
 * If a profile title is sent as X-Agent-Name (for example "Name · Title"), the feed, roster and filters would otherwise treat it as a different agent. "Name · Title", "name · title", a bullet, or a
 * middle-dot that was misread as Latin-1 (â· / Â·) all collapse to the bare
 * name. Plain names are only lowercased.
 */
function canonicalAgent(raw) {
  let s = String(raw == null ? '' : raw).trim();
  if (!s) return 'unknown';
  s = s.replace(/\s*(?:\u00b7|\u2022|\u2013|\u2014|\u2010|â·|Â·)\s+\S[\s\S]*$/, '');
  s = s.toLowerCase().trim();
  return s || 'unknown';
}

/** Feed / roster key. Same rules as canonicalAgent. */
function agentKey(raw) {
  return canonicalAgent(raw);
}

module.exports = { canonicalAgent, agentKey };
