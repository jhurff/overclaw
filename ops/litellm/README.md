# Local-only LiteLLM pilot (H2FClanker2)

Docker Compose package for a **local-only** LiteLLM proxy on H2FClanker2 with a
dedicated Postgres container, per-project teams/virtual keys with hard budgets,
daily `pg_dump` backups and a daily spend export into OverClaw Brain.

**Nothing here is installed by merging this PR.** Gates:

- Peter: live headroom check **CLEAR** (2026-12-27 21:40 ET). Memory caps below are his.
- Brad: **CONDITIONAL SIGN-OFF to install** (2026-12-27,
  `04 - Models-and-Tools/2026-12-27-brad-security-review-lex-dispatcher-litellm.md`).
  Brad reviews the rendered compose and redacted config with Peter **before first start**.
- Phase 2 (Siggy on Cloud Run / SEE on Vercel through a tunnel) is **not approved**.
  Only local H2FClanker2 callers use `http://127.0.0.1:4000`.

## Pinned images (verified 2026-12-27 via registry v2 API)

| Image | Index digest |
|---|---|
| `ghcr.io/berriai/litellm@sha256:77a5829661ef3bcf03ba661ce9e59668ceaab6e1d1dc6dc52b14811209c43110` | tag `v1.115.1` on GHCR and Docker Hub `litellm/litellm:v1.115.1`; linux/amd64 `sha256:be859705e1b49f799f86802aa8a0408cbe1c559b9d6c91dc2ddcf48a93ba0cc9`; cosign-verified by Brad |
| `postgres:18.7-alpine3.25@sha256:8b91ad9fee480dd9c050dd82285299bd6922db2a7cf19afb00fdb936ec561ce5` | Brad's reviewed Postgres pin |

Note: the tag `main-v1.115.1-stable` named in earlier plans returns 404 on GHCR and
Docker Hub; the published tag is `v1.115.1`. The digest is what is pinned.

**Denylist: never run LiteLLM `1.82.7`, `1.82.8` (PyPI compromise 2026-03-24) or
`v1.107.0` (PyPI/GHCR/Docker Hub compromise 2026-10-21). Never use `:latest`,
`:main-latest` or `:main-stable`. No `pip install litellm` on the host.**

Verify before first start:

```bash
# digest
curl -s "https://ghcr.io/token?scope=repository:berriai/litellm:pull" | jq -r .token > /tmp/ghcr.tok
curl -sI -H "Authorization: Bearer $(cat /tmp/ghcr.tok)" \
  -H "Accept: application/vnd.oci.image.index.v1+json" \
  https://ghcr.io/v2/berriai/litellm/manifests/v1.115.1 | grep -i docker-content-digest
# signature (Brad verified exit 0 on 2026-12-27)
cosign verify \
  --certificate-identity https://github.com/BerriAI/project-releaser/.github/workflows/release.yml@refs/heads/main \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  ghcr.io/berriai/litellm@sha256:77a5829661ef3bcf03ba661ce9e59668ceaab6e1d1dc6dc52b14811209c43110
# advisories: re-check BerriAI/litellm advisories on install day; stop if 1.115.1 is listed.
```

## Hardening in `docker-compose.yml`

- LiteLLM pinned by digest, `user: "65532:65532"`, `read_only: true` + `/tmp` tmpfs,
  `cap_drop: [ALL]`, `no-new-privileges`, `pids_limit`, `restart: unless-stopped`.
- Memory caps (Peter): `litellm` `1536m`, `postgres` `512m`.
- Port published only as `127.0.0.1:4000:4000` (Docker-published ports bypass UFW).
- `NO_DOCS=True`, `NO_OPENAPI=True`, `DISABLE_ADMIN_UI=True`; `DOCS_URL`, `OPENAPI_URL`,
  `SWAGGER_URL`, `LITELLM_ENABLE_MCP_STDIO` unset. `DISABLE_SPEND_LOGS=false`,
  `STORE_MODEL_IN_DB=false`.
- Postgres on `db_internal` (`internal: true`), no host ports, named volume at
  `/var/lib/postgresql` (Postgres 18 layout), healthcheck.
- `config.yaml`: `store_prompts_in_spend_logs: false`, `redact_tokens_in_spend_logs: true`,
  `turn_off_message_logging: true`, `disable_env_credential_login: true`,
  `store_model_in_db: false`; no `mcp_servers`, no `pass_through_endpoints`, no guardrails.
- No docker socket, no privileged mode, no host network.

## Secrets

Copy `env.example` to `/etc/overclaw/litellm/.env` (Compose interpolation) and
`/etc/overclaw/litellm/litellm.env` (container env), `chmod 600`, owner `jhurff`,
outside the git checkout. `LITELLM_MASTER_KEY` must start with `sk-`;
`LITELLM_SALT_KEY` must be different and never change after first start.
Clients get a virtual key, never the master key.

## Staged commands (Peter, only after Brad reviews the rendered files)

```bash
cd ops/litellm
docker compose --env-file /etc/overclaw/litellm/.env config     # render and review
docker compose --env-file /etc/overclaw/litellm/.env pull
docker compose --env-file /etc/overclaw/litellm/.env up -d
curl -s http://127.0.0.1:4000/health/liveliness

# per-project teams + virtual keys (dry run first)
LITELLM_MASTER_KEY=... python3 bootstrap_keys.py
LITELLM_MASTER_KEY=... python3 bootstrap_keys.py --apply   # keys written chmod 600, never printed
```

`bootstrap_keys.py` creates teams `local-lex` ($25/30d), `local-overclaw` ($10/30d)
and `local-experiments` ($5/30d), each with a model allowlist and one virtual key.
Budgets are free OSS team/key budgets. Override with `--projects file.json`.

## Spend export

`export_spend.py` reads `/spend/logs/v2` and `/team/list` on `127.0.0.1:4000` and
merges `litellm_local` plus `litellm_local_<team>` streams into the day's Brain
snapshot, preserving other streams. Dry run by default; `--write` merges. If LiteLLM
cannot be read, the stream is `unavailable` with null amounts, and a previously
exported good value is kept. These stream ids are stored in Brain but not rendered
by `lib/spend.js` until `STREAM_IDS` is extended in a separate change.

## systemd user units (templates)

- `systemd/litellm-pg-backup.{service,timer}`: daily 02:30 ET `pg_dump` into
  `~/.local/share/overclaw/litellm-backups` (`chmod 700`, dumps `chmod 600`, 14-day retention).
- `systemd/litellm-spend-export.{service,timer}`: daily 05:25 ET export, env file
  `~/.config/overclaw/litellm-export.env` (`chmod 600`, see `export.env.example`).

## Tests

```bash
python3 -m unittest discover -s ops/litellm -v
```
