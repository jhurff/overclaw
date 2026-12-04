'use strict';

const { ThemeError } = require('./themePacks');
const { createThemeAudit, actorFromRequest, auditFileFor } = require('./themeAudit');

function send(res, fn) {
  try {
    res.json(fn());
  } catch (err) {
    const status = err instanceof ThemeError && err.status ? err.status : 400;
    res.status(status).json({ error: err.message || 'Theme request failed' });
  }
}

/**
 * @param {object} app Express app
 * @param {ThemeStore} themeStore
 * @param {{ audit?: object, guard?: boolean, logger?: object }} [opts]
 *   guard (default true): only an admin session may change the saved default.
 */
function registerThemeRoutes(app, themeStore, opts = {}) {
  const logger = opts.logger || console;
  const guard = opts.guard !== false;
  const audit = opts.audit || createThemeAudit({
    file: themeStore.settingsPath ? auditFileFor(themeStore.settingsPath) : null,
    logger,
  });

  try { logger.log('themes: saved default is ' + themeStore.savedId()); } catch { /* not fatal */ }

  /**
   * Run a change to the saved default behind the admin guard and record it.
   * `change` returns the response body; before/after are read from the store.
   */
  function guardedDefaultChange(req, res, action, target, change) {
    const actor = actorFromRequest(req);
    const role = req.authUser && req.authUser.role;
    if (guard && role !== 'admin') {
      audit.record({ action, target, outcome: 'denied', actor, reason: 'admin login required' });
      return res.status(403).json({
        error: 'Forbidden',
        reason: 'Only an admin login can change the saved default theme',
      });
    }
    let before = null;
    try { before = themeStore.savedId(); } catch { /* unknown */ }
    try {
      const body = change();
      let after = null;
      try { after = themeStore.savedId(); } catch { /* unknown */ }
      audit.record({ action, target, outcome: 'ok', changed: before !== after, from: before, to: after, actor });
      return res.json(body);
    } catch (err) {
      audit.record({ action, target, outcome: 'error', from: before, error: String(err.message || err).slice(0, 200), actor });
      const status = err instanceof ThemeError && err.status ? err.status : 400;
      return res.status(status).json({ error: err.message || 'Theme request failed' });
    }
  }

  app.get('/api/themes', (req, res) => {
    send(res, () => ({
      themes: themeStore.list(),
      active: themeStore.getActive(),
    }));
  });

  app.get('/api/themes/active', (req, res) => {
    send(res, () => themeStore.getActive());
  });

  // Recent changes to the saved default. Signed-in only (not a public theme path).
  app.get('/api/theme-audit', (req, res) => {
    const n = parseInt(req.query && req.query.limit, 10);
    res.set('Cache-Control', 'no-store');
    res.json({ saved: themeStore.savedId(), entries: audit.tail(Number.isFinite(n) ? n : 50) });
  });

  app.get('/api/themes/:id', (req, res) => {
    send(res, () => themeStore.get(req.params.id));
  });

  app.post('/api/themes/active', (req, res) => {
    const id = req.body && req.body.id;
    guardedDefaultChange(req, res, 'set-default', String(id || '').slice(0, 40), () => themeStore.setActive(id));
  });

  app.post('/api/themes/reset', (req, res) => {
    guardedDefaultChange(req, res, 'reset-default', 'matrix', () => themeStore.reset());
  });

  app.post('/api/themes/import', (req, res) => {
    send(res, () => {
      const body = req.body || {};
      if (body.zipBase64) {
        let buf;
        try { buf = Buffer.from(String(body.zipBase64), 'base64'); }
        catch { throw new ThemeError('Zip payload is not valid base64'); }
        if (!buf.length) throw new ThemeError('Zip payload is empty');
        return themeStore.importZip(buf);
      }
      const pack = body.pack && typeof body.pack === 'object' ? body.pack : body;
      return themeStore.importJson(pack);
    });
  });

  app.delete('/api/themes/:id', (req, res) => {
    // Removing the active pack falls the default back to Matrix, so this is guarded too.
    guardedDefaultChange(req, res, 'remove-theme', String(req.params.id || '').slice(0, 40), () => themeStore.remove(req.params.id));
  });

  app.get('/manifest.webmanifest', (req, res) => {
    let active;
    try { active = themeStore.getActive(); }
    catch { active = { themeColor: '#000000', tokens: { '--oc-bg': '#000000' } }; }
    res.set('Cache-Control', 'no-cache');
    res.type('application/manifest+json');
    res.json({
      name: 'OverClaw',
      short_name: 'OverClaw',
      description: 'Swarm oversight dashboard',
      start_url: '/swarm',
      scope: '/',
      display: 'standalone',
      background_color: (active.tokens && active.tokens['--oc-bg']) || '#000000',
      theme_color: active.themeColor || '#000000',
      icons: [
        { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      ],
    });
  });

  app.get('/settings/themes', (req, res) => {
    res.render('themes', { title: 'Themes', currentPath: '/settings/themes' });
  });
}

module.exports = registerThemeRoutes;
