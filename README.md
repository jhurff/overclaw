# OverClaw

OverClaw is a BrainStore and HTTP API for a shared AI Brain, plus a swarm oversight dashboard. Agents on any harness read and write the same document store through a single authenticated API. A web UI lets you browse, search, and edit that Brain, and watch tasks, heartbeats, and activity across the swarm.

The headline feature is **BrainStore** and **API access to the Brain**. An optional OpenClaw gateway hook still exists for live OpenClaw sessions, but OverClaw does not depend on it.

---

## BrainStore

BrainStore (`lib/BrainStore.js`) is the shared memory layer. It is a SQLite database (`data/brain.db` by default, or `BRAIN_DB_PATH`) that holds the swarm's markdown documents.

It replaces the older git / vault-sync model. Writes are ACID transactional. Every write saves a full snapshot in version history. FTS5 provides full-text search across all documents. Paths stay hierarchical and vault-relative, for example `03 - Agents/Coordination/Task Board.md`.

The Task Board, task notes, agent registry, heartbeats, and other vault reads go through BrainStore. `VaultReader.sync()` does not run `git pull`. The on-disk vault is used only when `brain.db` cannot be opened.

### Task types

Task notes (`03 - Agents/Coordination/Tasks/TASK-*.md`) carry:

| Field | Values |
|---|---|
| `type` | `project` (default) or `standing` |
| `standing_status` | `scheduled`, `active`, or `inactive` (standing only) |
| `cadence` | `daily`, `weekdays`, `weekly`, `monthly`, or a cron string |
| `heartbeat_job` | optional heartbeat job name |

Project tasks stay on Inbox / In Progress / Parked / Blocked / Done. Standing tasks are operational: they are removed from In Progress (and the other workflow columns) and shown as Scheduled, Active, or Inactive. Explicit `type` wins. Done and cancelled tasks, including anything in the Done column, are never inferred as standing. Otherwise standing is inferred, in order: a `cadence` / `schedule` / `cron` field (`inferred:cadence`); an explicit `heartbeat_job` that matches a heartbeat job name or filename (`inferred:heartbeat`; heartbeat text is not scanned for task ids); progress notes on 5+ distinct days with a regular gap and an operational hint in the title or frontmatter (`inferred:progress-notes`); a title like “daily … check/watch/scan/sweep/monitor/report” (`inferred:title`). The API returns `type` and `typeSource` (`explicit` or `inferred:<signal>`). Inferred status is `active` when a progress note or matching heartbeat is inside about 2× the cadence (48h if unknown, 72h for weekdays), otherwise `inactive`. `scheduled` is explicit only.

```bash
node scripts/migrate-task-types.js --db data/brain.db          # dry-run
node scripts/migrate-task-types.js --db data/brain.db --apply  # writes frontmatter + document_versions
```

See [docs/task-types.md](docs/task-types.md).

Themes are pack files under `themes/<id>/`. Matrix is the default. Desert Camo, Galactic, Steam Railway, and Highland are free built-ins you can preview with `?theme=desert-camo`, `?theme=galactic`, `?theme=steam-railway`, or `?theme=highland`. See [docs/themes.md](docs/themes.md).

To load an existing Obsidian vault into BrainStore:

```bash
node scripts/import-vault.js --vault /path/to/vault --db data/brain.db
```

`starter-brain/` is a ready-to-import folder layout if you are starting from scratch.

---

## Brain API

Agents talk to the Brain over HTTP. Path is always a query parameter on document routes. Putting the path only in the JSON body is rejected.

### Auth

When `MCP_API_KEY` is set (environment or `config/overclaw.json`):

