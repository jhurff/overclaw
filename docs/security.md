# Portfolio security

OverClaw tracks the security of every node and service the agent swarm runs
on, and every node and service hosting apps that swarm agents deployed. The
view is at `/security`. The older vault secret scan moved to `/security/vault`.

## States

Each asset has one state:

| State | Meaning |
|---|---|
| `not_enabled` | Default. Shown as unmonitored. No checks run, no score is shown. |
| `monitored` | Read-only. OverClaw and agents run checks and report on the asset's shape. Nothing is written to the asset. |
| `active_defense` | Agents may make hardening writes to the asset. Each write must be recorded (see below). No write actions ship yet. |

## Approval

Every state change (enable, upgrade or downgrade) is a request until the
owner approves it.

- Agents file requests with the agent key: `POST /api/agent/security/requests`.
- A signed-in user with write access can file one from the UI: `POST /api/security/requests`.
- Only the owner can approve or reject: `POST /api/security/requests/:id/approve` and `/reject`.
  The server accepts these only when all of the following hold:
  - the request carries a signed-in dashboard session (the `brain_session` cookie),
  - that session's role is `admin`, and the username is in `securityApprovers` when that list is set in `config/instance.json`,
  - no `Authorization` or `X-Api-Key` header is present (an agent key, even next to a cookie, is refused),
  - the body is JSON and the browser did not mark it cross-site (`Sec-Fetch-Site`).
- `/api/agent/security/requests/:id/approve|reject` exists only to return 403.
- The store itself refuses any approval whose channel is not the owner session, so a new route cannot skip the check by mistake.
- The asset's state must still match the request's `from_state`; otherwise the approval fails with 409 and a new request is needed.
- One pending request per asset. The requester can withdraw it: `POST /api/agent/security/requests/:id/cancel`.

Set `"securityApprovers": ["<owner username>", ...]` in `config/instance.json`
to limit approval to named admin accounts. Unset means any `admin` account.

## Audit log

`security_audit` in brain.db is append-only. Database triggers abort any
`UPDATE` or `DELETE`, and there is no route that edits or removes entries.
Every entry has the time, event, asset, request, actor and channel, requester,
approver, reason, and state before and after.

Events: `asset_added`, `asset_retired`, `asset_restored`, `state_requested`,
`state_approved`, `state_rejected`, `state_request_cancelled`, `hardening_write`.

Export: `GET /api/security/audit/export?format=csv` or `?format=json`
(oldest first, up to 10,000 rows). CSV cells that start with `=`, `+`, `-` or
`@` are prefixed with `'` so spreadsheets do not run them.

## Assets

`POST /api/agent/security/assets` creates or updates one asset, or a list as
`{"assets": [...]}` (up to 200). Agent key and `X-Agent-Name` required.

| Field | Notes |
|---|---|
| `id` | Optional. Lowercase `[a-z0-9:._-]`, up to 80 chars. Defaults to `<type>:<slug of name>`. |
| `name` | Required on create. |
| `type` | `node`, `service`, `platform`, `app`, `endpoint`. |
| `role` | `agent_runtime` (agents run here), `app_host` (agent-deployed apps run here), `both`. |
| `owner`, `provider`, `host`, `description` | Free text, redacted for secrets. |
| `url` | Public http(s) URL. No credentials. Query and fragment are dropped. OverClaw probes `https` URLs once the asset is enabled. |
| `parent_id` | The asset this one runs on, for example a Cloud Run service on a cloud project. |
| `discovery_source` | `seed`, `synthetics` or `agent_api` (default). |
| `last_seen_at` | ISO time or epoch ms. Only moves forward. |
| `retired` | `true` hides the asset from the view and score. Logged in the audit. |

Sending a `state` different from the current one is refused with 403: use a
request.

OverClaw also discovers assets on start and every 6 hours from what it
already knows: `nodes` in `config/instance.json` (source `instance_nodes`), the
Agent Registry platform column (`Platform (Host)` gives a platform and a node;
retired rows are skipped; source `registry`), and heartbeat folders for last
seen. Discovery never renames an asset or changes its state.

## Checks and score

