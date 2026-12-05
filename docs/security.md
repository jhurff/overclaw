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
| `active_defense` | Agents may make catalog hardening writes to the asset. Each write must be recorded (see below). Requires `monitored` first. No write actions ship yet. |

## Approval

Every state change (enable, upgrade or downgrade) is a request until the
owner approves it.

- Agents file requests with the agent key: `POST /api/agent/security/requests`
  or `POST /api/agent/security/assets/:id/enable-request` (`to_state` defaults to `monitored`).
- A signed-in user with write access can file one from the UI: `POST /api/security/requests`
  or `POST /api/security/assets/:id/enable-request`.
- `active_defense` can only be requested for an asset that is already `monitored`.
- Only the owner can approve or reject: `POST /api/security/requests/:id/approve` and `/reject`,
  or `POST /api/security/approvals/:id` with `{"decision":"approve"}` or `{"decision":"deny"}`.
  The server accepts these only when all of the following hold:
  - the request carries a signed-in dashboard session (the `brain_session` cookie),
  - that session's role is `admin`, and the username is in `securityApprovers` when that list is set in `config/instance.json`,
  - no `Authorization` or `X-Api-Key` header is present (an agent key, even next to a cookie, is refused),
  - the body is JSON and the browser did not mark it cross-site (`Sec-Fetch-Site`).
- `/api/agent/security/requests/:id/approve|reject` and `/api/agent/security/approvals/:id` exist only to return 403.
- The store itself refuses any approval whose channel is not the owner session, so a new route cannot skip the check by mistake.
- The asset's state must still match the request's `from_state`; otherwise the approval fails with 409 and a new request is needed.
- One pending request per asset. The requester can withdraw it: `POST /api/agent/security/requests/:id/cancel`.

Set `"securityApprovers": ["<owner username>", ...]` in `config/instance.json`
to limit approval to named admin accounts. Unset means any `admin` account.

## Audit log

`security_audit` in brain.db is append-only. Database triggers abort any
`UPDATE` or `DELETE`, and there is no route that edits or removes entries.

Each entry is stored as a record in the catalog audit schema and chained:
`prev_hash` is the previous entry's hash and `hash` is SHA-256 of the
record's canonical JSON (sorted keys, without `hash`). Entries written before
the chain existed are mapped from their columns and hashed in order, so the
first chained entry commits to all of them.

| Field | Notes |
|---|---|
| `id` | ULID (older entries keep their original id). |
| `ts`, `ts_utc` | Local time with offset (America/New_York), and UTC. |
| `event_type` | `asset.added`, `asset.merged`, `asset.retired`, `asset.restored`, `enablement.requested`, `enablement.approved`, `enablement.denied`, `enablement.revoked`, `enablement.cancelled`, `action.executed`, `catalog.loaded`. |
| `actor` | `{kind: human, agent or system, name, via, session_ref}`. `session_ref` is a short hash of the login session, never the token. |
| `approval` | On approvals: `{approved_by, approved_at, mode, expires_at, approval_ref, scope}`. |
| `asset_id`, `asset_type`, `from_state`, `to_state`, `action_id`, `preconditions`, `change`, `result` | As in the catalog schema. `result.status` is `success`, `denied` or `n/a`. |
| `request_id`, `requested_by`, `reason`, `detail` | Extra context. |

- Export: `GET /api/security/audit/export?format=csv` or `?format=json` (oldest
  first). JSON includes the chain check. CSV cells that start with `=`, `+`,
  `-` or `@` are prefixed with `'` so spreadsheets do not run them.
- Verify: `GET /api/security/audit/verify` recomputes the chain and reports
  the first broken entry, if any. The view shows the result.

## Assets

`POST /api/agent/security/assets` creates or updates one asset, or a list as
`{"assets": [...]}` (up to 200). Agent key and `X-Agent-Name` required.

| Field | Notes |
|---|---|
| `id` | Optional. `[A-Za-z0-9:._-]`, up to 80 chars. Defaults to `<type>:<slug of name>`. |
| `name` | Required on create. |
| `type` | `node`, `service`, `platform`, `app`, `endpoint`, or any `asset_types` id in the loaded catalog. |
| `role` | `agent_runtime` (agents run here), `app_host` (agent-deployed apps run here), `both`. |
| `tier`, `in_scope`, `wave` | Tier 1 to 3 (scoring weight), whether the asset counts toward coverage, and its rollout wave. Catalog assets get these from the catalog. |
| `owner`, `provider`, `host`, `description` | Free text, redacted for secrets. |
| `url` | Public http(s) URL. No credentials. Query and fragment are dropped. OverClaw probes `https` URLs once the asset is enabled. |
| `parent_id` | The asset this one runs on. |
| `discovery_source` | `seed`, `synthetics` or `agent_api` (default). |
| `last_seen_at` | ISO time or epoch ms. Only moves forward. |
| `retired` | `true` hides the asset from the view and score. Logged in the audit. |

