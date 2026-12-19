'use strict';

const SPEND_DIR = '08 - QA-and-Monitoring/Spend';
const SCHEMA = 'overclaw-spend/1';
const STREAM_IDS = [
  'grok_bot_usage',
  'siggy_api',
  'gcp',
  'brightmove_aws',
  'brightmove_snowflake',
  'neon_gpt',
  'h2f_github_actions',
];
const ENTITIES = new Set(['all', 'jimmy_grok_bot', 'here2fish', 'brightmove', 'get_practical_tech']);
const DATE_FILE = /^(\d{4}-\d{2}-\d{2})\.md$/;

function etDate(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

function daysBetween(a, b) {
  const ms = Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z');
  return Math.round(ms / 86400000);
}

function daysInMonth(date) {
  const [y, m] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

function extractJsonBlock(markdown) {
  const match = String(markdown || '').match(/```json\s*([\s\S]*?)```/);
  if (!match) return { ok: false, error: 'no json block' };
  try {
    return { ok: true, value: JSON.parse(match[1]) };
  } catch {
    return { ok: false, error: 'bad json' };
  }
}

function forceVisibility(stream) {
  const next = { ...stream };
  if (next.id === 'neon_gpt' || next.entity === 'get_practical_tech') next.visibility = 'jimmy_only';
  return next;
}

function linearForecast(stream) {
  if (!stream || stream.kind !== 'usd') return null;
  const mtd = stream.mtd_usd;
  const latest = stream.actual_latest && stream.actual_latest.date;
  const start = stream.period && stream.period.start;
  if (typeof mtd !== 'number' || !latest || !start) return null;
  const elapsed = daysBetween(start, latest) + 1;
  if (elapsed < 1) return null;
  const dim = daysInMonth(start);
  return Math.round((mtd / elapsed) * dim * 100) / 100;
}

function computeOverage(stream, forecastLinear) {
  if (!stream || stream.status === 'unavailable' || stream.missing) {
    return { status: 'unknown', amount_usd: 0, detail: 'unavailable' };
  }
  if (stream.kind === 'usage_pct') {
    const used = stream.usage && stream.usage.weekly_used_pct;
    const drew = stream.usage && ((stream.usage.overage_usd || 0) > 0 || (stream.usage.additional_credits_usd || 0) > 0);
    if (typeof used !== 'number') return { status: 'unknown', amount_usd: 0, detail: 'usage missing' };
    if (used >= 100 || drew) return { status: 'over', amount_usd: stream.usage.overage_usd || 0, detail: 'weekly usage at or over 100%' };
    if (used > 75) return { status: 'watch', amount_usd: 0, detail: used + '% of weekly usage used' };
    return { status: 'ok', amount_usd: 0, detail: 'within weekly allowance' };
  }
  const caps = Array.isArray(stream.caps) ? stream.caps : [];
  const budget = stream.budget && typeof stream.budget.amount_usd === 'number' ? stream.budget.amount_usd : null;
  const mtd = typeof stream.mtd_usd === 'number' ? stream.mtd_usd : null;
  const forecast = typeof forecastLinear === 'number' ? forecastLinear : (stream.forecast && stream.forecast.month_end_usd);
  const latest = stream.actual_latest && stream.actual_latest.amount_usd;

  if (caps.length) {
    const dayCap = caps.find((c) => c.period === 'day');
    const monthCap = caps.find((c) => c.period === 'month');
    if (dayCap && typeof latest === 'number' && latest > dayCap.amount_usd) {
      return { status: 'over', amount_usd: latest - dayCap.amount_usd, detail: 'latest day above daily cap' };
    }
    if (monthCap && typeof mtd === 'number' && mtd > monthCap.amount_usd) {
      return { status: 'over', amount_usd: mtd - monthCap.amount_usd, detail: 'MTD above monthly cap' };
    }
    if (dayCap && typeof latest === 'number' && latest >= dayCap.amount_usd * 0.9) {
      return { status: 'watch', amount_usd: 0, detail: 'latest day near daily cap' };
    }
    if (monthCap && typeof forecast === 'number' && forecast > monthCap.amount_usd) {
      return { status: 'watch', amount_usd: 0, detail: 'forecast above monthly cap' };
    }
    return { status: 'ok', amount_usd: 0, detail: 'within caps' };
  }

  if (budget != null) {
    if ((typeof mtd === 'number' && mtd > budget) || (typeof forecast === 'number' && forecast > budget)) {
      const amount = Math.max(0, (typeof forecast === 'number' ? forecast : mtd) - budget);
      return { status: 'over', amount_usd: amount, detail: 'above budget' };
    }
    if (stream.id === 'gcp' && typeof forecast === 'number' && forecast > 150) {
      return { status: 'watch', amount_usd: 0, detail: 'forecast above $150 flag' };
    }
    if ((typeof forecast === 'number' && forecast > budget * 0.9) || (typeof mtd === 'number' && mtd > budget * 0.75)) {
      return { status: 'watch', amount_usd: 0, detail: 'approaching budget' };
    }
    return { status: 'ok', amount_usd: 0, detail: 'within budget' };
  }

  return { status: 'ok', amount_usd: 0, detail: 'No budget set' };
}

function normalizeSnapshot(raw, fileDate) {
  if (!raw || raw.schema !== SCHEMA || !Array.isArray(raw.streams)) return null;
  const streams = raw.streams.filter((s) => s && STREAM_IDS.includes(s.id)).map(forceVisibility);
  return {
    date: raw.date || fileDate,
    as_of: raw.as_of || null,
    source_agent: raw.source_agent || null,
    streams,
  };
}

function readSnapshots(store) {
  const warnings = [];
  if (!store || typeof store.listDir !== 'function') return { snapshots: [], warnings: ['Brain store unavailable'] };
  let items = [];
  try {
    items = store.listDir(SPEND_DIR) || [];
  } catch {
    return { snapshots: [], warnings: ['Spend folder could not be listed'] };
  }
  const snapshots = [];
  for (const item of items) {
    const name = item.name || String(item.path || '').split('/').pop();
    const m = DATE_FILE.exec(name || '');
    if (!m) continue;
    let doc;
    try { doc = store.getDoc(item.path || `${SPEND_DIR}/${name}`); } catch { doc = null; }
    const content = doc && (doc.content || doc);
    const extracted = extractJsonBlock(typeof content === 'string' ? content : '');
    if (!extracted.ok) {
      warnings.push(`${name}: ${extracted.error}`);
      continue;
    }
    const snap = normalizeSnapshot(extracted.value, m[1]);
    if (!snap) {
      warnings.push(`${name}: schema mismatch`);
      continue;
    }
    snapshots.push(snap);
  }
  snapshots.sort((a, b) => a.date.localeCompare(b.date));
  return { snapshots, warnings };
}

function streamStale(stream, now) {
  const t = Date.parse(stream && stream.as_of);
  if (!Number.isFinite(t)) return false;
  return now.getTime() - t > 36 * 60 * 60 * 1000;
}

function enrich(stream, now) {
  const forecastLinear = linearForecast(stream);
  const overage = stream.overage && stream.overage.status ? stream.overage : computeOverage(stream, forecastLinear);
  return {
    ...stream,
    forecast_linear_usd: forecastLinear,
    overage,
    stale: streamStale(stream, now),
    missing: Boolean(stream.missing),
  };
}

function rollups(streams) {
  const usd = streams.filter((s) => s.kind === 'usd' && !s.missing);
  const byEntity = new Map();
  for (const s of usd) {
    const row = byEntity.get(s.entity) || { entity: s.entity, mtd_usd: 0, forecast_month_end_usd: 0, budget_usd: 0 };
    if (typeof s.mtd_usd === 'number') row.mtd_usd += s.mtd_usd;
    const forecast = typeof s.forecast_linear_usd === 'number' ? s.forecast_linear_usd : (s.forecast && s.forecast.month_end_usd);
    if (typeof forecast === 'number') row.forecast_month_end_usd += forecast;
    if (s.budget && typeof s.budget.amount_usd === 'number') row.budget_usd += s.budget.amount_usd;
    byEntity.set(s.entity, row);
  }
  const alerts = [];
  for (const s of streams) {
    const status = s.overage && s.overage.status;
    if (status === 'over' || status === 'watch') {
      alerts.push({ stream: s.id, status, message: (s.overage && s.overage.detail) || status });
    }
  }
  alerts.sort((a, b) => (a.status === 'over' ? 0 : 1) - (b.status === 'over' ? 0 : 1));
  const round = (n) => Math.round(n * 100) / 100;
  return {
    by_entity: [...byEntity.values()].map((r) => ({
      ...r,
      mtd_usd: round(r.mtd_usd),
      forecast_month_end_usd: round(r.forecast_month_end_usd),
      budget_usd: round(r.budget_usd),
    })),
    ai_operation: {
      label: 'AI and cloud spend, all entities',
      mtd_usd: round(usd.reduce((n, s) => n + (typeof s.mtd_usd === 'number' ? s.mtd_usd : 0), 0)),
      forecast_month_end_usd: round(usd.reduce((n, s) => n + (typeof s.forecast_linear_usd === 'number' ? s.forecast_linear_usd : 0), 0)),
    },
    alerts,
  };
}

function emptyPayload(warnings, message) {
  return {
    ok: false,
    schema: SCHEMA,
    generated_at: new Date().toISOString(),
    current: null,
    streams: [],
    rollups: { by_entity: [], ai_operation: { label: 'AI and cloud spend, all entities', mtd_usd: 0, forecast_month_end_usd: 0 }, alerts: [] },
    history: [],
    drivers: [],
    missing_streams: STREAM_IDS.slice(),
    warnings: message ? [message, ...warnings] : warnings,
  };
}

function buildSpendPayload(store, query = {}, now = new Date()) {
  const daysRaw = query.days == null || query.days === '' ? 30 : Number(query.days);
  if (!Number.isInteger(daysRaw) || daysRaw < 1 || daysRaw > 120) return { status: 400, body: { ok: false, error: 'days must be an integer from 1 to 120' } };
  const entity = query.entity == null || query.entity === '' ? 'all' : String(query.entity);
  if (!ENTITIES.has(entity)) return { status: 400, body: { ok: false, error: 'unknown entity' } };
  if (query.date && !/^\d{4}-\d{2}-\d{2}$/.test(String(query.date))) {
    return { status: 400, body: { ok: false, error: 'date must be YYYY-MM-DD' } };
  }

  const { snapshots, warnings } = readSnapshots(store);
  if (!snapshots.length) return { status: 200, body: emptyPayload(warnings, 'No spend snapshots yet') };

  const wanted = query.date ? String(query.date) : snapshots[snapshots.length - 1].date;
  const current = snapshots.find((s) => s.date === wanted) || null;
  if (!current) return { status: 200, body: emptyPayload(warnings, 'No spend snapshot for ' + wanted) };

  const windowStart = new Date(Date.parse(current.date + 'T00:00:00Z') - (daysRaw - 1) * 86400000).toISOString().slice(0, 10);
  const window = snapshots.filter((s) => s.date >= windowStart && s.date <= current.date);
  const byId = new Map(current.streams.map((s) => [s.id, s]));
  const missing = [];
  const streams = [];
  for (const id of STREAM_IDS) {
    if (byId.has(id)) {
      streams.push(enrich(byId.get(id), now));
      continue;
    }
    missing.push(id);
    let carried = null;
    let carriedFrom = null;
    for (let i = window.length - 1; i >= 0; i--) {
      const hit = window[i].streams.find((s) => s.id === id);
      if (hit) { carried = hit; carriedFrom = window[i].date; break; }
    }
    if (carried) streams.push(enrich({ ...carried, missing: true, stale: true, carried_from: carriedFrom, status: carried.status || 'not_collected' }, now));
    else streams.push(enrich({ id, label: id, entity: id === 'neon_gpt' ? 'get_practical_tech' : 'here2fish', visibility: id === 'neon_gpt' ? 'jimmy_only' : 'internal', kind: id === 'grok_bot_usage' ? 'usage_pct' : 'usd', status: 'not_collected', missing: true }, now));
  }

  const filtered = entity === 'all' ? streams : streams.filter((s) => s.entity === entity);
  const today = etDate(now);
  const stale = daysBetween(current.date, today) > 1;
  const drivers = [];
  for (const s of filtered) {
    for (const d of s.top_drivers || []) drivers.push({ stream: s.id, name: d.name, amount_usd: d.amount_usd });
  }
  drivers.sort((a, b) => (b.amount_usd || 0) - (a.amount_usd || 0));

  const history = window.map((snap) => {
    const point = { date: snap.date, streams: {} };
    for (const s of snap.streams) {
      if (entity !== 'all' && s.entity !== entity) continue;
      point.streams[s.id] = {
        mtd_usd: s.mtd_usd ?? null,
        actual_latest_usd: s.actual_latest ? s.actual_latest.amount_usd : null,
        forecast_month_end_usd: s.forecast ? s.forecast.month_end_usd : null,
        weekly_used_pct: s.usage ? s.usage.weekly_used_pct : null,
      };
    }
    return point;
  });

  return {
    status: 200,
    body: {
      ok: warnings.length === 0,
      schema: SCHEMA,
      generated_at: now.toISOString(),
      current: {
        date: current.date,
        as_of: current.as_of,
        source_agent: current.source_agent,
        path: `${SPEND_DIR}/${current.date}.md`,
        stale,
      },
      streams: filtered,
      rollups: rollups(filtered),
      history,
      drivers,
      missing_streams: missing,
      warnings,
    },
  };
}

function stripPrivateStreams(payload) {
  const streams = (payload.streams || []).filter((s) => s.visibility !== 'jimmy_only' && s.entity !== 'get_practical_tech' && s.id !== 'neon_gpt');
  const history = (payload.history || []).map((point) => {
    const next = { date: point.date, streams: {} };
    for (const [id, value] of Object.entries(point.streams || {})) {
      if (id !== 'neon_gpt') next.streams[id] = value;
    }
    return next;
  });
  return {
    ...payload,
    streams,
    history,
    drivers: (payload.drivers || []).filter((d) => d.stream !== 'neon_gpt'),
    missing_streams: (payload.missing_streams || []).filter((id) => id !== 'neon_gpt'),
    rollups: rollups(streams),
  };
}

function registerSpendRoutes(app, { brainStore, logger = console } = {}) {
  app.get('/api/spend', (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    try {
      const out = buildSpendPayload(brainStore, req.query || {});
      res.status(out.status).json(out.body);
    } catch (err) {
      logger.warn('spend: ' + err.message);
      res.status(200).json(emptyPayload(['spend read failed'], 'No spend snapshots yet'));
    }
  });
  app.get('/spend', (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    res.render('spend', { title: 'AI and cloud spend', currentPath: '/spend' });
  });
}

module.exports = {
  SPEND_DIR,
  STREAM_IDS,
  extractJsonBlock,
  linearForecast,
  computeOverage,
  buildSpendPayload,
  stripPrivateStreams,
  registerSpendRoutes,
};
