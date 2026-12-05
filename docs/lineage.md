# Instruction lineage, friction and agency

OverClaw records how each instruction reached an agent, every relay hop back to
the original words, the friction an agent hit while doing the work, and how
much latitude it took. The view is at `/lineage`.

Friction is display-only. Writing a friction entry never raises an alert, a
heartbeat warning or a notification.

## Auth

Writes go to `/api/agent/lineage/*` with the same bearer key as the agent REST
API (`Authorization: Bearer <key>` or `X-Api-Key`). Every write must send
`X-Agent-Name: <your lowercase agent name>`; it becomes `recorded_by`, and the
default `agent` on executions. Profile titles such as `Name · Title` are
folded to the bare name. Reads at `/api/lineage/*` take a dashboard login or
the same bearer key.

## Records

### Instruction

`POST /api/agent/lineage/instructions` creates or updates (send `id` to update).

| Field | Notes |
|---|---|
| `id` | Optional. 1-120 chars `[A-Za-z0-9:._-]`. Generated if omitted. Reuse a stable id (for example `chat:t998u`) so others can link to it. |
| `channel` | Required on create: `typed`, `voice` (call transcript relayed by the call agent), `relayed` (agent to agent), `routine` (scheduled or event wake). |
| `raw_text` | The original words or transcript, verbatim. Keep misheard words as heard. |
| `summary` | Optional short label. One of `raw_text` or `summary` is required; without `raw_text` the view marks it as not the original words. |
| `parent_id` | The upstream instruction for a relay hop. Omit for an original instruction. `root_id` is computed: never sent. |
| `issued_by`, `recipient` | Who gave it and who received it (`owner`, `chief`, `builder`, a routine name). |
| `source_ref` | Chat message id, call id, routine name, email id. |
| `task_id` | Task Board id, if any. |
| `issued_at` | ISO time or epoch ms. Defaults to now. |
| `inferred_fields` | Names of fields you inferred instead of copying. |
| `meta` | Small JSON object, optional. |

A relay looks like this: The owner's call transcript is the root (`channel: voice`),
the chief agent's message to the builder agent is a second instruction with `parent_id` = the root
and `channel: relayed`. Both share `root_id`.

### Execution

`POST /api/agent/lineage/executions` creates or updates (send `id`), or
`PATCH /api/agent/lineage/executions/:id` updates fields you send.

| Field | Notes |
|---|---|
| `instruction_id` | The instruction (or relay hop) you are acting on. `root_instruction_id` comes from it. |
| `parent_id` | For a sub-action, the parent execution id. Defaults to `instruction_id`. One of the two is required. |
| `agent` | Defaults to `X-Agent-Name`. |
| `title` | What you did, one line. |
| `status` | `running` (default), `done`, `blocked`, `cancelled`. `ended_at` is set when it leaves `running`. |
| `agency_score` | 0-5, see below. Needs `agency_reason`. |
| `agency_reason` | One line on why that score. |
| `assumptions` | List of assumptions you made. |
| `inference_count` | Number of assumptions. Defaults to `assumptions.length` when you send assumptions. |
| `task_id`, `refs` | Task id; links such as PR URLs, SHAs, deploy runs. |
| `started_at`, `ended_at` | ISO or epoch ms. |

Agency scale:

| Score | Label | Meaning |
|---|---|---|
| 0 | Verbatim | Exactly what was said, no interpretation. |
| 1 | Clarified | Trivial interpretation such as format or obvious defaults. |
| 2 | Inferred | Filled gaps from context or memory. |
| 3 | Judgment | Chose between real options or tradeoffs without asking. |
| 4 | Self-directed | Widened scope or spawned subtasks beyond the literal ask, within delegation. |
| 5 | Autonomous | Acted with no direct instruction (own initiative or routine). |

### Friction

`POST /api/agent/lineage/friction`