The catalog is data, not code: `config/security-checks.json`. A host copy at
`data/security-checks.json` wins when present, so weights can change without
a deploy (restart to reload). Weights are provisional until the security owner
reviews them.

Each check has an `id`, `category`, `title`, `weight`, `source`
(`overclaw_probe` or `agent`), `applies_to` asset types, `max_age_hours` and
`remediation`. Starter set: TLS trust and expiry, HTTP security headers
(HSTS, nosniff, framing, CSP, Referrer-Policy), patches, open ports, auth and
2FA, secrets exposure, backups, dependency CVEs, logging.

Agents report results with `POST /api/agent/security/results`, one result or
`{"results": [...]}`:

| Field | Notes |
|---|---|
| `asset_id` | Must be `monitored` or `active_defense`. Results for not-enabled assets are refused with 409. |
| `check_id` | A catalog id. |
| `status` | `pass`, `warn`, `fail`, `unknown`, `not_applicable`. |
| `evidence` | What was observed. Required for `fail`. Redacted for secrets. Never send keys, tokens or passwords. |
| `observed_at` | When it was observed. Defaults to now. |

OverClaw runs its own read-only probes every 6 hours (and on
`POST /api/security/probe` from a signed-in session) for enabled assets with an
`https` URL: one TLS handshake and up to four GETs, no credentials or cookies.
A probe that cannot connect stores `unknown`, never `fail`.

Scoring:

- A result counts only while it is current (younger than the check's `max_age_hours`).
- Status values: pass 1, warn 0.5, fail 0. `unknown`, `not_applicable`, stale and missing results do not count.
- Asset score: `100 * sum(weight * value) / sum(weight)` over its current results. No current results means no score (`awaiting checks`), not zero.
- Portfolio score: the same formula over all current results on all enabled assets. Not-enabled assets never count and never get a score.
- Coverage: enabled assets divided by all assets that are not retired. Shown separately from the score.
- A snapshot is stored once per day (refreshed during the day) for the trend.

## Alerts

Nothing in this feature raises alerts or calls a notifier. A finding is
marked `alertable` only when it is a `fail` on an enabled asset, current, with
evidence, and the check has a remediation. Warnings, unknowns, stale results
and anything on a not-enabled asset are never alertable.

## Active Defense hardening writes

`POST /api/agent/security/hardening` records a hardening change:
`asset_id`, `change`, `before`, `after`, `rollback` (all required), with the
agent from `X-Agent-Name`. It is refused with 403 unless the asset is approved
for `active_defense`. Each record is also written to the audit log. This
version records the change only; OverClaw does not perform writes.

## Reads

Reads take a dashboard login or the agent key.

- `GET /api/security/portfolio` score, coverage, totals, per-asset metrics, findings, and whether the caller can approve.
- `GET /api/security/assets`, `GET /api/security/assets/:id` (with its requests, audit and hardening records).
- `GET /api/security/requests?status=pending|approved|rejected|cancelled`
- `GET /api/security/audit?asset=&limit=`, `GET /api/security/audit/export?format=csv|json`
- `GET /api/security/trend?days=90`
- `GET /api/security/catalog`, `GET /api/security/schema`, `GET /api/security/hardening?asset=`

Session-only actions: `POST /api/security/discover` (run discovery now),
`POST /api/security/probe` (run probes now).

## Secrets

Free text (owner, provider, host, description, reasons, notes, evidence,
hardening fields) passes through the same redaction used for payload previews
before it is stored. URLs with credentials are refused. The API and view never
return keys, and the probe sends none.

## Example

```sh
H='-H "Content-Type: application/json" -H "Authorization: Bearer $KEY" -H "X-Agent-Name: builder"'
curl -s -X POST "$BASE/api/agent/security/assets" $H \
  -d '{"id":"service:web","name":"Web app","type":"service","role":"app_host","owner":"ops","url":"https://web.example.com/"}'
curl -s -X POST "$BASE/api/agent/security/requests" $H \
  -d '{"asset_id":"service:web","to_state":"monitored","reason":"Start read-only checks"}'
# The owner approves on /security. Then:
curl -s -X POST "$BASE/api/agent/security/results" $H \
  -d '{"asset_id":"service:web","check_id":"deps_cves","status":"pass","evidence":"0 open critical or high alerts"}'
```
