'use strict';

/**
 * Audit trail and write guard for the saved site default theme.
 *
 * The saved default decides what every signed-out visitor and every new
 * browser sees. It is changed by POST /api/themes/active, POST
 * /api/themes/reset, or deleting the active user pack (which falls back to
 * Matrix). Those routes are admin-only and every attempt is recorded: who
 * (login name and role, or the API key), from where, what the default was and
 * what it became. The record is an append-only JSON Lines file next to the
 * settings file, and each line is also printed to the service log.
 */

const fs = require('fs');
const path = require('path');

const MAX_BYTES = 1024 * 1024;
const FILE_NAME = 'theme-audit.jsonl';

function clip(v, n) {
  return String(v == null ? '' : v).replace(/[\r\n\t]+/g, ' ').slice(0, n);
}

function isLoopback(addr) {
  const a = String(addr || '');
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

/** Who is making this request. Never includes cookies, keys, or headers other than a few safe ones. */
function actorFromRequest(req) {
  const user = req && req.authUser;
  const remote = req && req.socket && req.socket.remoteAddress;
  const actor = {
    via: (req && req.authVia) || 'none',
    user: user ? clip(user.username, 64) : (req && req.authVia === 'bearer' ? 'api-key' : 'anonymous'),
    role: user ? clip(user.role, 32) : (req && req.authVia === 'bearer' ? 'agent' : 'none'),
    ip: clip(remote, 64),
  };
  // Behind Tailscale Serve every request arrives from loopback; keep the original client address.
  const xff = req && req.headers && req.headers['x-forwarded-for'];
  if (xff && isLoopback(remote)) actor.forwardedFor = clip(String(xff).split(',')[0].trim(), 64);
  const tsUser = req && req.headers && req.headers['tailscale-user-login'];
  if (tsUser && isLoopback(remote)) actor.tailscaleUser = clip(tsUser, 100);
  const ua = req && req.headers && req.headers['user-agent'];
  if (ua) actor.userAgent = clip(ua, 120);
  return actor;
}

function createThemeAudit({ file, logger = console, now = () => Date.now() } = {}) {
  function record(entry) {
    const line = { at: new Date(now()).toISOString(), ...entry };
    const text = JSON.stringify(line);
    try { logger.log('theme-audit ' + text); } catch { /* logging must never block a write */ }
    if (!file) return line;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      try {
        if (fs.statSync(file).size > MAX_BYTES) fs.renameSync(file, file + '.1');
      } catch { /* no file yet */ }
      fs.appendFileSync(file, text + '\n', { mode: 0o600 });
    } catch (err) {
      try { logger.warn('theme-audit: could not write ' + file + ': ' + err.message); } catch { /* ignore */ }
    }
    return line;
  }

  function tail(n = 50) {
    if (!file) return [];
    let raw = '';
    try { raw = fs.readFileSync(file, 'utf8'); } catch { return []; }
    const out = [];
    for (const l of raw.split('\n')) {
      if (!l.trim()) continue;
      try { out.push(JSON.parse(l)); } catch { /* skip a torn line */ }
    }
    return out.slice(-Math.max(1, Math.min(200, n)));
  }

  return { record, tail, file };
}

function auditFileFor(settingsPath) {
  return path.join(path.dirname(settingsPath), FILE_NAME);
}

module.exports = { createThemeAudit, actorFromRequest, auditFileFor, FILE_NAME };