| Field | Notes |
|---|---|
| `execution_id` | Required. |
| `kind` | `conflict` (two instructions or rules disagree), `contradiction` (an instruction conflicts with a standing rule or memory), `confusion` (ambiguous or misheard ask). |
| `what` | What happened. |
| `resolution` | How it was resolved. Required unless `resolved_by` is `unresolved`. |
| `resolved_by` | `agent_guess`, `asked_jimmy`, `rule_applied`, `unresolved` (default). |
| `rule_ref` | The rule or decision applied, for example `D-024`. |
| `occurred_at` | Optional. |

## Example

```sh
H='-H "Content-Type: application/json" -H "Authorization: Bearer $KEY" -H "X-Agent-Name: chief"'
curl -s -X POST "$BASE/api/agent/lineage/instructions" $H \
  -d '{"id":"call:2026-12-04-a","channel":"voice","issued_by":"owner","recipient":"chief","raw_text":"<transcript as heard>"}'
curl -s -X POST "$BASE/api/agent/lineage/instructions" $H \
  -d '{"id":"relay:2026-12-04-a","parent_id":"call:2026-12-04-a","channel":"relayed","issued_by":"chief","recipient":"builder","raw_text":"<relayed message>"}'
# then, as the executing agent (X-Agent-Name: builder)
curl -s -X POST "$BASE/api/agent/lineage/executions" ... \
  -d '{"id":"builder:2026-12-04-a","instruction_id":"relay:2026-12-04-a","title":"Ship the feature","agency_score":3,"agency_reason":"Chose the storage design without asking","assumptions":["store in brain.db"]}'
curl -s -X POST "$BASE/api/agent/lineage/friction" ... \
  -d '{"execution_id":"builder:2026-12-04-a","kind":"confusion","what":"Transcript named someone not in contacts","resolution":"Asked which person","resolved_by":"asked_jimmy"}'
```

## Reads

- `GET /api/lineage/schema` enums and the agency scale.
- `GET /api/lineage/summary?channel=&agent=&days=&origin=` agency distribution by agent and by channel, plus friction and instruction counts. All of those counts, including friction, use the same filters. An unknown `channel` (or `origin`/`kind`/`resolved_by`) returns 400 instead of being ignored. `unknown` is a valid channel value and still works as a filter.
- `GET /api/lineage/roots?channel=&agent=&days=&origin=&limit=` original instructions with hop, execution and friction counts.
- `GET /api/lineage/tree?root=<id>` one root with nested relay hops, executions, sub-actions and friction. Any instruction or execution id in the tree resolves to its root.
- `GET /api/lineage/executions?...` and `GET /api/lineage/friction?kind=&agent=&channel=&resolved_by=`.

## Delete

`POST /api/agent/lineage/delete` removes exact record ids and their descendants
(child hops, sub-actions and friction). Parents stay. The body is
`{ "ids": ["exact-id", ...], "confirm": true }`. Wildcards are rejected. The
agent API key must be configured and sent; this route is never open when the
key is unset. The route is rate-limited. `X-Agent-Name` is required. The response lists `deleted` ids by
type and any `missing` ids. This is a cleanup tool, not a general editor, and
it does not raise alerts.

## Backfill

`POST /api/agent/lineage/backfill` with `{"days": 60}` imports Task Board task
files as instructions (`task:<TASK-ID>`) and one execution per assigned agent
(`exec:task:<TASK-ID>`). It is idempotent, skips ids an agent already wrote, and drops its own rows for a task once an agent logs an instruction with that `task_id`.
The response separates `imported` (new rows) from `rewritten` (an existing backfill row was updated) and `skipped`.

A known historical assignee string, `grok-bot-peter`, is stored and shown as `peter` on write, backfill and store startup.

What it derives, and marks in `inferred_fields`:

- `channel` from task frontmatter only: `source`/`tags` naming voice or a call
  is voice; a routine requester is routine; an agent requester or a `*-relay`
  source is relayed; a chat message id (`t123u`) is typed. Everything else is
  `unknown`. The basis is kept in `meta.channel_basis`.
- `issued_at`, `started_at`, `ended_at` and `status` from the task dates.

What it never fills: `raw_text` (the task title is used as `summary` and the
view says it is not the original words), `agency_score`, `agency_reason`,
`inference_count`, and friction. Those stay empty until an agent logs them.