Sending a `state` different from the current one is refused with 403: use a
request.

Catalog assets are imported at start and whenever the catalog file changes:
missing ones are added as `not_enabled` (source `catalog`), existing ones get
the catalog's name, type, owner, tier, scope, wave, notes and metadata.
Import never changes state.

Duplicates are folded with `POST /api/agent/security/assets/merge`
(`{"from": "<id>", "to": "<id>"}` or `{"merges": [...]}`). The target keeps its
id; it keeps the oldest non-catalog discovery source and all history, and the
source id becomes an alias, so discovery and agents still using it land on
the target. Both assets must be in the same state, and the source must have
no pending request (merge the other way instead). A merge never changes state.

OverClaw also discovers assets on start and every 6 hours from what it
already knows: `nodes` in `config/instance.json` (source `instance_nodes`), the
Agent Registry platform column (`Platform (Host)` gives a platform and a node;
retired rows are skipped; source `registry`), and heartbeat folders for last
seen. Discovery never renames an asset or changes its state.

## Check catalog

The catalog follows the schema `overclaw.security.catalog/1`. OverClaw loads
`data/security-catalog.json` when present (set `OVERCLAW_SECURITY_CATALOG` to
use another path), otherwise the example in `config/security-checks.json`.
Keep your real catalog on the host: it usually names hosts, accounts and
people. It is re-read every 6 hours, or on restart.

A catalog has `asset_types`, `checks`, `assets`, `exceptions`,
`active_defense_actions` and optional `scoring` overrides (caps and tier
weights). Each check has `id`, `name`, `applies_to` (asset types or `all`),
an optional `applies_when` predicate on asset metadata (`key=value`,
`key!=value`, `key in (a, b)`; a missing key means the check does not apply),
`weight`, `critical`, an optional `critical_when`, `frequency_seconds`,
`soc2`, `nist_csf`, `nist_ai_rmf`, `source` (`direct`, `attestation`,
`vanta`), and pass, warn and fail criteria. The asset detail view shows each
check's SOC 2 and NIST mapping.

Agents report results with `POST /api/agent/security/results`, one result or
`{"results": [...]}`:

| Field | Notes |
|---|---|
| `asset_id` | Required (400 without it). Must be `monitored` or `active_defense`, otherwise 409. |
| `check_id` | A catalog id that applies to the asset's type. |
| `status` | `pass`, `warn`, `fail`, `excepted`, `unknown`, `n_a`. |
| `evidence` (or `evidence_summary`) | What was observed. Required for `fail` (400 without it, checked before the asset's state). Redacted. Never send keys, tokens or passwords. |
| `exception_id` | Required for `excepted`; must be a catalog exception that covers the check. |
| `collected_at` (or `observed_at`) | When it was read. Defaults to now. |
| `read_source` | Where the read ran (for example `box`, `mbp`). |
| `critical` | `true` when the check's `critical_when` condition holds. |
| `evidence_hash` | Optional; used in the alert dedupe key. |

OverClaw reads some checks itself, for enabled assets with an `https` URL,
mapped by each check's `runner` (or by id: `WEB-01` certificate expiry,
`WEB-03` HTTP to HTTPS redirect, `WEB-04` HSTS, `WEB-05` security headers,
`WEB-06` version disclosure), plus `enablement_integrity` (`BRAIN-07`): every
enabled asset has a matching approval in the audit log. Full runs every 6
hours and on `POST /api/security/probe`; checks with a frequency of 1 hour or
less every 15 minutes. One TLS handshake, one plain http GET and up to four
https GETs, no credentials or cookies. A read that cannot connect is
`unknown`, never `fail`.

## Score and coverage

