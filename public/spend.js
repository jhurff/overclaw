(function () {
  var entity = 'all';
  var days = 30;
  var state = null;

  function money(n) {
    if (typeof n !== 'number') return '—';
    return '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }
  function et(iso) {
    if (window.OverclawET && typeof window.OverclawET.formatAlertET === 'function') return window.OverclawET.formatAlertET(iso, '');
    return iso || '';
  }

  var ENTITY_NAMES = { jimmy_grok_bot: 'Grok Bot', here2fish: 'Here2Fish', brightmove: 'BrightMove', get_practical_tech: 'Get Practical Tech' };
  function entityName(id) {
    if (ENTITY_NAMES[id]) return ENTITY_NAMES[id];
    return String(id == null ? '' : id).replace(/_/g, ' ').replace(/\b\w/g, function (c) { return c.toUpperCase(); });
  }
  function isPrivateEntity(id) {
    if (id === 'get_practical_tech') return true;
    return (state && state.streams || []).some(function (s) { return s.entity === id && s.visibility === 'jimmy_only'; });
  }

  // Trend chart colors: theme CSS variables --spend-series-1..6, resolved at draw time.
  var SERIES_FALLBACK_BRIGHT = ['#6cb6ff', '#7ee787', '#ffa657', '#d2a8ff', '#79c0ff', '#f2cc60'];
  var SERIES_FALLBACK_DARK = ['#1d4ed8', '#15803d', '#c2410c', '#7e22ce', '#0f766e', '#a16207'];
  var DASHES = ['', '6 3', '2 3', '8 3 2 3', '10 4', '1 3'];
  var lastHistory = [];

  function parseColor(v) {
    v = String(v || '').trim();
    var m = /^#([0-9a-f]{3})$/i.exec(v);
    if (m) return [0, 1, 2].map(function (i) { return parseInt(m[1][i] + m[1][i], 16); });
    m = /^#([0-9a-f]{6})$/i.exec(v);
    if (m) return [0, 2, 4].map(function (i) { return parseInt(m[1].slice(i, i + 2), 16); });
    m = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+)\s*)?\)$/i.exec(v);
    if (m && (m[4] == null || Number(m[4]) >= 0.99)) return [Number(m[1]), Number(m[2]), Number(m[3])];
    return null;
  }
  function luminance(rgb) {
    var v = rgb.map(function (c) { c /= 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); });
    return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2];
  }
  function contrast(a, b) {
    var x = luminance(a), y = luminance(b);
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
  }
  function chartBackground(svg) {
    var el = svg;
    while (el && el.nodeType === 1) {
      var rgb = parseColor(getComputedStyle(el).backgroundColor);
      if (rgb) return rgb;
      el = el.parentElement;
    }
    return parseColor(getComputedStyle(document.body).backgroundColor) || [0, 0, 0];
  }
  function seriesColors(svg) {
    var cs = getComputedStyle(document.documentElement);
    var bg = chartBackground(svg);
    var lightBg = luminance(bg) > 0.4;
    return [1, 2, 3, 4, 5, 6].map(function (n, i) {
      var v = cs.getPropertyValue('--spend-series-' + n).trim();
      var rgb = parseColor(v);
      if (rgb && contrast(rgb, bg) >= 3) return v;
      // Custom or unknown theme pack: pick the fallback set that suits the background.
      var alt = cs.getPropertyValue(lightBg ? '--spend-series-dark-' + n : '').trim();
      var altRgb = parseColor(alt);
      if (altRgb && contrast(altRgb, bg) >= 3) return alt;
      var fb = lightBg ? SERIES_FALLBACK_DARK[i] : SERIES_FALLBACK_BRIGHT[i];
      if (contrast(parseColor(fb), bg) >= 3) return fb;
      return contrast([0, 0, 0], bg) >= contrast([255, 255, 255], bg) ? '#000000' : '#ffffff';
    });
  }

  function render() {
    if (!state) return;
    var cur = state.current;
    document.getElementById('spend-asof').textContent = cur
      ? ('Snapshot ' + cur.date + ' · as of ' + et(cur.as_of) + ' · ' + (cur.source_agent || 'unknown'))
      : (state.warnings && state.warnings[0]) || 'No spend snapshots yet';
    document.getElementById('spend-stale').hidden = !(cur && cur.stale);

    var grok = (state.streams || []).find(function (s) { return s.id === 'grok_bot_usage'; });
    var watch = (state.rollups.alerts || []).length;
    document.getElementById('spend-kpis').innerHTML =
      kpi('Total MTD', money(state.rollups.ai_operation.mtd_usd)) +
      kpi('Forecast month end', money(state.rollups.ai_operation.forecast_month_end_usd)) +
      kpi('Watch or over', String(watch)) +
      kpi('Grok Bot week', grok && grok.usage ? (grok.usage.weekly_used_pct + '% used, ' + grok.usage.weekly_remaining_pct + '% left') : '—');

    var alerts = state.rollups.alerts || [];
    document.getElementById('spend-alerts').innerHTML = alerts.length
      ? alerts.map(function (a) { return '<li>' + esc(a.stream) + ': ' + esc(a.message) + '</li>'; }).join('')
      : '<li>No budget or cap alerts.</li>';

    document.getElementById('spend-table').innerHTML = (state.streams || []).map(card).join('') || '<p class="spend-muted">No streams for this filter.</p>';
    document.getElementById('spend-grok').innerHTML = grokCard(grok);
    document.getElementById('spend-entities').innerHTML = (state.rollups.by_entity || []).map(function (row) {
      var priv = isPrivateEntity(row.entity) ? ' <span class="spend-private">Jimmy only</span>' : '';
      return '<div class="spend-card"><strong>' + esc(entityName(row.entity)) + '</strong>' + priv + '<div>MTD ' + money(row.mtd_usd) + '</div><div>Forecast ' + money(row.forecast_month_end_usd) + '</div></div>';
    }).join('');
    document.getElementById('spend-drivers').innerHTML = (state.drivers || []).map(function (d) {
      return '<li>' + esc(d.name) + ' · ' + money(d.amount_usd) + '</li>';
    }).join('') || '<li>No cost drivers in this snapshot.</li>';
    var missing = (state.missing_streams || []).concat((state.streams || []).filter(function (s) { return s.stale || s.carried_from; }).map(function (s) {
      return s.id + (s.carried_from ? ' carried from ' + s.carried_from : ' stale');
    }));
    document.getElementById('spend-missing').innerHTML = missing.length ? missing.map(function (m) { return '<li>' + esc(m) + '</li>'; }).join('') : '<li>None.</li>';
    drawChart(state.history || []);
  }

  function kpi(label, value) {
    return '<div class="spend-kpi"><span class="spend-muted">' + esc(label) + '</span><strong>' + esc(value) + '</strong></div>';
  }
  function card(s) {
    var cap = Array.isArray(s.caps) && s.caps.length ? s.caps.map(function (c) { return c.label || money(c.amount_usd); }).join(' · ') : '';
    var budget = s.budget && s.budget.amount_usd != null ? money(s.budget.amount_usd) : (cap || 'No budget set');
    var pctBase = s.budget && s.budget.amount_usd ? s.budget.amount_usd : (s.caps && s.caps.find(function (c) { return c.period === 'month'; }) || {}).amount_usd;
    var pct = pctBase && typeof s.mtd_usd === 'number' ? Math.min(100, Math.round((s.mtd_usd / pctBase) * 100)) : 0;
    var status = (s.overage && s.overage.status) || 'unknown';
    var priv = s.visibility === 'jimmy_only' ? ' <span class="spend-private">Jimmy only</span>' : '';
    var latest = s.actual_latest ? money(s.actual_latest.amount_usd) : '—';
    var partial = s.actual_latest && s.actual_latest.partial ? ' <span class="spend-chip">partial</span>' : '';
    return '<article class="spend-card"><strong>' + esc(s.label || s.id) + '</strong>' + priv +
      '<span class="spend-chip ' + esc(status) + '">' + esc(status) + '</span>' +
      '<div class="spend-muted">' + esc(s.entity || '') + '</div>' +
      '<div>Latest ' + latest + partial + '</div><div>MTD ' + money(s.mtd_usd) + '</div><div>Budget ' + esc(budget) + '</div>' +
      '<div>Forecast reported ' + money(s.forecast && s.forecast.reported_usd) + ' · linear ' + money(s.forecast_linear_usd) + '</div>' +
      '<div class="spend-bar" aria-hidden="true"><span style="width:' + pct + '%"></span></div></article>';
  }
  function grokCard(s) {
    if (!s || !s.usage) {
      return entity && entity !== 'all' && entity !== 'jimmy_grok_bot'
        ? '<p class="spend-muted">Grok Bot usage is account-wide, so it is shown under All and Grok Bot, not under this entity filter.</p>'
        : '<p class="spend-muted">No Grok Bot usage was recorded in this snapshot.</p>';
    }
    var u = s.usage;
    var top = u.top_bot ? (u.top_bot.name + ' ' + u.top_bot.share_pct + '%') : '—';
    return '<div>Plan ' + esc(u.plan) + '</div><div>Used ' + esc(u.weekly_used_pct) + '% · remaining ' + esc(u.weekly_remaining_pct) + '%</div>' +
      '<div>Top bot ' + esc(top) + '</div><div>Resets ' + esc(et(u.resets_at)) + '</div>' +
      '<div>Additional credits ' + money(u.additional_credits_usd) + ' · overage ' + money(u.overage_usd) + '</div>';
  }
  function drawChart(history) {
    lastHistory = history || [];
    var svg = document.getElementById('spend-chart');
    var legend = document.getElementById('spend-legend');
    var labels = { gcp: 'GCP', siggy_api: 'Siggy', brightmove_aws: 'AWS', brightmove_snowflake: 'Snowflake', h2f_github_actions: 'Actions', neon_gpt: 'Neon' };
    var ids = Object.keys(labels).filter(function (id) {
      return lastHistory.some(function (p) { return p.streams[id] && typeof p.streams[id].mtd_usd === 'number'; });
    });
    if (legend) legend.innerHTML = '';
    if (!ids.length || lastHistory.length < 2) {
      svg.setAttribute('viewBox', '0 0 640 80');
      svg.innerHTML = '<text x="16" y="40" fill="currentColor">No history yet.</text>';
      return;
    }
    var colors = seriesColors(svg);
    // Size the viewBox to the rendered width so SVG text renders at its CSS pixel size on mobile.
    var boxW = Math.round(svg.getBoundingClientRect().width) || 640;
    var narrow = boxW < 520;
    var w = narrow ? Math.max(240, boxW) : 640;
    var fontPx = narrow ? 13 : 11;
    var row = narrow ? 84 : 72;
    var pad = narrow ? 12 : 28;
    var labelTop = fontPx + 5;
    svg.setAttribute('viewBox', '0 0 ' + w + ' ' + (ids.length * row));
    svg.innerHTML = ids.map(function (id, si) {
      var vals = lastHistory.map(function (p) { return p.streams[id] && typeof p.streams[id].mtd_usd === 'number' ? p.streams[id].mtd_usd : null; });
      var max = 1;
      vals.forEach(function (v) { if (v != null && v > max) max = v; });
      var top = si * row;
      var pts = [];
      vals.forEach(function (v, i) {
        if (v == null) return;
        var x = pad + (i / (vals.length - 1)) * (w - pad * 2);
        var y = top + row - 14 - (v / max) * (row - labelTop - 20);
        pts.push(x.toFixed(1) + ',' + y.toFixed(1));
      });
      var color = esc(colors[si % colors.length]);
      var dash = DASHES[si % DASHES.length];
      var name = labels[id] + (id === 'neon_gpt' ? ' (Jimmy only)' : '');
      return '<text x="8" y="' + (top + labelTop) + '" fill="currentColor" font-size="' + fontPx + '">' + esc(name) + '</text>' +
        (pts.length ? '<polyline fill="none" stroke="' + color + '" stroke-width="' + (narrow ? 2.5 : 2) + '"' + (dash ? ' stroke-dasharray="' + dash + '"' : '') + ' points="' + pts.join(' ') + '"></polyline>' : '');
    }).join('');
    if (legend) {
      legend.innerHTML = ids.map(function (id, si) {
        var color = esc(colors[si % colors.length]);
        var dash = DASHES[si % DASHES.length] ? 'border-top-style:dashed;' : '';
        return '<li><span class="spend-swatch" style="border-top-color:' + color + ';' + dash + '" aria-hidden="true"></span>' + esc(labels[id] + (id === 'neon_gpt' ? ' (Jimmy only)' : '')) + '</li>';
      }).join('');
    }
  }

  function load() {
    fetch('/api/spend?days=' + days + '&entity=' + encodeURIComponent(entity), { credentials: 'same-origin' })
      .then(function (r) { return r.json(); })
      .then(function (data) { state = data; render(); })
      .catch(function () {
        document.getElementById('spend-asof').textContent = 'Spend data could not be loaded.';
      });
  }

  document.getElementById('spend-filters').addEventListener('click', function (e) {
    var btn = e.target.closest('button');
    if (!btn) return;
    entity = btn.getAttribute('data-entity');
    [].forEach.call(this.querySelectorAll('button'), function (b) { b.classList.toggle('active', b === btn); });
    load();
  });
  document.getElementById('spend-window').addEventListener('click', function (e) {
    var btn = e.target.closest('button');
    if (!btn) return;
    days = Number(btn.getAttribute('data-days'));
    [].forEach.call(this.querySelectorAll('button'), function (b) { b.classList.toggle('active', b === btn); });
    load();
  });
  function redrawChart() {
    if (state) drawChart(lastHistory.length ? lastHistory : (state.history || []));
  }
  document.addEventListener('oc-theme-applied', function () { redrawChart(); });
  if (window.MutationObserver) {
    new MutationObserver(function () { redrawChart(); }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'class', 'style'] });
  }
  var resizeTimer = null;
  window.addEventListener('resize', function () {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(redrawChart, 120);
  });
  load();
})();
