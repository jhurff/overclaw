# Cadence-aware silence detection

OverClaw judges silence against what each job is supposed to do, not against a fixed clock. A job that runs once a day is not late after three hours. An agent that only works on request is never "quiet".

Read-only endpoint: `GET /api/swarm/cadence` (login or bearer key, same as the rest of `/api`). Add `?agent=<nickname>` for one agent. The panel is on the Swarm overview (under the reactor) and on every agent page.

## How a job's cadence is worked out

1. **A job** is one heartbeat series: the same agent and the same job name (the slug in the heartbeat file name). Generic names such as `heartbeat` are ignored.
2. **Window:** the last 14 days. Two heartbeats under a minute apart count as one run.
3. **Expected interval:** the median gap between runs in the window. A job needs at least 3 runs on 3 different days. With fewer it is `learning` and is never flagged.
4. **Standing-row override:** a Task Board standing task with a `heartbeat_job` and a `cadence` (`daily`, `weekdays`, `weekly`, `monthly` or a cron string) replaces the measured interval. An `inactive` standing row pauses the job (`paused`).
5. **Weekdays:** a job that skipped every weekend in the window, with runs on both sides of a weekend, keeps a weekday rhythm. Saturdays and Sundays (America/New_York) do not count toward its interval or its lateness.
6. **Late:** the last run is older than 2 x the expected interval plus 30 minutes. Nothing else is flagged.
7. **Uneven** runs (the longest gaps are more than 3 x the median plus 30 minutes) are not called a rhythm and are not flagged.

## Never flagged

- Agents that are not `Active` in the Agent Registry (retired or otherwise).
- `Active` agents whose registry card lists no routines (`on_demand`), as long as their heartbeats show no rhythm of their own. The list comes from the registry's `Routines` field, not from names in the code.
- Jobs with fewer than 3 runs on 3 days (`learning`).
- Jobs that match the retired-job policy (`config/retired-jobs.json`) or a paused standing row.
- A job replaced by another job of the same agent that ran after it: a renamed version of the name, or a new job that first appeared after the old one's last run, in the same time slot (within 2 hours) with a similar interval (`superseded`).

## States

`on_time`, `late`, `learning`, `on_demand`, `uneven` (reported as `irregular`), `superseded`, `paused`, `retired`. A late job carries its evidence: the expected cadence and its source, the last six runs with times (ET) and file names, and the rule that made it late.

## Payload

Names and times only: agent nicknames, job names, run times and heartbeat file names. No registry contact details, ids, tokens, or document text.