- Credit: pass 1, warn 0.5, excepted 0.5, fail 0. `unknown` and stale results earn nothing; `n_a` is left out.
- Fresh: `now - collected_at <= 2 x frequency_seconds`. Older is unknown, shown greyed, and never alerts.
- Asset: known = `100 * sum(weight * credit) / sum(weight)` over fresh results; floor = the same over all applicable weight; confidence = evaluated weight / applicable weight.
- Caps: a fresh fail on a critical check (or one flagged by `critical_when`) caps the asset at 59; two fails of weight 8 or more at 69; one at 79. Warn and excepted never cap.
- Effective asset score: capped known score, or the capped floor marked provisional when confidence is under 0.6. No fresh results means no score ("awaiting checks"), not zero.
- Bands: 90 and up good, 75 to 89 fair, 60 to 74 weak, under 60 poor.
- Portfolio: `sum(tier weight * effective) / sum(tier weight)` over in-scope enabled assets with a score, tier 1 = 3, tier 2 = 2, tier 3 = 1 (unset = 1). Capped at 69 when any tier 1 asset is at 59 or below.
- Coverage, shown apart from the score: asset coverage = in-scope enabled / in-scope (also tier weighted); check coverage = fresh results / checks applicable to enabled assets.
- A snapshot is stored once per day (refreshed during the day) for the trend.

## Alerts

Nothing in this feature calls a notifier. A finding is `alertable` only when
it is a fresh `fail` on an enabled asset, on a critical check or one of weight
7 or more, and the previous result for the same check was also a fresh `fail`
read at least 5 minutes earlier (the second read). When a probe run finds a
fail, OverClaw schedules one confirming read of that asset 6 minutes later.
Findings carry `alert_key` (`asset|check|evidence_hash`) for dedupe.
Warnings, excepted and unknown results are never alertable.

## Active Defense hardening writes

The catalog's `active_defense_actions` are shown on the page and in each
asset's detail. None are built; each would need its own owner approval.

`POST /api/agent/security/hardening` records a hardening change:
`asset_id`, `change`, `before`, `after`, `rollback` (all required) and an
optional catalog `action_id`, with the agent from `X-Agent-Name`. It is
refused with 403 unless the asset is approved for `active_defense`. Each
record is also written to the audit log as `action.executed`.

## Reads

Reads take a dashboard login or the agent key.

- `GET /api/security/portfolio` score, band, cap, coverage, totals by state, type, tier and wave, per-asset metrics, findings, and whether the caller can approve.
- `GET /api/security/score` the same without findings and with a short asset list.
- `GET /api/security/assets`, `GET /api/security/assets/:id` (per-check results with SOC 2 and NIST mapping, catalog actions, requests, audit and hardening records). Aliases resolve.
- `GET /api/security/requests?status=pending|approved|rejected|cancelled`
- `GET /api/security/audit?asset=&limit=`, `GET /api/security/audit/export?format=csv|json`, `GET /api/security/audit/verify`
- `GET /api/security/trend?days=90`
- `GET /api/security/catalog`, `GET /api/security/schema`, `GET /api/security/hardening?asset=`

Session-only actions: `POST /api/security/discover` (run discovery now),
`POST /api/security/probe` (run probes now).

## Secrets

Free text (owner, provider, host, description, reasons, notes, evidence,
hardening fields) passes through the same redaction used for payload previews
before it is stored. URLs with credentials are refused. The API and view never
return keys, and the probe sends none.

Host notes, the asset `host` (Where) field, `owner`, `provider`, private or
tailnet URLs, catalog exception text, Active Defense action details
(commands, rollback, blast radius, preconditions), check how-to text
(`reads`, `criteria`, `notes`), asset `description` / `verification` /
`metadata`, finding remediation, hardening write payloads (`change`,
`before`, `after`, `rollback`) and the same fields on audit records are
returned only to the owner signed in as admin, with no agent key on the
request. Evidence, request reasons and other free text that contain a
private or tailnet address or an SSH command are omitted too. Public
http(s) URLs stay. Viewers, editors and agent keys still see names, types,
tiers, states, scores, coverage, check ids and mappings; the redacted
fields are omitted and `notes_visible` is false. Posting results is
unchanged.

## Example

```sh
H='-H "Content-Type: application/json" -H "Authorization: Bearer $KEY" -H "X-Agent-Name: builder"'
curl -s -X POST "$BASE/api/agent/security/assets" $H \
  -d '{"id":"service:web","name":"Web app","type":"service","role":"app_host","owner":"ops","url":"https://web.example.com/"}'
curl -s -X POST "$BASE/api/agent/security/requests" $H \
  -d '{"asset_id":"service:web","to_state":"monitored","reason":"Start read-only checks"}'
# The owner approves on /security. Then:
curl -s -X POST "$BASE/api/agent/security/results" $H \
  -d '{"asset_id":"service:web","check_id":"DEP-01","status":"pass","evidence":"0 open critical or high alerts","read_source":"box"}'
```
