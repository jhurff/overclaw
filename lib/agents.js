'use strict';

/**
 * Map an attribution string to the swarm registry key (lowercase, no title).
 *
 * If a profile title is sent as X-Agent-Name (for example "Name · Title"), the
 * feed, roster and filters would otherwise treat it as a different agent.
 * "Name · Title", a bullet, or a middle-dot that was misread as Latin-1
 * (â· / Â·) all collapse to the bare name. Plain names are only lowercased.
 */
const TITLE_SEPS = ['\u00b7', '\u2022', '\u2013', '\u2014', '\u2010', 'â·', 'Â·'];

// Host jobs and other non-agent writers. They show in the activity feed under
// their own key, but they are not swarm agents: no roster card, no silence
// alert, and no reactor ring node.
const SYSTEM_SOURCES = new Set(['mbp-health']);

function isSystemSource(name) {
  return SYSTEM_SOURCES.has(canonicalAgent(name));
}

function foldName(s) {
  return String(s || '').toLowerCase().replace(/[-_]/g, ' ');
}

function isSharedHost(mach, type) {
  return foldName(mach + ' ' + type).includes('grok bot');
}

/**
 * Registry tables expose the heartbeat folder in a `heartbeats` (or `heartbeat`)
 * cell such as `Heartbeats/Grok-Bot/Name/`. That path is the series key.
 * Returns null when the cell is empty or is not a simple folder path.
 */
function parseHeartbeatFolder(raw) {
  let s = String(raw == null ? '' : raw).trim();
  if (!s || s.length > 200) return null;
  const wrap = ['`', "'", '"', '*'];
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < wrap.length; i++) {
      const ch = wrap[i];
      if (s.length >= 2 && s.startsWith(ch) && s.endsWith(ch)) {
        s = s.slice(1, -1).trim();
        changed = true;
      }
    }
  }
  s = s.replace(/\\/g, '/');
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 32 || c === 9 || c === 10 || c === 13 || c === 44 || c === 59) {
      s = s.slice(0, i);
      break;
    }
  }
  while (s.endsWith('/')) s = s.slice(0, -1);
  const lower = s.toLowerCase();
  const prefixes = ['08 - qa-and-monitoring/heartbeats/', 'heartbeats/'];
  for (let i = 0; i < prefixes.length; i++) {
    if (lower.startsWith(prefixes[i])) {
      s = s.slice(prefixes[i].length);
      break;
    }
  }
  while (s.startsWith('/')) s = s.slice(1);
  if (!s || s.length > 120) return null;
  const compact = s.toLowerCase();
  if (compact === 'n/a' || compact === 'na' || compact === 'none' || compact === '-') return null;
  const parts = s.split('/');
  for (let p = 0; p < parts.length; p++) {
    const part = parts[p];
    if (!part) return null;
    for (let i = 0; i < part.length; i++) {
      const c = part.charCodeAt(i);
      const ok = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 45 || c === 46 || c === 95;
      if (!ok) return null;
    }
  }
  return s;
}

function hostMachine(reg) {
  return String((reg && (reg.machine || reg.platform || reg.host)) || '');
}

function canonicalAgent(raw) {
  let s = String(raw == null ? '' : raw).trim();
  if (!s) return 'unknown';
  if (s.length > 200) s = s.slice(0, 200);
  let cut = -1;
  for (let i = 0; i < TITLE_SEPS.length; i++) {
    const at = s.indexOf(TITLE_SEPS[i]);
    if (at !== -1 && (cut === -1 || at < cut)) cut = at;
  }
  if (cut !== -1) s = s.slice(0, cut).trim();
  s = s.toLowerCase();
  return s || 'unknown';
}

/** Feed / roster key. Same rules as canonicalAgent. */
function agentKey(raw) {
  return canonicalAgent(raw);
}

function ruleMatches(rule, nickLc, mach, type) {
  const m = (rule && rule.match) || {};
  if (m.requireNickname && nickLc !== String(m.requireNickname).toLowerCase()) return false;
  const checks = [];
  if (Array.isArray(m.nicknameIn)) checks.push(m.nicknameIn.map(s => String(s).toLowerCase()).includes(nickLc));
  if (Array.isArray(m.machineIncludes)) checks.push(m.machineIncludes.some(s => foldName(mach).includes(foldName(s))));
  if (Array.isArray(m.typeIncludes)) checks.push(m.typeIncludes.some(s => foldName(type).includes(foldName(s))));
  if (m.nickname) checks.push(nickLc === String(m.nickname).toLowerCase());
  if (!checks.length) return !!m.requireNickname;
  return rule.requireAll ? checks.every(Boolean) : checks.some(Boolean);
}

/**
 * Heartbeat folder keys for a registry row.
 *
 * Shared-host rules that list a catch-all folder for every agent on that
 * platform (no requireNickname) are treated as a stale default: the key is
 * the platform folder plus this row's nickname, so each agent has its own
 * series. Nickname-specific rules still win.
 */
function deriveHeartbeatKeys(reg, rules) {
  const fromCol = parseHeartbeatFolder(reg && (reg.heartbeats || reg.heartbeat));
  if (fromCol) return [fromCol];

  const nick = String((reg && (reg.nickname || reg.agent)) || '').trim();
  const nickLc = canonicalAgent(nick);
  const mach = hostMachine(reg).toLowerCase();
  const type = String((reg && reg.type) || '').toLowerCase();
  const shared = isSharedHost(mach, type);
  const ownKey = shared ? ('Grok-Bot/' + (nick || 'unknown')) : (nick || 'unknown');

  for (const rule of rules || []) {
    if (!ruleMatches(rule, nickLc, mach, type)) continue;
    const keys = Array.isArray(rule.keys) ? rule.keys.filter(Boolean) : [];
    if (!keys.length) continue;
    const pinned = String((rule.match && rule.match.requireNickname) || '').toLowerCase();
    if (!pinned && keys.some(k => /^Grok-Bot(\/|$)/i.test(k))) return [ownKey];
    return keys;
  }

  return [ownKey];
}

function isActiveStatus(status) {
  return String(status || '').toLowerCase().includes('active');
}

/**
 * Per-agent check-in counts over the last `days` calendar days.
 * Returns { [registryNickname]: { days, counts, keys } }. Inactive rows are omitted.
 */
function buildHeartbeatHistory(registry, heartbeats, { days = 7, rules = [], now = new Date() } = {}) {
  const n = Math.min(Math.max(parseInt(days, 10) || 7, 1), 30);
  const dayList = [];
  const start = new Date(now);
  start.setHours(12, 0, 0, 0); // noon avoids DST edge when stepping days
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(start);
    d.setDate(start.getDate() - i);
    dayList.push(d.toISOString().slice(0, 10));
  }

  const history = {};
  for (const reg of registry || []) {
    if (!isActiveStatus(reg.status)) continue;
    const name = String(reg.nickname || reg.agent || '').trim();
    if (!name) continue;
    const keys = deriveHeartbeatKeys(reg, rules);
    const keySet = new Set(keys);
    const agentHBs = (heartbeats || []).filter(hb => {
      const key = hb.subAgent ? `${hb.machine}/${hb.subAgent}` : hb.machine;
      return keySet.has(key);
    });
    const counts = dayList.map(day =>
      agentHBs.filter(hb => hb.date && String(hb.date).startsWith(day)).length
    );
    history[name] = { days: dayList, counts, keys };
  }
  return history;
}

module.exports = { canonicalAgent, agentKey, deriveHeartbeatKeys, buildHeartbeatHistory, isActiveStatus, parseHeartbeatFolder, SYSTEM_SOURCES, isSystemSource };
