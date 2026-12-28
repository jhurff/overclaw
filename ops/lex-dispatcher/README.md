# Lex Brain dispatcher

Thin OverClaw Brain task runner for **Lex**. A timer polls `03 - Agents/Coordination/Task Board.md`, picks Lex's next task, and (live mode only) runs a headless coding CLI in an isolated git worktree on a `lex/<task-id>-<slug>` branch, runs the repo's checks, pushes that branch only, and hands the task back as **Ready for Review** for Luther's lander.

Python 3 standard library only. No `gh`, no pip packages. Git operations use plain `git`; the GitHub token reaches git only through `GIT_ASKPASS` (never argv, never the remote URL).

**Status: staged, not installed.** Nothing here is installed on H2FClanker2. Install is gated on Peter's headroom check (done, CLEAR 2026-12-27 21:40 ET) and Brad's security review, which gave **conditional sign-off for dry-run only**. Live branch-push stays closed until Brad reviews dry-run logs, the unit files, env-file permissions, and the GitHub token scope.

## Files

| File | Purpose |
|---|---|
| `lex_dispatcher.py` | Dispatcher (dry-run by default) |
| `repos.json` | Explicit repo allowlist, default base branch, setup/check argv lists |
| `env.example` | Example env file, no real secrets |
| `systemd/lex-dispatcher.service`, `systemd/lex-dispatcher.timer` | System units pinned to `User=lex-runner` (recommended) |
| `systemd/lex-dispatcher-user.service`, `systemd/lex-dispatcher-user.timer` | `systemd --user` variant, only inside the `lex-runner` account |
| `test_dispatcher.py` | Unit tests |

## Queue selection

Matches `Lex-Daily-Routine.md`:

1. **Changes requested** rows assigned to `lex` (a "Changes requested" section, or an Inbox / In Progress row whose title starts with "Changes requested" and is not parked).
2. **Inbox** rows assigned to `lex` marked `[READY]`. Rows with `[Wait...]`, `[Not ready]`, `[Blocked]`, `[Hold]` are skipped.

Within each group: High, Medium, Low, then oldest first. Parked, Blocked, Ready for Review, Standing, and Done rows are never picked. The assignee must be exactly `lex` (`lex → luther` is not picked).

## Modes

- **Dry-run (default).** Used when nothing is set, when `DRY_RUN=1`, or with `--dry-run`. `--dry-run` / `DRY_RUN=1` always win over `--live`. The Brain client is read-only and refuses any non-GET request. Dry-run claims nothing, writes nothing to Brain or GitHub, creates no worktree or branch, calls no model, prints a JSON plan (selected task, repo, base, planned branch, CLI command), and writes that plan to a local log under `$LEX_STATE_DIR/dry-run-logs/` (or `LEX_DRY_RUN_LOG_DIR`).
- **Live** (`--live` or `DRY_RUN=0`, and not forced dry). Requires `LEX_GITHUB_TOKEN`. One task per run, guarded by an `flock` lock file.

## Live flow

1. Circuit breakers checked (halt flag, daily cap).
2. Plan; skip if no allowlisted repo resolves or the CLI is not installed (nothing claimed).
3. Claim: move the row to **In Progress**, re-read to confirm, note the claim in the task file.
4. Mirror-clone the repo into the state dir, create a worktree on `lex/<task-id>-<slug>` from fresh `origin/<base>`. For Changes requested, continue the existing remote `lex/` branch. An existing branch for a new task is never overwritten.
5. Run configured `setup` commands, then the coding CLI with the prompt on **stdin**.
6. Refuse if HEAD is not the planned `lex/` branch. Commit leftovers as `Jimmy Hurff <jhurff@gmail.com>`.
7. Run configured checks (one retry max).
8. Pre-push guards: workflow-file diff, diff size, secret scan, branch guard.
9. Plain `git push` of `refs/heads/<branch>:refs/heads/<branch>` (never force).
10. Update the task file, move the row to **Ready for Review**, write the Luther handoff note (`03 - Agents/Notifications/Luther/`), Lex session log (`08 - QA-and-Monitoring/Logs/Lex/`), and heartbeat (`08 - QA-and-Monitoring/Heartbeats/Lex/`).
11. On failure: move the row to **Blocked** with the reason, note it in the task file, heartbeat.
12. Always remove the worktree and sandbox home.

The dispatcher never merges, deploys, approves, or opens PRs.

## Security guardrails (Brad review, 2026-12-27)

