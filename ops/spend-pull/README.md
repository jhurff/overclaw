# Provider spend pull (Siggy, SEE, local workers -> OverClaw Brain)

`pull_provider_spend.py` reads daily usage cost straight from provider admin/billing
APIs, attributes each cost row to a logical project (`siggy`, `see`, `local-workers`)
using `projects.json`, and merges the result into the daily OverClaw Brain snapshot
`08 - QA-and-Monitoring/Spend/YYYY-MM-DD.md` (schema `overclaw-spend/1`, the format
`lib/spend.js` serves on `/spend`).

Production apps keep calling providers directly. Nothing is routed through
H2FClanker2 or LiteLLM.

**Status: staged only.** Nothing is installed on H2FClanker2. Brad's Track 1 sign-off
is conditional and covers dry-run only.

## Providers

| Provider | Used by | Source | Credential env |
|---|---|---|---|
| OpenAI | Siggy (`api.openai.com/v1/responses`, prompt LLM), SEE (`gpt-4o-mini` via OpenAI or `OPENAI_BASE_URL`) | `GET /v1/organization/costs`, grouped by `project_id` + `api_key_id`, USD | `OPENAI_ADMIN_KEY` |
| Anthropic | Siggy (`api.anthropic.com/v1/messages`) | `GET /v1/organizations/cost_report`, grouped by `workspace_id`, amounts are **cents** (divided by 100) | `ANTHROPIC_ADMIN_KEY` |
| xAI | not used by Siggy/SEE today; available for local workers | `POST https://management-api.x.ai/v1/billing/teams/{team_id}/usage` | `XAI_MANAGEMENT_KEY`, `XAI_TEAM_ID` |
| Google Gemini | Siggy | no per-key cost API; Cloud Billing only | manual |
| Perplexity | Siggy | no public billing API | manual |
| Neon AI Gateway | SEE (optional LLM route) | not in OpenAI org costs | manual |

A provider whose credential env var is unset is skipped, and the missing variable
name is printed. Manual providers are listed in the stream `notes`; they are never
estimated. If no mapped provider could be read, amounts are `null` with
`status: "unavailable"`, never `0`.

## Project mapping

Fill `projects.json` with real billing ids before any `--write`:

- `openai`: OpenAI `project_id` (`proj_...`) or `api_key_id` (`key_...`)
- `anthropic`: Anthropic `workspace_id` (`wrkspc_...`). The default workspace reports
  `workspace_id: null`, so give each project its own workspace to attribute it.
- `xai`: API key label as returned in `groupLabels`

A row that matches no project, or more than one, is reported as unattributed.

## Snapshot behaviour

- Snapshot date is the ET date of the run; the latest usage day is the previous UTC day.
- Streams written: `siggy_api` (only when the day's file does not exist yet or has no
  `siggy_api`), `see_llm`, `local_workers_api`.
- `siggy_api` belongs to Peter/Gunny under the Spend producer contract. If the day's
  file already has `siggy_api`, the provider figures go into a separate
  `siggy_api_provider` stream unless `--replace-siggy` is passed.
- Existing streams and frontmatter are preserved; exactly one ```json block is kept.
  An unparseable existing snapshot is never overwritten.
- **Dashboard note:** `lib/spend.js` only renders the 7 known stream ids
  (`grok_bot_usage`, `siggy_api`, `gcp`, `brightmove_aws`, `brightmove_snowflake`,
  `neon_gpt`, `h2f_github_actions`). `see_llm`, `local_workers_api` and
  `siggy_api_provider` are stored in Brain in the same schema but are not shown on
  `/spend` until `STREAM_IDS` is extended in a separate, reviewed change.
- SEE is `entity: get_practical_tech`, `visibility: jimmy_only`.

## Run

```bash
python3 pull_provider_spend.py                 # dry run (default): prints rendered markdown
python3 pull_provider_spend.py --date 2026-12-27 --json
python3 pull_provider_spend.py --write         # merge into Brain
python3 -m unittest discover -s . -v
```

## Secrets (Brad Track 1 condition 6)

- Own env file `~/.config/overclaw/spend-pull.env`, `chmod 600`, owned by the spend
  job's user, outside any git checkout. See `env.example`.
- It is separate from the Lex dispatcher environment and must **not** be readable by
  the Lex dispatcher user (`lex-runner`). After install:
  `sudo -u lex-runner cat ~/.config/overclaw/spend-pull.env` must fail.
- Read-only usage/billing credentials only. Never inference keys or admin-write keys.

## systemd (user units, templates only)

```bash
cp systemd/overclaw-spend-pull.{service,timer} ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now overclaw-spend-pull.timer   # 05:15 America/New_York daily
```

Do not enable until Brad has reviewed the unit and env-file permissions.
