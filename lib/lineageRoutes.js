'use strict';

/**
 * HTTP routes for instruction lineage.
 *
 * Writes:  /api/agent/lineage/*  (agent bearer key, X-Agent-Name required)
 * Reads:   /api/lineage/*        (dashboard login or the agent bearer key)
 * Page:    /lineage
 *
 * Friction is shown in the view only. These routes do not call the alert
 * policy, heartbeat checks, agent webhooks or any notifier.
 */

const { rateLimit } = require('express-rate-limit');
const { canonicalAgent } = require('./agents');
const { LineageError, backfillFromTasks, AGENCY_SCALE, CHANNELS, FRICTION_KINDS, RESOLVERS, STATUSES, WRITE_CHANNELS } = require('./lineage');

const deleteRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { ok: false, error: 'Too many delete attempts' },
});

function registerLineageRoutes(app, { store, brainStore, agentAuth, deleteAuth, logger = console }) {
  const unavailable = (res) => res.status(503).json({ ok: false, error: 'lineage store unavailable' });

  function writer(req, res) {
    const raw = req.headers['x-agent-name'];
    const name = canonicalAgent(raw);
    if (!raw || name === 'unknown') {
      res.status(400).json({ ok: false, error: 'X-Agent-Name header is required (your lowercase agent name)' });
      return null;
    }
    return name.slice(0, 60);
  }

  function fail(res, err) {
    if (err instanceof LineageError) return res.status(err.status).json({ ok: false, error: err.message });
    logger.warn('lineage: ' + err.message);
    return res.status(500).json({ ok: false, error: 'lineage write failed' });
  }

  // ── Writes ──
  app.post('/api/agent/lineage/instructions', agentAuth, (req, res) => {
    if (!store) return unavailable(res);
    const who = writer(req, res); if (!who) return;
    try { res.json({ ok: true, instruction: store.upsertInstruction(req.body, { recordedBy: who }) }); }
    catch (err) { fail(res, err); }
  });

  const exeWrite = (req, res) => {
    if (!store) return unavailable(res);
    const who = writer(req, res); if (!who) return;
    const body = { ...(req.body || {}) };
    if (req.params.id) body.id = req.params.id;
    if (req.params.id && !store.getExecution(req.params.id)) return res.status(404).json({ ok: false, error: 'execution not found' });
    try { res.json({ ok: true, execution: store.upsertExecution(body, { recordedBy: who }) }); }
    catch (err) { fail(res, err); }
  };
  app.post('/api/agent/lineage/executions', agentAuth, exeWrite);
  app.patch('/api/agent/lineage/executions/:id', agentAuth, exeWrite);

  app.post('/api/agent/lineage/friction', agentAuth, (req, res) => {
    if (!store) return unavailable(res);
    const who = writer(req, res); if (!who) return;
    try { res.json({ ok: true, friction: store.addFriction(req.body, { recordedBy: who }) }); }
    catch (err) { fail(res, err); }
  });

  app.post('/api/agent/lineage/backfill', agentAuth, (req, res) => {
    if (!store) return unavailable(res);
    const who = writer(req, res); if (!who) return;
    const days = Math.min(Math.max(parseInt((req.body && req.body.days) || 60, 10) || 60, 1), 365);
    try {
      const result = backfillFromTasks(store, brainStore, { days });
      logger.log(`lineage: backfill by ${who}: imported ${result.imported}, rewritten ${result.rewritten}, skipped ${result.skipped} of ${result.scanned}`);
      res.json({ ok: true, ...result });
    } catch (err) { fail(res, err); }
  });

  // Exact-id delete, plus descendants. Requires the agent API key (never
  // open when the key is unset) and confirm: true.
  app.post('/api/agent/lineage/delete', deleteRateLimit, deleteAuth || agentAuth, (req, res) => {
    if (!store) return unavailable(res);
    const who = writer(req, res); if (!who) return;
    const body = req.body || {};
    if (body.confirm !== true) return res.status(400).json({ ok: false, error: 'confirm: true is required' });
    try {
      const result = store.deleteRecords(body.ids);
      const n = result.deleted.instructions.length + result.deleted.executions.length + result.deleted.friction.length;
      logger.log(`lineage: delete by ${who}: ${n} row(s)`);
      res.json({ ok: true, ...result });
    } catch (err) { fail(res, err); }
  });

  // ── Reads ──
  const q = (req) => ({
    channel: req.query.channel ? String(req.query.channel).toLowerCase() : '',
    agent: req.query.agent ? String(req.query.agent) : '',
    days: req.query.days,
    origin: req.query.origin ? String(req.query.origin) : '',
    limit: req.query.limit,
    kind: req.query.kind ? String(req.query.kind) : '',
    resolved_by: req.query.resolved_by ? String(req.query.resolved_by) : '',
  });

  function read(fn) {
    return (req, res) => {
      if (!store) return unavailable(res);
      res.set('Cache-Control', 'no-store');
      try { fn(req, res); }
      catch (err) { fail(res, err); }
    };
  }

  app.get('/api/lineage/schema', (req, res) => {
    res.json({ ok: true, channels: CHANNELS, writeChannels: WRITE_CHANNELS, frictionKinds: FRICTION_KINDS, resolvers: RESOLVERS, statuses: STATUSES, agencyScale: AGENCY_SCALE });
  });
  app.get('/api/lineage/summary', read((req, res) => {
    res.json({ ok: true, ...store.summary(q(req)) });
  }));
  app.get('/api/lineage/roots', read((req, res) => {
    res.json({ ok: true, roots: store.listRoots(q(req)) });
  }));
  app.get('/api/lineage/executions', read((req, res) => {
    res.json({ ok: true, executions: store.listExecutions(q(req)) });
  }));
  app.get('/api/lineage/tree', read((req, res) => {
    const id = String(req.query.root || req.query.id || '').slice(0, 120);
    if (!id) return res.status(400).json({ ok: false, error: 'root query param required' });
    const t = store.tree(id);
    if (!t) return res.status(404).json({ ok: false, error: 'root instruction not found' });
    res.json({ ok: true, ...t });
  }));
  app.get('/api/lineage/friction', read((req, res) => {
    res.json({ ok: true, friction: store.listFriction(q(req)) });
  }));

  app.get('/lineage', (req, res) => {
    res.render('lineage', { title: 'Lineage — OverClaw', currentPath: '/lineage' });
  });
}

module.exports = registerLineageRoutes;
