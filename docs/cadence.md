# Cadence-aware silence detection

OverClaw judges silence against what each job is supposed to do, not against a fixed clock. A job that runs once a day is not late after three hours. An agent that only works on request is never "quiet".

Read-only endpoint: `GET /api/swarm/cadence` (login or bearer key, same as the rest of `/api`). Add `?agent=<nickname>` for one agent. The panel is on the Swarm overview (under the reactor) and on every agent page.

## How a job's cadence is worked out

1. **A job** is one heartbeat series: the same agent and the same job name (the slug in the heartbeat file name). Generic names such as `heartbeat` are ignored. A name may start with a digit (`3 ways`). Only a bare clock or an unstripped `HHMM` prefix is ignored.
   A date-only name (`YYYY-MM-DD-job.md`) counts as a run of that job. It is timed from a timestamp written in its content (on the file's date, not after the save), else from its saved time (Brain `updated_at` or file mtime) on that date. Before this, a date-only file was placed at 12:00 PM ET and ignored until noon (TASK-20261224-009).
2. **Window:** the last 14 days. Two heartbeats under a minute apart count as one run.
3. **Expected interval:** the median gap between runs in the window. A job needs at least 3 runs on 3 different days. With fewer it is `learning` and is never flagged. A job with a single run in the window is `one_off`, unless it is a registered standing routine: a Task Board standing row that names the job, a standing cadence override, or a routine listed on that agent's Agent Registry card. Registered standing routines with one run stay `learning`, so a broken standing routine is not hidden as a one-off.
4. **Standing-row override:** a Task Board standing task with a `heartbeat_job` and a `cadence` (`daily`, `weekdays`, `weekly`, `monthly` or a cron string) replaces the measured interval. An `inactive` standing row, or a standing row marked Paused (`standing_status: paused`, or the word Paused in the title), pauses the job (`paused`).
5. **Heartbeat hold:** a latest heartbeat that says the routine is on hold or paused until a date or time (`usage hold until 1/2 6:14 AM ET`, `paused until <date time ET>`) pauses that job until the named time plus the 30 minute grace. After that, the usual late rules resume. A hold with no end time, or an end already past, does not hide a late flag. The paused list shows the until time.
6. **Routine pauses:** `03 - Agents/Coordination/Routine Pauses.md` is the other pause list. A table or bullet that marks a job Paused pauses that job. A row marked Ended ends that job. Paused and Ended jobs are not flagged. A row marked `Resumed` with a date or timestamp (for example `Resumed 12/12` or `Resumed 2026-12-12T06:00`) gets one full cadence interval of grace after that time. Inside the grace window the job is `resumed` (not late) and carries `graceUntil`. After the window, with no run, it is late. A resume with no time does not add grace. Rows that do not say Paused, Ended or Resumed are ignored, and a listed job with no heartbeat series does not create a pause row. A missing pauses doc sets `pausesAvailable: false` and keeps current behavior. Explicit aliases (`Routine Aliases.md`) merge listed slugs into one job. A quiet-stop bound (`Routine Quiet Stops.md`) can lengthen silence for a declared routine; past that finite bound the job is late. See [routine-health.md](routine-health.md).
7. **Weekdays:** a declared weekday, daily, or cron schedule wins. That declaration can be the agent's registry routine line, a Task Board standing cadence, or `config/routine-schedules.json` for a routine whose schedule changed before its heartbeat history caught up. A standing cadence wins over the file. A row in that file with `cadence: on_demand` marks one agent's job as reply-on-request: it is `on_demand` and never late, stuck or missing a heartbeat, while every other routine keeps its normal rules. Otherwise a job that skipped every weekend in the last 28 days, with runs on both sides of a weekend, keeps a weekday rhythm. The 14-day interval window can be only Monday to Friday; the longer lookback is only for that weekday inference. Saturdays and Sundays (America/New_York) do not count toward a weekday job's interval or its lateness. A daily job that ran on a weekend is not inferred as weekdays, so a missed weekend run can still be late. Resume grace uses that same clock.
8. **Late:** the last run is older than 2 x the expected interval plus 30 minutes, and any resume grace has ended. A heartbeat hold that has ended is judged by this same rule. The late reason reads `No heartbeat since <time>`. A missing heartbeat is not called stuck. Nothing else is flagged.
9. **Daily active window:** a job that repeats within the day (interval up to 6 h) but rests overnight gets an active window learned from its runs: from about an hour before the usual first run after an overnight rest to about an hour after the usual last run before one. Only time inside that window counts toward lateness, so the job is not late overnight or before its morning start. A real miss inside the window is still late once 2 x the interval plus 30 minutes of active time has passed. Jobs that also run overnight, and daily jobs, get no window.
10. **Uneven** runs (the longest gaps are more than 3 x the median plus 30 minutes) are not called a rhythm and are not flagged.

## Never flagged

- Agents that are not `Active` in the Agent Registry (retired or otherwise).
- `Active` agents whose registry card lists no routines (`on_demand`), as long as their heartbeats show no rhythm of their own. The list comes from the registry's `Routines` field, not from names in the code.
- Jobs with fewer than 3 runs on 3 days (`learning`).
- Jobs that match the retired-job policy (`config/retired-jobs.json`), a paused standing row, or a Routine Pauses row currently marked Paused or Ended.
- Jobs whose latest heartbeat says the routine is on hold or paused until a future date or time, until that time plus the 30 minute grace.
- A job inside the one-interval grace after a dated resume in Routine Pauses.
- A job replaced by another job of the same agent that ran after it: a renamed version of the name (including a leading `daily` / `weekly` / `monthly` dropped in the same daily slot, within 60 minutes), or a new job that first appeared after the old one's last run, in the same 60-minute time slot, and that either shares a meaningful name word or has a measured similar interval (`superseded`). A single-run or unmeasured same-slot job with no shared name word does not supersede.

## States

`on_time`, `late`, `learning`, `on_demand`, `uneven` (reported as `irregular`), `superseded`, `paused`, `resumed`, `retired`. A late job carries its evidence: the expected cadence and its source, the last six runs with times (ET) and file names, and the rule that made it late.

`summary.jobs` counts `late`, `paused`, `resumed` and `superseded` (and the other states). `summary.flagged` is the late count. `paused` is a read-only list of paused and resume-grace jobs (`agent`, `job`, `state`, `reason`, `source`, `since`, `graceUntil`). The same count and list are shown on `/swarm` and on each agent page. Nothing in the panel changes a pause.

## Payload

Names and times only: agent nicknames, job names, run times and heartbeat file names. No registry contact details, ids, tokens, or document text.

The default response is slim. Each job is an array: job, state, expected cadence, learned schedule, last run (ET), next due (ET), late-by ms, reason, and standing source. The Swarm panel expands those rows before drawing the same text. Empty trailing cells are omitted. On-time and on-demand job reasons, duplicate late-job flag details, and unused pause fields stay on `detail=1`. Pass `detail=1` for object rows, evidence, full timestamps, and registry routine labels.
