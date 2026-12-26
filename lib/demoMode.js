'use strict';
/**
 * Public demo mode (DEMO_MODE=true).
 *
 * Turns an OverClaw instance into a safe, read-only showcase:
 *   - Seeds a throwaway brain.db with the fictional "Harbor Supply Co." sample
 *     company (demo/harborSeed.js) on every process start. Nothing is read
 *     from or written to a real Brain.
 *   - Visitors browse as a built-in read-only viewer, so there is no login.
 *   - An allowlist lets through only GET/HEAD requests for pages and read APIs
 *     that are safe to show. Everything else is refused: all writes, /login
 *     and /auth POSTs, /mcp, /api/agent/*, and every route that shells out or
 *     probes the host (config, security scans, network detection, debug).
 *   - A visible "Demo data" banner is added to every page.
 *
 * Never enable this on an instance that holds real data.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const VISITOR = 'visitor';

// Exact paths a visitor may GET.
const ALLOW_EXACT = new Set([
  '/', '/swarm', '/agents', '/agent', '/activity', '/nodes',
  '/task-board', '/tasks/project', '/tasks/standing',
  '/brain', '/brain/doc', '/brain/history',
  '/vault/browse', '/vault/doc', '/vault/graph',
  '/settings/themes',
  '/healthz', '/manifest.webmanifest', '/favicon.ico',
  '/api/instance', '/api/instance-nodes', '/api/heartbeat-history',
  '/api/swarm/summary', '/api/swarm/taskboard', '/api/swarm/heartbeats', '/api/swarm/cadence', '/api/swarm/flag-ledger',
  '/api/feed', '/api/feed/range', '/api/feed/payload',
  '/api/vault/graph', '/api/vault/task-board', '/api/vault/agents', '/api/vault/task',
  '/api/brain/stats', '/api/brain/doc', '/api/brain/list', '/api/brain/tree',
  '/api/brain/search', '/api/brain/history', '/api/brain/version', '/api/brain/graph',
  '/api/themes', '/api/themes/active',
]);
const ALLOW_PATTERN = [
  /^\/api\/themes\/[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/,
];

function isAllowed(method, p) {
  if (method !== 'GET' && method !== 'HEAD') return false;
  const clean = p.length > 1 ? p.replace(/\/+$/, '') : p;
  return ALLOW_EXACT.has(clean) || ALLOW_PATTERN.some(re => re.test(clean));
}

function isDemo() {
  return process.env.DEMO_MODE === 'true';
}

/**
 * Point the process at demo-only state before anything else loads. Runs first
 * in index.js, so no real config, database, token or vault can be picked up.
 */
function prepareEnv() {
  // Heartbeat file names carry a bare local time. Pin the server to UTC so they
  // mean the same thing everywhere (Vercel already runs in UTC).
  process.env.TZ = 'UTC';
  const tmp = process.env.DEMO_TMP_DIR || os.tmpdir();
  process.env.OVERCLAW_INSTANCE_CONFIG = path.join(ROOT, 'demo', 'instance.json');
  process.env.BRAIN_DB_PATH = path.join(tmp, 'overclaw-demo-brain.db');
  process.env.VAULT_PATH = path.join(tmp, 'overclaw-demo-no-vault');
  // Nothing may authenticate: a random per-process key nobody knows keeps
  // /mcp and the agent API closed even if a route allowlist ever slipped.
  process.env.MCP_API_KEY = crypto.randomBytes(32).toString('hex');
  for (const k of [
    'OPENCLAW_API_TOKEN', 'OPENCLAW_GATEWAY_URL',
    'OVERCLAW_ADMIN_USER', 'OVERCLAW_ADMIN_PASS',
    'OVERCLAW_VIEWER_USER', 'OVERCLAW_VIEWER_PASSWORD_HASH', 'OVERCLAW_VIEWER_PASSWORD_HASH_FILE',
    'OVERCLAW_ARCHIVE_CONFIG',
  ]) delete process.env[k];
  // Rebuild the sample database fresh for this process.
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(process.env.BRAIN_DB_PATH + suffix); } catch {}
  }
  const BrainStore = require('./BrainStore');
  const store = new BrainStore(process.env.BRAIN_DB_PATH);
  require('../demo/harborSeed').seed(store, Date.now());
  store.close();
}

const BANNER_CSS = '#oc-demo-banner{position:sticky;top:0;z-index:99999;display:flex;flex-wrap:wrap;gap:6px 14px;'
  + 'align-items:center;justify-content:center;padding:6px 12px;background:#f5c542;color:#1a1400;'
  + 'font:600 13px/1.35 system-ui,sans-serif;text-align:center}'
  + '#oc-demo-banner a{color:#1a1400;text-decoration:underline}';
