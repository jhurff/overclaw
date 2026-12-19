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
      return '<div class="spend-card"><strong>' + esc(row.entity) + '</strong><div>MTD ' + money(row.mtd_usd) + '</div><div>Forecast ' + money(row.forecast_month_end_usd) + '</div></div>';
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
    if (!s || !s.usage) return '<p class="spend-muted">Grok Bot usage is not in this snapshot.</p>';
    var u = s.usage;
    var top = u.top_bot ? (u.top_bot.name + ' ' + u.top_bot.share_pct + '%') : '—';
    return '<div>Plan ' + esc(u.plan) + '</div><div>Used ' + esc(u.weekly_used_pct) + '% · remaining ' + esc(u.weekly_remaining_pct) + '%</div>' +
      '<div>Top bot ' + esc(top) + '</div><div>Resets ' + esc(et(u.resets_at)) + '</div>' +
      '<div>Additional credits ' + money(u.additional_credits_usd) + ' · overage ' + money(u.overage_usd) + '</div>';
  }
  function drawChart(history) {
    var svg = document.getElementById('spend-chart');
    var labels = { gcp: 'GCP', siggy_api: 'Siggy', brightmove_aws: 'AWS', brightmove_snowflake: 'Snowflake', h2f_github_actions: 'Actions', neon_gpt: 'Neon' };
    var ids = Object.keys(labels).filter(function (id) {
      return history.some(function (p) { return p.streams[id] && typeof p.streams[id].mtd_usd === 'number'; });
    });
    if (!ids.length || history.length < 2) {
      svg.setAttribute('viewBox', '0 0 640 80');
      svg.innerHTML = '<text x="16" y="40" fill="currentColor">No history yet.</text>';
      return;
    }
    var colors = ['#6cb6ff', '#7ee787', '#ffa657', '#d2a8ff', '#79c0ff', '#f2cc60'];
    var w = 640, row = 72, pad = 28;
    svg.setAttribute('viewBox', '0 0 ' + w + ' ' + (ids.length * row));
    svg.innerHTML = ids.map(function (id, si) {
      var vals = history.map(function (p) { return p.streams[id] && typeof p.streams[id].mtd_usd === 'number' ? p.streams[id].mtd_usd : null; });
      var max = 1;
      vals.forEach(function (v) { if (v != null && v > max) max = v; });
      var top = si * row;
      var pts = [];
      vals.forEach(function (v, i) {
        if (v == null) return;
        var x = pad + (i / (vals.length - 1)) * (w - pad * 2);
        var y = top + row - 16 - (v / max) * (row - 28);
        pts.push(x.toFixed(1) + ',' + y.toFixed(1));
      });
      return '<text x="8" y="' + (top + 14) + '" fill="currentColor" font-size="11">' + labels[id] + '</text>' +
        (pts.length ? '<polyline fill="none" stroke="' + colors[si % colors.length] + '" stroke-width="2" points="' + pts.join(' ') + '"></polyline>' : '');
    }).join('');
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
  load();
})();