- **Dedicated user.** Units run as unprivileged `lex-runner`, never `jhurff` or root. `ProtectHome=true` keeps `jhurff` home secrets unreadable.
- **Brain identity.** Separate Brain token for the dispatcher, `BRAIN_AGENT_NAME=lex` (`X-Agent-Name: lex`).
- **GitHub token.** Dedicated fine-grained `LEX_GITHUB_TOKEN` (Contents RW, Pull requests RW, Metadata R; no Workflows/Actions/Administration/Secrets), scoped to the allowlist. Never `GITHUB_AI_AGENTS_PAT`. Loaded only from a `chmod 600` env file; the dispatcher refuses a group/world-readable env file.
- **Allowlist + D-027.** Only repos in `repos.json`. BrightMove repos that are read-only for agents are dropped even if listed. The six D-027 write-allowed BrightMove repos are dropped unless `"d027_reviewed": true` after Luther/Brad review. The shipped allowlist is non-BrightMove only.
- **Strict names.** Repo `^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$`; push branch `^lex/TASK-[0-9]{8}-[0-9]{3}-[a-z0-9-]+$`. Slugs are reduced to `[a-z0-9-]`.
- **Untrusted task text.** The prompt is fenced as untrusted content and delivered on stdin. It is never put in argv, a shell string, `sh -c`, or `eval`. All subprocesses are argv lists.
- **No permission bypass.** `claude` (default, the CLI installed on H2FClanker2) runs `claude -p --permission-mode acceptEdits --allowedTools Read,Edit,Write,Glob,Grep`. Profiles containing `--dangerously-skip-permissions`, `--force`, `--full-auto`, `--yolo`, or similar are rejected. `cursor`, `codex`, and `grok` profiles are pluggable via `LEX_CLI` but not installed on H2FClanker2.
- **Child environment.** Setup, checks, the CLI, and git run with an `env -i`-style allowlist (`PATH`, `HOME`, `LANG`, git plumbing). Checks use a per-task sandbox `HOME`. No Brain, GitHub, Cloudflare, or subscription secrets are passed.
- **Push guard.** Only `lex/TASK-...` branches. `main`, `master`, `develop`, `master-agent`, `develop-agent`, `staging`, `main-live`, non-`lex/` branches, force pushes, and deletions are rejected.
- **Pre-push.** Refuse diffs touching `.github/workflows/`; secret scan of added lines; diff limit.
- **Circuit breakers.** At most 4 tasks/day, 60 minute wall clock per task (process group killed), at most 1,500 changed lines or 40 files, at most 1 check retry, lock file, halt after 3 consecutive failures until a human deletes `breaker.json` (or sets `halted` false).

## Install runbook (do NOT run until approved)

Prerequisites: Brad's written OK for dry-run install, Peter available.

```bash
# 1. Dedicated unprivileged user
sudo useradd --system --create-home --home-dir /var/lib/lex-runner --shell /usr/sbin/nologin lex-runner
sudo chmod 700 /var/lib/lex-runner

# 2. Code (from the merged commit on main, after Luther lands this PR)
sudo mkdir -p /opt/lex-dispatcher
sudo git clone https://github.com/jhurff/overclaw.git /opt/lex-dispatcher
sudo chown -R root:root /opt/lex-dispatcher

# 3. Env file, chmod 600, owned by lex-runner
sudo mkdir -p /etc/lex-dispatcher
sudo install -m 600 -o lex-runner -g lex-runner ops/lex-dispatcher/env.example /etc/lex-dispatcher/env
sudoedit /etc/lex-dispatcher/env   # fill BRAIN_TOKEN (separate lex token) + CF Access; leave DRY_RUN=1; no LEX_GITHUB_TOKEN for dry-run

# 4. Units (dry-run by default, ExecStart passes --dry-run)
sudo cp ops/lex-dispatcher/systemd/lex-dispatcher.service ops/lex-dispatcher/systemd/lex-dispatcher.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now lex-dispatcher.timer

# 5. First manual dry-run and inspect
sudo systemctl start lex-dispatcher.service
sudo journalctl -u lex-dispatcher.service -n 50 --no-pager
sudo ls -la /var/lib/lex-runner/state/dry-run-logs/
```

Verify the runner user cannot read host secrets: `sudo -u lex-runner cat <secret path>` must fail for `jhurff` home secrets, SSH keys, OverClaw config, and other agents' Brain tokens.

Manual dry-run from a checkout (read-only):

```bash
python3 ops/lex-dispatcher/lex_dispatcher.py --dry-run --env-file ~/.config/lex-dispatcher/env
```

## Going live (later, separate approval)

Only after Brad reviews dry-run logs and token scope: add `LEX_GITHUB_TOKEN` to the env file, set `DRY_RUN=0`, and change `ExecStart` to `--live`. Start with one low-risk non-prod task. **Manual Lex prompt emails stay active until the dispatcher has run cleanly for one week.**

## Rollback

```bash
sudo systemctl disable --now lex-dispatcher.timer
sudo systemctl stop lex-dispatcher.service
sudo rm /etc/systemd/system/lex-dispatcher.{service,timer}
sudo systemctl daemon-reload
# Optional: sudo rm -rf /opt/lex-dispatcher /etc/lex-dispatcher /var/lib/lex-runner && sudo userdel lex-runner
```

Rollback touches nothing in Brain or GitHub. Any `lex/*` branch already pushed stays for Luther's review. Manual Lex prompt emails are unaffected.

## Tests

```bash
python3 -m unittest discover -s ops/lex-dispatcher -v
npm test
```
