# Spend view

Signed-in `/spend` reads daily Brain snapshots and shows budgets, actuals, forecasts, and history.

- Snapshots: `08 - QA-and-Monitoring/Spend/YYYY-MM-DD.md`
- Schema: `overclaw-spend/1` in the first fenced `json` block
- API: `GET /api/spend?days=30&entity=all&date=` behind the login gate, `Cache-Control: private, no-store`
- Privacy: `neon_gpt` and any `get_practical_tech` stream are Jimmy-only. `stripPrivateStreams(payload)` drops them and recomputes rollups. `/spend` and `/api/spend` are not on the demo allowlist.
- Bad or missing snapshots return HTTP 200 with warnings, never a 500.
