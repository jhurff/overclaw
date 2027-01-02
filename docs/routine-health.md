# Routine health

`GET /api/swarm/routine-health` reports the latest run of each recurring routine. The Swarm page shows the same flags, each with its reason. The flag ledger records those flags.

Silence is judged by cadence first. See [cadence.md](cadence.md). These extra declarations live in the Brain under `03 - Agents/Coordination/`. Missing files mean no extra declarations. A malformed row is ignored, which fails toward flagging.

## Aliases

File: `03 - Agents/Coordination/Routine Aliases.md`

```markdown
| Agent | Canonical | Aliases |
| --- | --- | --- |
| Luther | lex-handoff-lander | lex-lander |
```

Heartbeats under any listed slug count as the canonical routine. One silent alias never flags that routine by itself. Distinct routines of the same agent, such as the lander and the task board sweep, stay separate unless they share a row. Names are never merged because they look alike. A slug claimed by two rows is dropped from both.

## Pauses and ended routines

File: `03 - Agents/Coordination/Routine Pauses.md`

```markdown
| Agent | Job | State | Since (ET) | Reason |
| --- | --- | --- | --- | --- |
| Gunny | cos inbox aging | Paused | 2026-11-11 | Superseded by the daily brief |
| Gunny | old digest | Ended | 2026-12-01 | Retired on purpose |
```

`Job` is the heartbeat slug; spaces and hyphens are the same name. `Paused` and `Ended` are never flagged `no_heartbeat`. A date-only `Since` on the same day as a failed or blocked run still clears that flag. The ledger leaves the cleared outcome unclassified unless an explicit classification exists, because a real failure can be why the routine was paused. `Resumed` keeps the existing one-interval grace. Existing pause rows keep working.

A latest heartbeat that says this routine is on hold or paused until a date or time (`usage hold until 1/2 6:14 AM ET`, `paused until <date time ET>`) is paused, not late, until that time plus the normal 30 minute grace. The marker is read from that heartbeat's status, heading and first paragraph. A later mention of another routine's hold does not pause this one. After that, the usual late rules resume. A hold with no end time, or an end time already past, does not hide a flag. The Swarm panel shows the outcome as Paused and the note names the until time.

## Quiet stop

File: `03 - Agents/Coordination/Routine Quiet Stops.md`

```markdown
| Agent | Job | Silence bound | Reason |
| --- | --- | --- | --- |
| Gunny | daily brief | 72h | Skips the heartbeat when nothing changed |
```

The bound is finite: hours or days, at least 1 hour and at most 14 days (`36h`, `3d`). Inside the bound, silence is not flagged. Past the bound, the routine still flags. `forever` and other unbounded values are ignored.

## Flag ledger classification

Ledger rows can be marked `real` or `false` with a reason, including while the flag is still open.

Agents write `03 - Agents/Coordination/Flag Ledger.md` (Brain write with the existing API key and `X-Agent-Name`):

```markdown
| Id | Outcome | Reason | By |
| --- | --- | --- | --- |
| 12 | false | Alias of lex-handoff-lander; the routine ran | Luther |
```

`Id` is the ledger row id from `GET /api/swarm/flag-ledger` and must be digits only. Outcome must be `real` or `false`. A missing reason is ignored. Brain-sourced attribution is stored as `brain:<name>`. A later edit of this file can update an outcome that came from the Brain. It cannot change an outcome set by a signed-in editor. Viewer sessions can read the Brain and cannot write it. An open flag stays open: the classification records the outcome and reason without hiding or clearing the flag. The classification is kept after the flag later clears, and it wins over any automatic outcome. A signed-in editor classification is kept.

Signed-in admins and editors can also `POST /api/swarm/flag-ledger/:id/classify` with JSON `{ "outcome": "real"|"false"|"unclassified", "reason": "..." }`. That route stays session-only. The agent key cannot classify through it.