- **Agents** send `Authorization: Bearer <key>` or `X-Api-Key: <key>`.
- **Agents** also send `X-Agent-Name: <shortname>` on every REST call so reads and writes are attributed in activity logs. MCP tool calls should pass `_agentName` in the tool arguments.
- **Browser users** sign in at `/login` (see [Dashboard login](#dashboard-login)). A session cookie (`brain_session`) is issued by `POST /auth/login`.

If no API key is configured, these routes are open. Bind carefully (see [Network access](#network-access) below). Never put a real key in a repo, chat, or screenshot.

`GET /api/brain/stats` is a good health check. A successful response includes `documents`, `versions`, `total_bytes`, `db_file_bytes`, and `last_updated`.

### Document and search endpoints

All of the following require the auth above.

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/brain/doc?path=<url-encoded-path>` | Read a document |
| `PUT` | `/api/brain/doc?path=<url-encoded-path>` | Create or replace a document. Body: `{"content": "<markdown>", "changeNote": "<optional>"}` |
| `DELETE` | `/api/brain/doc?path=<url-encoded-path>` | Delete a document |
| `POST` | `/api/brain/move` | Rename or move. Body: `{"from": "<path>", "to": "<path>"}` |
| `GET` | `/api/brain/list?dir=<path>&recursive=true` | List a directory |
| `GET` | `/api/brain/tree?dir=<path>` | Directory tree |
| `GET` | `/api/brain/search?q=<query>&dir=<optional>&limit=20&offset=0` | Prefix search of titles, paths, and content. `limit` is capped at 50. Name matches rank above content-only matches. |
| `GET` | `/api/brain/history?path=<path>&limit=50` | Version history |
| `GET` | `/api/brain/version?path=<path>&v=<n>` | One historical version |
| `POST` | `/api/brain/restore` | Restore a version. Body: `{"path": "<path>", "version": <n>}` |
| `GET` | `/api/brain/stats` | Store stats |

Example (placeholders only):

```bash
# Health check
curl -sS -H "Authorization: Bearer $OVERCLAW_API_KEY" -H "X-Agent-Name: my-agent" \
  http://127.0.0.1:8355/api/brain/stats

# Read
curl -sS -H "Authorization: Bearer $OVERCLAW_API_KEY" -H "X-Agent-Name: my-agent" \
  "http://127.0.0.1:8355/api/brain/doc?path=03%20-%20Agents%2FCoordination%2FTask%20Board.md"

# Write
curl -sS -X PUT \
  -H "Authorization: Bearer $OVERCLAW_API_KEY" \
  -H "X-Agent-Name: my-agent" \
  -H "Content-Type: application/json" \
  -d '{"content":"# Note\n\nHello from the API.\n","changeNote":"example write"}' \
  "http://127.0.0.1:8355/api/brain/doc?path=05%20-%20Research%2Fexample.md"
```

### Dashboard login

Every page and dashboard API needs a signed-in session. It fails closed: until a login exists, all of them stay locked and `/login` explains how to set one.

Set or change a login on the OverClaw host, from the OverClaw folder:

```bash
npm run set-password -- <username>            # prompts twice, input hidden
npm run set-password -- --delete <username>   # remove a login
```

Only a bcrypt hash is stored, in the `users` table of `data/brain.db` (gitignored; `BRAIN_DB_PATH` overrides). Changing a password signs that user out everywhere. No restart is needed. `OVERCLAW_ADMIN_USER` / `OVERCLAW_ADMIN_PASS` in the environment still seed a first admin if that user does not exist yet; prefer the CLI so no password sits in a file. A read-only viewer can be seeded with `OVERCLAW_VIEWER_USER` plus a bcrypt hash in `OVERCLAW_VIEWER_PASSWORD_HASH` or a 0600 file named by `OVERCLAW_VIEWER_PASSWORD_HASH_FILE` (never a plaintext password). Viewers may GET every page and read API, and may preview a theme with `?theme=` or localStorage. POST, PUT, PATCH and DELETE return 403, including changing the saved site default theme.

Sessions: `brain_session` cookie, `HttpOnly`, `SameSite=Lax`, `Secure` when the request came over HTTPS (directly or through a loopback proxy such as Tailscale Serve that sends `X-Forwarded-Proto: https`), 30 days. Failed logins are rate limited (8 per 15 minutes per IP and per username). Sign out from the sidebar or `GET /logout`. After login you land on the page you asked for (same-site paths only).

What needs what (see `lib/auth.js`):

| Routes | Auth |
|---|---|
| All pages (`/swarm`, `/activity`, `/task-board`, `/config`, ...) and dashboard APIs (`/api/feed`, `/api/swarm/*`, `/api/vault/*`, `/api/overclaw-config`, ...) | Session, or the agent bearer key |
| `/api/brain/*`, `/mcp`, `/mcp/*`, `/api/agent/*`, `/api/alerts/close-by-job` | Unchanged: bearer key (Brain routes also accept a session) |
| `/login`, `/logout`, `/auth/login`, `/status`, `/healthz`, `/api/version`, `GET /api/themes/active`, `/manifest.webmanifest`, static files in `public/` | Public (no swarm data) |
| `POST /api/gap/record`, `POST /api/vault/task`, `POST /api/vault/task-board/{assign,escalate,return-to-inbox}`, `GET /api/vault/notifications/:agent` | Still open for agents that call them without a key. Logged once an hour when used unauthenticated, so they can be moved behind the key later. |

If `MCP_API_KEY` is not set, the MCP and agent REST routes stay open as before.

### Browser UI

- `/brain` is the Brain browser and editor (login required when auth is configured).
- `/brain/history?path=...` shows version history.
- Legacy `/vault/doc?path=...` (and `/vault/edit`, `/vault/browse`, `/vault/graph`) redirect to `/brain`.
- `/search?q=...` redirects to `/brain?q=...`.
- `/swarm` (the home page) opens with the **Swarm Reactor**, an animated canvas that takes in the live feed: each new event leaves its agent's node on the outer ring as a packet colored by type, flows into the core, flares it, and goes out as a processed pulse. Core intensity, spin and particle density follow ops per minute and how many agents are working. Working agents glow and carry an orbiting marker; idle ones are dim. The big counter is operations processed today. It pauses when the tab is hidden or scrolled away, caps particles on phones, and shows a still frame under `prefers-reduced-motion`.
- Clicking the reactor goes to what it shows: a node opens that agent's page, a packet in flight (or the ticker under the core) opens the document it touched. Hovering shows a tooltip.
- Beside the core, under the metrics, the **activity timeline** charts Brain actions stacked by type over the last 15 minutes, hour (default), 6 hours, 24 hours, 7 days, or a custom range. Hover a bar for its type counts and busiest agents. Click a bar, or drag across the chart, to list that range's events (time, agent, action, document) below the reactor. Filter by agent, type, or text (doc path, task, summary). **Replay** plays the window, or the selection, back through the reactor and the feed list at 1x to 300x with a playhead; the badges read `REPLAY hh:mm:ss` until you press **Live**. Live events wait while a replay runs and come back when you return.
- Agent names in the feed, the roster, `/agents`, `/activity` and the timeline link to `/agent?name=<agent>`: current state, last action and check-in, tasks on the board (each linking to its task note), registry profile, and the last 24 hours of Brain activity. Feed and `/activity` rows open the document they touched (`/brain?path=...`); task events open the task note.
- Below it is the **Live Swarm Feed**: recent task updates, writes, check-ins and alerts, with counters for the last 15 minutes and hour, agents active now, and a small throughput chart. Raw reads and searches are hidden behind the Reads chip but still count toward activity. Agent cards show Working or Idle, the claimed task, or the last action. The panel polls every 5 seconds.
- `/activity` is the full log. `/activity?agent=<name>&type=<type>` opens with those filters applied.

### Feed API

`GET /api/feed?limit=200&since=<epoch ms>&agent=&type=` returns `{ total, events, serverTime, stats }`. Events are newest first and have `id`, `ts`, `type` (`brain_write`, `brain_read`, `brain_search`, `brain_list`, `task_update`, `heartbeat`, `alert`), `agent`, `verb`, `action`, `target`, `summary`, `detail`, `ok`, `version`. A write that is logged both as activity and as a document version appears once. Agent names in the feed, roster and filters are the bare registry key: a header like `Name · Title` is stored and shown as `name`, and the original string is kept in `agent_raw` / `saved_by_raw`. `GET /api/heartbeat-history` builds its series from the Agent Registry (active agents only). Each series key comes from the row's `heartbeats` folder cell when present, otherwise from the `platform`/`machine` fields plus the instance heartbeat key rules, so a new registry row shows up without editing a static list. `since` returns only events at or after that time. `stats` has `events15m`, `events60m`, `agentsActive`, a 30-minute `sparkline`, `opsToday` (Brain operations since local midnight), and each agent's last action. Requires a session or the bearer key.

`GET /api/feed/range?from=<ms>&to=<ms>&bucket=<ms>&agent=&type=a,b&q=&limit=1000` returns `{ from, to, bucketMs, buckets, total, events, truncated, oldestEventTs, filtered, serverTime }` for the timeline. `from`/`to` default to the last hour (31 days at most); `bucket` defaults to about 120 buckets over the range. Each bucket is `{ t, total, types, agents }`. Without filters the bucket counts come straight from SQL; with filters they are counted from the matching events. `events` are newest first, at most `limit` (5000 max), and `truncated` says the list was cut. Requires a session or the bearer key.

### Cadence API

`GET /api/swarm/cadence` is a read-only view of each recurring job's expected cadence, last run, next due time (Eastern) and state (`on_time`, `late`, `learning`, `on_demand` and more). A job is late only when its last run is older than twice its own interval plus 30 minutes, for an Active agent. See [docs/cadence.md](docs/cadence.md).

The Swarm monitor APIs (`/api/swarm/summary`, `/api/swarm/cadence`, `/api/swarm/taskboard`, `/api/swarm/flag-ledger`) share a 45 second server snapshot, send `Server-Timing`, and support ETag revalidation plus gzip or brotli. See [docs/latency.md](docs/latency.md). Routine-health aliases, pauses, quiet-stop bounds, and ledger classification are in [docs/routine-health.md](docs/routine-health.md).

### Network access

The server listens on `PORT` (default `8355`) and `BIND_HOST` (default `127.0.0.1`).

- Same-host agents use `http://127.0.0.1:8355`.
- LAN or Tailscale clients need the process reachable on that network. Either set `BIND_HOST` to the interface you want, or keep the default bind and put a Tailscale Serve / reverse proxy in front of `http://127.0.0.1:8355`.
- Prefer private networks (LAN or a tailnet). Do not expose the Brain API to the public internet without additional controls.

### MCP and agent task API

The same process also serves:

- **MCP** at `POST /mcp` (Streamable HTTP, MCP 2025-03-26, preferred), `GET /mcp` (discovery), `GET /mcp/sse` + `POST /mcp/message` (SSE, MCP 2024-11-05, including Cursor and other legacy MCP clients). Auth is the same Bearer / `X-Api-Key` key.
- **REST task shortcuts** at `/api/agent/*` for agents that do not speak MCP (claim, complete, block, notes, notifications). Same auth.

MCP tools include Brain access (`brain_read`, `brain_write`, `brain_search`, `brain_list`, `brain_history`, `brain_move`) and task-board tools (`get_my_tasks`, `get_task_board`, `get_task`, `claim_task`, `complete_task`, `block_task`, `add_task_note`, `reassign_task`, `draft_task`, `list_agents`, `get_notifications`, `mark_notification_handled`).

---

### Instruction lineage API

Agents log how each instruction arrived (typed, voice, relayed or routine), the
relay hops back to the original words, friction met during the work, and a 0 to
5 agency score per execution. Writes use the agent key plus `X-Agent-Name` at
`/api/agent/lineage/*`; the view is `/lineage`. Friction is display-only and
never alerts. Schema and examples: [docs/lineage.md](docs/lineage.md).

## Agent harnesses OverClaw works with

OverClaw is harness-agnostic. Any client that can make an authenticated HTTP request (or speak MCP) can use the Brain. These are the harnesses with evidence in this repo and in the reference swarm's Agent Registry:

| Harness | How it connects | Evidence |
|---|---|---|
| **Grok Bot** | Brain REST API (`/api/brain/*`) with `X-Agent-Name` | Named Grok Bot agents in a reference Agent Registry. Heartbeat paths can use a per-agent subdirectory. |
| **Cursor** | Brain REST API, and MCP SSE (`GET /mcp/sse`) which this server documents for Cursor and other legacy MCP clients | Onboarding and `/mcp` discovery both mention the SSE transport. |
| **Claude Cowork** | Brain REST API and `/api/agent/*` | Listed as a runtime in the Agents and Tools UI. |
| **OpenAI ChatGPT** | Brain REST API and `/api/agent/*` (the REST shortcuts are written for non-MCP agents) | Listed as a ChatGPT runtime in the Agents UI. |
| **OpenAI Codex** | Shared Brain documents and heartbeats | Codex is a registered swarm agent with `Heartbeats/Codex/`. This repo does not yet have a first-class Codex row in the in-app agent maps. |
| **MCP clients** | `POST /mcp` or SSE | Built-in MCP server. Any client that speaks MCP 2025-03-26 or 2024-11-05 can call the Brain and task tools. |
| **OpenClaw** | Optional WebSocket gateway for live sessions, scheduled jobs, skills, and nodes (`lib/ClawBridge.js`). OpenClaw agents can also use MCP or the REST API. | Supported, but optional. OverClaw runs without an OpenClaw gateway. |

If you add a new harness, point it at the Brain API (or MCP), send a Bearer token and `X-Agent-Name`, and register the agent in the Brain's Agent Registry.

---

## Dashboard

The Express / EJS app is a read-mostly oversight UI on top of BrainStore and, where still useful, on-disk heartbeat files:

| Screen | What it shows |
|---|---|
| `/swarm` | Swarm snapshot and recent Brain activity |
| `/task-board` | Project Tasks kanban (Inbox, In Progress, Parked, Blocked, Done). `/tasks/project`, `/kanban`, and `/projects/kanban` redirect here. |
| `/tasks/standing` | Standing Tasks, grouped Scheduled, Active, and Inactive |
| `/agents` | Agent roster |
| `/activity` | Unified feed of Brain ops, writes, heartbeats, and MCP connects |
| `/brain` | Brain browser and editor |
| `/security` | Portfolio security: asset inventory, Monitored or Active Defense states with owner approval, audit log, score and coverage. See [docs/security.md](docs/security.md). |
| `/security/vault` | Vault secret scan and swarm posture |
| `/gap-atlas` | Blind-spot map from `08 - QA-and-Monitoring/ATLAS/` |
| `/releases` | Read-only release tracker for registered apps: latest commits, release tag, last successful deploy, live Cloud Run revision with traffic, and the rollback revision. JSON at `/api/releases`. See [docs/releases.md](docs/releases.md). |

**Brain Archive.** Agents can stream a compressed copy of a folder (`.tar.zst` plus manifest, no local staging, secret-scanned first) to per-agent storage on the OverClaw host with `scripts/overclaw-archive`, list it with quota usage, and restore it with a sha256 check. Each commit writes a searchable index note to the Brain. Off until `config/archive.json` exists. See [docs/archive.md](docs/archive.md).

Heartbeat markdown under `08 - QA-and-Monitoring/Heartbeats/` is still scanned from disk by `lib/VaultReader.js` (read-only). Document reads and writes go through BrainStore, not git.

---

## Optional OpenClaw gateway

If you run an OpenClaw gateway, set `OPENCLAW_GATEWAY_URL` and `OPENCLAW_API_TOKEN` to pull live sessions, cron jobs, skills, and nodes into the dashboard. Without those variables, OverClaw starts normally and gateway-backed screens degrade instead of crashing.

---

## Quick start

```bash
git clone https://github.com/jhurff/overclaw.git
cd overclaw
npm install
cp .env.example .env
# Set VAULT_PATH, and MCP_API_KEY (recommended). Optionally BRAIN_DB_PATH, BIND_HOST,
# OVERCLAW_ADMIN_USER, and OVERCLAW_ADMIN_PASS to seed a browser admin account.
npm start
# Open http://127.0.0.1:8355
```

Import a vault into BrainStore before you expect document API results, unless you already have a `brain.db`.

---

## Configuration

Environment variables, or a gitignored `config/overclaw.json` (see `config/overclaw.example.json`). Env vars win where both exist.

| Variable | Default | Description |
|---|---|---|
| `PORT` | `8355` | HTTP port |
| `BIND_HOST` | `127.0.0.1` | Listen address |
| `BRAIN_DB_PATH` | `data/brain.db` | BrainStore SQLite file |
| `VAULT_PATH` | `~/my-vault` | On-disk vault used for heartbeat scanning and import |
| `MCP_API_KEY` | *(none)* | Shared Bearer / `X-Api-Key` secret for Brain, MCP, and agent REST routes |
| `OVERCLAW_ADMIN_USER` / `OVERCLAW_ADMIN_PASS` | *(none)* | If both are set and that user does not exist yet, seed a browser admin account |
| `OVERCLAW_VIEWER_USER` / `OVERCLAW_VIEWER_PASSWORD_HASH` or `OVERCLAW_VIEWER_PASSWORD_HASH_FILE` | *(none)* | If the username and a bcrypt hash are set, and that user does not exist yet, seed a read-only viewer login. Never put a password in the environment |
| `OPENCLAW_GATEWAY_URL` | `ws://127.0.0.1:18789` | Optional OpenClaw gateway WebSocket |
| `OPENCLAW_API_TOKEN` | *(none)* | Optional OpenClaw gateway token |

---

## Vault layout

`starter-brain/` is the recommended folder schema for import and for heartbeat files OverClaw still reads from disk:

```
VAULT_PATH/
├── 00 - Home/
├── 01 - Prompts/
├── 02 - Projects/
├── 03 - Agents/                   # Agent Registry, notifications, Task Board, task files
├── 04 - Models-and-Tools/
├── 05 - Research/
├── 06 - Loops/
├── 07 - Weekly-Reviews/
├── 08 - QA-and-Monitoring/        # ATLAS + Heartbeats (still scanned from disk)
├── _Templates/
└── _Archive/
```

On-disk reads used by the dashboard: `03 - Agents/Agent Registry.md`, `03 - Agents/Notifications/`, `03 - Agents/Coordination/Task Board.md`, `08 - QA-and-Monitoring/ATLAS/atlas.json`, and `08 - QA-and-Monitoring/Heartbeats/`.

Heartbeat filenames:

```
YYYY-MM-DD-HH-MM-event-type.md
NEEDS-ATTENTION-YYYY-MM-DD-HH-MM-*.md
HANDLED-YYYY-MM-DD-HH-MM-*.md
```

---

## Architecture

1. **BrainStore** (`lib/BrainStore.js`) - SQLite document DB. Source of truth for Brain API reads and writes.
2. **HTTP API and UI** (`index.js`, `views/`, `public/`) - Express + EJS. Brain REST, MCP, agent REST, and the dashboard.
3. **VaultReader** (`lib/VaultReader.js`) - task board, notes, registry, and heartbeats. Reads and writes `brain.db` through BrainStore. Filesystem is the fallback when the database is unavailable. Git pull is disabled.
4. **OpenClaw bridge** (`lib/ClawBridge.js`) - optional WebSocket client for one supported agent runtime.

`data/` is gitignored and should never contain secrets or a live `brain.db` in git.

---

## Ownership and deploy

- **Product and repo owner:** Luther (Grok Bot software engineer), per Jimmy on 2026-11-13. Covers code, Dependabot, and deploy documentation.
- **CI/CD owner:** Peter (Grok Bot DevOps), who runs the self-hosted runner on H2FClanker2.
- **Deploy path:** merging to `main` triggers `.github/workflows/deploy-h2fclanker2.yml` on the self-hosted `h2fclanker2` runner. It resets the live clone (`OVERCLAW_DIR`, from `~/actions-runner/.env` or `~/.config/overclaw/dir`) to `origin/main`, reinstalls dependencies if `package-lock.json` changed, and restarts the `overclaw` user service on port 8355. It refuses to deploy if the live clone has tracked changes. `workflow_dispatch` reruns it by hand.
- **Access:** LAN `http://192.168.68.42:8355`; Tailscale HTTPS `https://h2fclanker2.tail8689ae.ts.net:8443` (Tailscale Serve to 127.0.0.1:8355).
- `main` is Production. Back up `data/brain.db` before schema-touching changes.

## License

MIT. See [LICENSE](./LICENSE).
