# Swarm monitor latency budget

TASK-20261228-008. The `/swarm` monitor on a phone should load quickly. These four read APIs share one Brain snapshot and report their own speed.

## Endpoints

| Path | Default payload | Cache-Control |
|---|---|---|
| `GET /api/swarm/summary` | Slim snapshot for `/swarm`, `/agents`, `/nodes` | `private, no-cache` |
| `GET /api/swarm/cadence` | Slim job rows | `private, no-cache` |
| `GET /api/swarm/taskboard` | Slim paginated board | `private, no-cache` |
| `GET /api/swarm/flag-ledger` | Ledger counts, rows, and latency | `private, no-store` |

`private` keeps signed-in JSON out of shared caches. `no-cache` lets the browser keep a private copy and revalidate with `If-None-Match`. Flag-ledger stays `private, no-store`, matching the previous policy. `no-store` tells the browser not to keep the body, so it usually will not send `If-None-Match`. The server still sends `ETag` and answers `304` if a client does revalidate. Privacy stays at least as strict as before.

Pass `detail=1` on summary, cadence, or taskboard to restore fields the default diet drops.

## Freshness

The snapshot soft TTL is 45 seconds. After that, or after a write to a path the monitor reads, the next request keeps serving the previous snapshot and rebuilds in the background. Data is never served past 60 seconds. Writes to other Brain paths do not change the stamp. Monitor paths include Routine Pauses, Routine Aliases, Routine Quiet Stops, and Flag Ledger under `03 - Agents/Coordination/`. A new heartbeat shows in routine-health within 60 seconds. Concurrent requests share one in-flight compute. The cache stores Brain-derived monitor data only. Per-user fields such as `canClassify` are added after the cache lookup. The login gate still runs first.

`Accept-Encoding: gzip;q=0` refuses gzip. The server then sends identity, or brotli if the client still accepts `br`.

## Speed

Each of the four endpoints sends `Server-Timing: app;dur=<ms>`. `/api/swarm/flag-ledger` includes `latency` with p50, p95, sample counts, and the budget (p50 300 ms, p95 600 ms). `/swarm` shows the same numbers. A slow warning appears only after p95 is over budget for 3 checks in a row. That warning is display-only and is not written to the flag ledger.

## Deploy

No migration, new environment variable, or scheduler is required. Restart the OverClaw process after deploy. Rollback is `82e4c4db6f82dce1c76c3eb30db79664640b5bdc`.