const BANNER_HTML = '<style>' + BANNER_CSS + '</style><div id="oc-demo-banner" role="note">'
  + '<span>Demo data: Harbor Supply Co. is a fictional company. Everything here is sample content, read-only.</span>'
  + '<span><a href="https://github.com/jhurff/overclaw" target="_blank" rel="noopener">OverClaw on GitHub</a></span></div>';

const NAIVE_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
/**
 * Heartbeat dates come from file names and have no zone, so a browser reads
 * them in the visitor's own timezone. Mark them UTC (server is pinned to UTC)
 * so "5m ago" is right for every visitor.
 */
function utcify(v) {
  if (Array.isArray(v)) return v.map(utcify);
  if (v && typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v)) {
      const x = v[k];
      out[k] = (k === 'date' && typeof x === 'string' && NAIVE_DATE.test(x)) ? x + 'Z' : utcify(x);
    }
    return out;
  }
  return v;
}

/** Add the banner to HTML responses (before the first element in <body>). */
function bannerMiddleware(req, res, next) {
  const send = res.send.bind(res);
  res.send = function (body) {
    try {
      const type = String(res.get('Content-Type') || '');
      if (typeof body === 'string' && (!type || type.includes('text/html')) && /<body[^>]*>/i.test(body)) {
        body = body.replace(/<body[^>]*>/i, m => m + BANNER_HTML);
      }
    } catch {}
    return send(body);
  };
  next();
}

/**
 * Mount the demo gate. Must run before the login gate (auth.gate).
 * @param {import('express').Express} app
 * @param {{ brainStore: object }} opts
 */
function attach(app, { brainStore }) {
  if (!brainStore) throw new Error('demo mode needs the demo brain.db');
  const bcrypt = require('bcrypt');

  // A read-only viewer that every visitor shares. The password is random and
  // never leaves this process; the session token is injected server-side.
  const userId = 'viewer-' + crypto.randomBytes(4).toString('hex');
  brainStore.createUser({
    id: userId,
    username: VISITOR,
    passwordHash: bcrypt.hashSync(crypto.randomBytes(24).toString('hex'), 4),
    role: 'viewer',
  });
  const token = crypto.randomBytes(32).toString('hex');
  brainStore.createSession({ token, userId, ip: null, ttlMs: 400 * 24 * 60 * 60 * 1000 });

  // Visitor reads must not pollute the sample activity feed.
  const logActivity = brainStore.logActivity.bind(brainStore);
  brainStore.logActivity = (agent, ...rest) => (String(agent) === VISITOR ? undefined : logActivity(agent, ...rest));

  const seed = require('../demo/harborSeed');
  let lastRefresh = Date.now();
  const REFRESH_MS = 5 * 60 * 1000;

  app.use((req, res, next) => {
    res.locals.demoMode = true;
    const json = res.json.bind(res);
    res.json = body => json(utcify(body));
    res.set('X-Robots-Tag', 'noindex');
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Referrer-Policy', 'no-referrer');

    // No sign-in here, and /logout would end the shared viewer session.
    if (req.method === 'GET' && ['/login', '/logout', '/brain/login'].includes(req.path)) {
      return res.redirect(302, '/swarm');
    }

    if (!isAllowed(req.method, req.path)) {
      const write = req.method !== 'GET' && req.method !== 'HEAD';
      const status = write ? 403 : 404;
      const msg = write ? 'This is a read-only demo.' : 'Not available in the public demo.';
      if (String(req.headers.accept || '').includes('text/html')) {
        return res.status(status).type('html').send(
          '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">'
          + '<title>OverClaw demo</title></head><body style="font-family:system-ui,sans-serif;max-width:36rem;margin:12vh auto;padding:0 16px;line-height:1.5">'
          + BANNER_HTML + '<h1 style="font-size:1.3rem">' + msg + '</h1>'
          + '<p><a href="/swarm">Back to the Swarm overview</a></p></body></html>');
      }
      return res.status(status).json({ error: msg, demo: true });
    }

    // Keep the sample swarm looking alive: add fresh check-ins as time passes.
    const now = Date.now();
    if (now - lastRefresh > REFRESH_MS) {
      lastRefresh = now;
      try { seed.refresh(brainStore, now); } catch (err) { console.warn('demo refresh failed: ' + err.message); }
    }

    // Everyone browses as the read-only viewer; ignore any client credentials.
    req.headers.cookie = 'brain_session=' + token;
    delete req.headers.authorization;
    delete req.headers['x-api-key'];
    next();
  });
  app.use(bannerMiddleware);
}

module.exports = { isDemo, prepareEnv, attach, isAllowed, VISITOR };
