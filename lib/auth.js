'use strict';
/**
 * Session login gate for the whole dashboard.
 *
 * Humans sign in at /login (users table in brain.db, bcrypt hashes, the
 * brain_session cookie). Agents keep their existing mechanism: a bearer key
 * (MCP_API_KEY) on the Brain REST API, MCP, and the agent REST API.
 *
 * Fail closed: when no user exists, every gated route stays locked and the
 * login page explains how to set the admin password on the host.
 */
const crypto = require('crypto');
const fs = require('fs');

const SESSION_COOKIE = 'brain_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

// Always reachable without a session.
const PUBLIC_EXACT = new Set([
  '/login', '/logout', '/brain/login', '/auth/login', '/auth/logout',
  '/status', '/healthz', '/api/version', '/manifest.webmanifest', '/favicon.ico',
]);
// Public GET only (theme chrome the login page needs; no swarm data).
const PUBLIC_GET = new Set(['/api/themes/active']);

// Routes that keep their own existing auth (bearer key, or bearer-or-session).
const SELF_AUTH_PREFIXES = ['/mcp/', '/api/agent/', '/api/brain/'];
const SELF_AUTH_EXACT = new Set(['/mcp', '/api/alerts/close-by-job']);

// Agent write paths that were open before the login gate and may be called by
// agents without a key. Kept open so the swarm does not break; see README.
const LEGACY_AGENT_ROUTES = [
  { method: 'POST', re: /^\/api\/gap\/record$/ },
  { method: 'POST', re: /^\/api\/vault\/task$/ },
  { method: 'POST', re: /^\/api\/vault\/task-board\/(assign|escalate|return-to-inbox)$/ },
  { method: 'GET', re: /^\/api\/vault\/notifications\/[^/]+$/ },
];

