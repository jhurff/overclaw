# Release tracker

`/releases` and `GET /api/releases` show what is shipping for the apps listed in `config/releases.json`. Both routes sit behind the normal login gate (a dashboard session or the agent key). Nothing is written anywhere.

## Registry

`config/releases.json` (override the path with `OVERCLAW_RELEASES_CONFIG`):

| Field | Meaning |
|---|---|
| `refreshSeconds` | Server-side cache window, 30 to 3600 (default 90) |
| `commitLimit` | Commits listed per app, 1 to 20 (default 5) |
| `apps[].repo` | GitHub `owner/name` |
| `apps[].private` | When true and the host has no GitHub token, GitHub calls are skipped |
| `apps[].deployBranch`, `deployWorkflow` | Branch and workflow file whose last successful run counts as the deploy |
| `apps[].releaseTagPattern` | Optional regex for release tags |
| `apps[].services[].cloudRun` | `project`, `region`, `service` of the Cloud Run service |
| `apps[].services[].probe` | Optional public https JSON URL with `revisionPath` and `versionPath`, used only when Cloud Run cannot be read |

Invalid registries are rejected on load and the page says so. Values that reach a command line are validated against strict patterns.

## Credentials

OverClaw uses only access the host already has and creates nothing.

- GitHub: a token in `OVERCLAW_GITHUB_TOKEN` (or `GITHUB_TOKEN` / `GH_TOKEN`) in the service environment. Public repos work without one. A read-only token needs Contents, Actions and Metadata read on the tracked repos.
- Cloud Run: the `gcloud` CLI on the host (`OVERCLAW_GCLOUD_BIN` to point at it), signed in to an identity with `roles/run.viewer` on each tracked project. Without it the page shows `revision: unavailable (no read credential)`, falls back to the probe URL where one is set, and names the previous successful deploy as the rollback hint.

Tokens and raw error text never appear in the page or the API.

## Fields

Per app: latest commits (SHA, message, author, time), latest release tag and its commit, latest successful deploy run (link, SHA, time). Per service: live revision (name, image, commit label when present, traffic percent) and rollback revision. The rollback revision is the one tagged `rollback` by the deploy workflow, else the previous ready revision.