function parseCookies(str) {
  const out = {};
  for (const part of String(str || '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (!k) continue;
    try { out[k.trim()] = decodeURIComponent(v.join('=')); } catch { out[k.trim()] = v.join('='); }
  }
  return out;
}

// Pages a login may return to. Anything else lands on /swarm.
const NEXT_PAGES = [
  '/swarm', '/activity', '/task-board', '/tasks/project', '/tasks/standing', '/agents', '/tools',
  '/nodes', '/scheduled-tasks', '/logs', '/debug', '/docs', '/config', '/sessions', '/security',
  '/gap-atlas', '/resolve', '/brain', '/brain/history', '/vault/graph', '/settings/themes',
  '/settings/agent-pings', '/version', '/releases', '/agent', '/lineage', '/security/vault',
];
const NEXT_BASE = 'http://overclaw.invalid';

// Theme pack ids: lowercase letters, digits, and dashes, 1-40 chars.
const THEME_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

/** A known pack id, or '' if the value is missing, malformed, or unknown. */
function sanitizeThemeId(raw, isKnownTheme) {
  const id = String(raw || '').trim().toLowerCase();
  if (!THEME_ID_RE.test(id)) return '';
  if (typeof isKnownTheme === 'function' && !isKnownTheme(id)) return '';
  return id;
}

function themeFromSearch(searchParams, isKnownTheme) {
  if (!searchParams || !searchParams.has('theme')) return '';
  return sanitizeThemeId(searchParams.get('theme'), isKnownTheme);
}

/** Drop a bad theme query param; keep or set a valid one. */
function applyThemeParam(page, searchParams, theme, isKnownTheme) {
  const params = new URLSearchParams(searchParams);
  const existing = themeFromSearch(params, isKnownTheme);
  if (params.has('theme')) params.delete('theme');
  const id = sanitizeThemeId(theme, isKnownTheme) || existing;
  if (id) params.set('theme', id);
  const qs = params.toString();
  return qs ? `${page}?${qs}` : page;
}

/** Same-site return path: a known page plus its query string. */
function safeNext(raw, isKnownTheme) {
  const s = String(raw || '').slice(0, 2000);
  if (!s.startsWith('/') || s.startsWith('//') || /[\\\r\n]/.test(s)) return '/swarm';
  let u;
  try { u = new URL(s, NEXT_BASE); } catch { return '/swarm'; }
  if (u.origin !== NEXT_BASE) return '/swarm';
  const page = NEXT_PAGES.find(p => p === u.pathname);
  if (!page) return '/swarm';
  return applyThemeParam(page, u.searchParams, '', isKnownTheme);
}

/**
 * Login interstitial URL. Preserves a valid ?theme= from the requested page
 * (or a top-level theme query) so the login screen can preview the same pack.
 * Unknown or unsafe theme ids are dropped. next stays same-site.
 */
function loginPath(nextRaw, queryTheme, extra, isKnownTheme) {
  const next = safeNext(nextRaw, isKnownTheme);
  let theme = sanitizeThemeId(queryTheme, isKnownTheme);
  if (!theme) {
    try { theme = themeFromSearch(new URL(next, NEXT_BASE).searchParams, isKnownTheme); }
    catch { theme = ''; }
  }
  const withTheme = applyThemeParam(
    new URL(next, NEXT_BASE).pathname,
    new URL(next, NEXT_BASE).searchParams,
    theme,
    isKnownTheme,
  );
  const q = new URLSearchParams();
  q.set('next', withTheme);
  if (theme) q.set('theme', theme);
  if (extra && extra.error != null && extra.error !== undefined) {
    q.set('error', String(extra.error).slice(0, 200));
  }
  return '/login?' + q.toString();
}

function isHttps(req) {
  if (req.secure) return true;
  const xf = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return xf === 'https' && isLoopback(req.socket && req.socket.remoteAddress);
}

function isLoopback(addr) {
  const a = String(addr || '');
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

function sessionCookie(req, token, maxAgeSec) {
  const parts = [`${SESSION_COOKIE}=${token}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAgeSec}`];
  if (isHttps(req)) parts.push('Secure');
  return parts.join('; ');
}

function classify(req) {
  const p = req.path;
  if (PUBLIC_EXACT.has(p)) return 'public';
  if (req.method === 'GET' && PUBLIC_GET.has(p)) return 'public';
  if (req.method === 'GET' && /^\/api\/themes\/[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/.test(p)) return 'public';
  if (req.method === 'OPTIONS' && (p === '/mcp' || p.startsWith('/mcp/'))) return 'self';
  if (SELF_AUTH_EXACT.has(p) || SELF_AUTH_PREFIXES.some(x => p.startsWith(x))) return 'self';
  if (LEGACY_AGENT_ROUTES.some(r => r.method === req.method && r.re.test(p))) return 'legacy';
  return 'gated';
}

/** Fixed-window limiter for failed logins, keyed by IP and by username. */
class LoginLimiter {
  constructor({ max = 8, windowMs = 15 * 60 * 1000, now = () => Date.now() } = {}) {
    this.max = max; this.windowMs = windowMs; this.now = now; this.hits = new Map();
  }
  _get(key) {
    const t = this.now();
    let h = this.hits.get(key);
    if (!h || t - h.start >= this.windowMs) { h = { start: t, count: 0 }; this.hits.set(key, h); }
    return h;
  }
  retryAfterSec(keys) {
    let worst = 0;
    for (const k of keys) {
      const h = this._get(k);
      if (h.count >= this.max) worst = Math.max(worst, Math.ceil((h.start + this.windowMs - this.now()) / 1000));
    }
    return worst;
  }
  fail(keys) { for (const k of keys) this._get(k).count += 1; }
  reset(keys) { for (const k of keys) this.hits.delete(k); }
  sweep() {
    const t = this.now();
    for (const [k, h] of this.hits) if (t - h.start >= this.windowMs) this.hits.delete(k);
  }
}


const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const BCRYPT_RE = /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/;
const USERNAME_RE = /^[A-Za-z0-9._@-]{2,64}$/;

function isWriteMethod(method) {
  return WRITE_METHODS.has(String(method || '').toUpperCase());
}

/** Admins and editors may change data. Viewers, and any other role, may not. */
function canWrite(role) {
  return role === 'admin' || role === 'editor';
}

function isBcryptHash(value) {
  return BCRYPT_RE.test(String(value || '').trim());
}

function parseHashText(raw) {
  const lines = String(raw || '').replace(/^\uFEFF/, '').split(/\r?\n/);
  const line = lines.map((l) => l.trim()).find((l) => l && !l.startsWith('#')) || '';
  const m = line.match(/^(?:OVERCLAW_VIEWER_PASSWORD_HASH\s*=\s*)?(.*)$/);
  let v = (m ? m[1] : line).trim();
  if ((v.startsWith("'") && v.endsWith("'")) || (v.startsWith('"') && v.endsWith('"'))) v = v.slice(1, -1);
  return v.trim();
}

/**
 * Seed a read-only viewer from env if that username does not exist yet.
 * The password never belongs in the environment: pass a bcrypt hash in
 * OVERCLAW_VIEWER_PASSWORD_HASH, or a 0600 file path in
 * OVERCLAW_VIEWER_PASSWORD_HASH_FILE. Existing users are left alone.
 */
function seedViewerFromEnv(brainStore, env = process.env) {
  const username = String((env && env.OVERCLAW_VIEWER_USER) || '').trim();
  if (!brainStore || !username) return { ok: false, reason: 'unset' };
  if (!USERNAME_RE.test(username)) return { ok: false, reason: 'bad-username' };
  try {
    if (brainStore.getUserByUsername(username)) return { ok: true, reason: 'exists' };
  } catch (err) {
    return { ok: false, reason: 'store' };
  }
  let hash = String((env && env.OVERCLAW_VIEWER_PASSWORD_HASH) || '').trim();
  const file = String((env && env.OVERCLAW_VIEWER_PASSWORD_HASH_FILE) || '').trim();
  if (file) {
    try { hash = parseHashText(fs.readFileSync(file, 'utf8')); }
    catch { return { ok: false, reason: 'hash-file' }; }
  }
  if (!isBcryptHash(hash)) return { ok: false, reason: 'bad-hash' };
  brainStore.createUser({
    id: 'viewer-' + crypto.randomBytes(4).toString('hex'),
    username,
    passwordHash: hash,
    role: 'viewer',
  });
  return { ok: true, reason: 'created' };
}

function denyWrite(req, res) {
  res.set('Cache-Control', 'no-store');
  const reason = 'This login is read-only';
  if (String(req.headers.accept || '').includes('text/html')) {
    return res.status(403).type('html').send(
      '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">'
      + '<title>Read-only login</title></head><body style="font-family:system-ui,sans-serif;max-width:36rem;margin:12vh auto;padding:0 16px;line-height:1.5">'
      + '<h1 style="font-size:1.3rem">This login is read-only</h1>'
      + '<p>This account can view pages and read APIs, but it cannot change anything.</p>'
      + '<p><a href="/swarm">Back to the Swarm overview</a></p></body></html>'
    );
  }
  return res.status(403).json({ error: 'Forbidden', reason });
}

function createAuth({ brainStore, mcpApiKey, bcrypt, logger = console, isKnownTheme } = {}) {
  const limiter = new LoginLimiter();
  const dummyHash = bcrypt.hashSync(crypto.randomBytes(16).toString('hex'), 10);
  const legacySeen = new Map();

  function usersConfigured() {
    if (!brainStore) return false;
    try { return brainStore.countUsers() > 0; } catch { return false; }
  }

  function sessionFor(req) {
    if (!brainStore) return null;
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;
    try { return brainStore.getSession(token); } catch { return null; }
  }

  function bearerOk(req) {
    if (!mcpApiKey) return false;
    const auth = req.headers.authorization || '';
    const key = auth.startsWith('Bearer ') ? auth.slice(7).trim() : String(req.headers['x-api-key'] || '').trim();
    if (!key) return false;
    const a = Buffer.from(key); const b = Buffer.from(mcpApiKey);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  function wantsHtml(req) {
    return req.method === 'GET' && !req.headers.authorization
      && String(req.headers.accept || '').includes('text/html');
  }

  /** Log a route once an hour (path only, no headers or query) to spot callers that need the key. */
  function noteOnce(what, req) {
    const p = req.path.replace(/\/notifications\/[^/]+$/, '/notifications/:agent').slice(0, 120);
    const k = what + ' ' + req.method + ' ' + p;
    const last = legacySeen.get(k) || 0;
    if (Date.now() - last < 60 * 60 * 1000) return;
    legacySeen.set(k, Date.now());
    if (legacySeen.size > 500) legacySeen.clear();
    logger.log(`auth: ${what}: ${req.method} ${p}`);
  }

  /** Global gate. Mount after static assets and before every route. */
  function gate(req, res, next) {
    const kind = classify(req);
    if (kind === 'public' || kind === 'self') return next();
    const session = sessionFor(req);
    if (session) {
      req.authUser = { username: session.username, role: session.role };
      req.authVia = 'session';
      res.locals.authUser = req.authUser;
      if (isWriteMethod(req.method) && !canWrite(session.role)) return denyWrite(req, res);
      return next();
    }
    if (bearerOk(req)) { req.authVia = 'bearer'; return next(); }
    if (kind === 'legacy') {
      noteOnce('unauthenticated legacy agent route used', req);
      return next();
    }
    res.set('Cache-Control', 'no-store');
    if (wantsHtml(req)) {
      const next = safeNext(req.originalUrl, isKnownTheme);
      let loc = '/login?next=' + encodeURIComponent(next);
      const theme = sanitizeThemeId(req.query && req.query.theme, isKnownTheme)
        || themeFromSearch(new URL(next, NEXT_BASE).searchParams, isKnownTheme);
      if (theme) loc += '&theme=' + encodeURIComponent(theme);
      return res.redirect(302, loc);
    }
    if (!req.headers.cookie) noteOnce('rejected API call with no session or key', req);
    return res.status(401).json({ error: 'Unauthorized', login: '/login' });
  }

  async function login(req, res) {
    const isForm = req.is('application/x-www-form-urlencoded');
    const body = req.body || {};
    const username = String(body.username || '').trim().slice(0, 100);
    const password = String(body.password || '');
    const next = safeNext(body.next || req.query.next, isKnownTheme);
    const reply = (status, error) => {
      if (isForm) {
        const q = new URLSearchParams({ next, error: error || '' });
        const theme = sanitizeThemeId(req.query && req.query.theme, isKnownTheme) || themeFromSearch(new URL(next, NEXT_BASE).searchParams, isKnownTheme);
        if (theme) q.set('theme', theme);
        return res.redirect(303, '/login?' + q.toString());
      }
      return res.status(status).json({ error });
    };
    if (!brainStore) return reply(503, 'Sign-in is unavailable (database not loaded)');
    if (!usersConfigured()) return reply(503, 'The admin password is not configured yet');
    if (!username || !password) return reply(400, 'Username and password are required');

    const keys = ['ip:' + (req.ip || ''), 'user:' + username.toLowerCase()];
    const wait = limiter.retryAfterSec(keys);
    if (wait > 0) {
      res.set('Retry-After', String(wait));
      return reply(429, `Too many attempts. Try again in ${Math.ceil(wait / 60)} min`);
    }
    const user = brainStore.getUserByUsername(username);
    const ok = await bcrypt.compare(password, user ? user.password_hash : dummyHash);
    if (!user || !ok) {
      limiter.fail(keys);
      return reply(401, 'Invalid username or password');
    }
    limiter.reset(keys);
    const token = crypto.randomBytes(32).toString('hex');
    brainStore.createSession({ token, userId: user.id, ip: req.ip, ttlMs: SESSION_TTL_MS });
    brainStore.updateLastLogin(user.id);
    res.setHeader('Set-Cookie', sessionCookie(req, token, Math.floor(SESSION_TTL_MS / 1000)));
    res.set('Cache-Control', 'no-store');
    if (isForm) return res.redirect(303, next);
    return res.json({ ok: true, username: user.username, role: user.role, next });
  }

  function logout(req, res) {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (token && brainStore) { try { brainStore.deleteSession(token); } catch {} }
    res.setHeader('Set-Cookie', sessionCookie(req, '', 0));
    res.set('Cache-Control', 'no-store');
    if (req.method === 'GET' || req.is('application/x-www-form-urlencoded')) return res.redirect(303, '/login');
    return res.json({ ok: true });
  }

  function loginPage(req, res) {
    if (sessionFor(req)) return res.redirect(302, safeNext(req.query.next, isKnownTheme));
    res.set('Cache-Control', 'no-store');
    res.render('login', {
      title: 'OverClaw Sign In',
      next: safeNext(req.query.next, isKnownTheme),
      error: String(req.query.error || '').slice(0, 200),
      configured: usersConfigured(),
      dbReady: !!brainStore,
    });
  }

  const sweeper = setInterval(() => {
    limiter.sweep();
    if (brainStore) { try { brainStore.purgeExpiredSessions(); } catch {} }
  }, 10 * 60 * 1000);
  if (sweeper.unref) sweeper.unref();

  return { gate, login, logout, loginPage, sessionFor, bearerOk, usersConfigured, limiter };
}

module.exports = {
  createAuth, classify, safeNext, sanitizeThemeId, loginPath, parseCookies,
  LoginLimiter, sessionCookie, SESSION_COOKIE, LEGACY_AGENT_ROUTES,
  isWriteMethod, canWrite, isBcryptHash, parseHashText, seedViewerFromEnv, denyWrite,
};
