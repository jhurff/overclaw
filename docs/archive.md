# Brain Archive

Per-agent archive storage on the OverClaw host. An agent packs a folder into one `.tar.zst` (with a `manifest.json` inside), uploads it in chunks, and OverClaw keeps it outside the repo and outside the vault. Each committed archive gets a searchable index note in the Brain. Agents can list their archives with quota usage and restore any of them with a sha256 check.

The feature is off until a config file exists on the host (see [Config](#config)). With no config, every archive route answers `503`.

## How it fits together

```
agent host                                   OverClaw host
-----------                                  -------------
overclaw-archive push <folder>
  1. secret scan (names + contents)  -- block by default
  2. manifest.json (path, size, sha256 per file)
  3. tar | zstd  -> <name>.tar.zst  (sha256 while writing)
  4. POST   /api/brain/archive/uploads            -> quota + disk check, upload id
  5. PUT    .../uploads/<id>/manifest             -> manifest sha256 checked
  6. PUT    .../uploads/<id>/chunks/<n>  x N      -> 8 MB, X-Chunk-Sha256 checked
  7. POST   .../uploads/<id>/commit               -> whole-file sha256 re-hashed,
                                                    moved into <root>/<agent>/,
                                                    Brain index note written
  8. (--delete-local) GET record again, sha256 + size match -> rm -rf <folder>
```

## Storage layout

```
<root>/<agent>/
  <id>.tar.zst          the archive (mode 0640)
  <id>.manifest.json    the manifest the client uploaded
  <id>.record.json      id, agent, size, sha256, source host and path, scan status, note path
  .uploads/<upload>/    in-progress uploads: meta.json, data.part, chunks/<n> (sha256 per chunk)
```

`<id>` is `YYYYMMDD-HHMMSS-<folder-slug>-<6 hex>` (UTC). Open uploads older than `uploadTtlHours` are pruned on the next list or upload by that agent.

## Config

Copy `config/archive.example.json` to `config/archive.json` on the host (gitignored), or set `OVERCLAW_ARCHIVE_CONFIG` to a file path. Restart OverClaw after changing it.

| Field | Default | Meaning |
|---|---|---|
| `root` | required | Absolute storage path. Keep it outside the repo and outside the vault. |
| `diskPaths` | `["/"]` | Filesystems whose free space is watched. The archive root's filesystem is always watched too; the smallest free value wins. |
| `minFreeBytes` | 100 GB | Writes are refused (`507 low_disk`) when free space is under this, or would drop under it after the incoming bytes. Reads, list and restore keep working. |
| `chunkSize` | 8 MB | Chunk size. Clients must use the server's value. |
| `maxArchiveBytes` | 200 GB | Largest single archive accepted. |
| `uploadTtlHours` | 72 | Open uploads idle longer than this are deleted. |
| `agents.<name>.quotaBytes` | none | Per-agent quota. Committed archives plus open uploads count against it. |
| `agents.<name>.noteDir` | none | Per-agent Brain folder for index notes. `{agent}` and `{Agent}` are filled in. |
| `allowUnlistedAgents` | false | When false, an agent without an entry is refused (`403 agent_not_configured`). |
| `defaultQuotaBytes` | 0 | Quota for unlisted agents when `allowUnlistedAgents` is true. |
| `indexNote.dirTemplate` | `Archive/{Agent}` | Brain folder for index notes when the agent has no `noteDir`. |
| `indexNote.largestItems` | 10 | How many largest files the note lists. |

Agent names are plain lowercase (`^[a-z][a-z0-9-]{0,31}$`), the same value the agent sends in `X-Agent-Name`.

## Auth

The routes live under `/api/brain/archive` and use the existing Brain auth (the agent bearer key, or a dashboard session). No new keys, tokens, users or roles.

| Caller | Can |
|---|---|
| Agent key + `X-Agent-Name: <agent>` | Upload, list, read and restore **its own** archives only. `?agent=<other>` is refused. A missing or malformed `X-Agent-Name` is `400`. |
| Admin session | List every agent's usage (`GET /api/brain/archive`), list one agent (`?agent=`), read and restore any archive. Cannot upload. |
| Viewer or editor session | Refused (`403`). |
| Nobody | `401`. |

Note: the agent key is shared across the swarm, so `X-Agent-Name` is an asserted identity, not a proven one. The per-agent split stops mistakes (one agent filling or restoring another's space by accident); it is not a boundary against a caller who already holds the key. See [Security review notes](#security-review-notes).

## API

All JSON responses carry `ok`. Errors carry `code` and `error`, never stack traces or file system paths.

| Method and path | Body | Result |
|---|---|---|
| `GET /api/brain/archive` | | `{ usage, archives[] }` for the caller. Admin without `?agent=`: `{ agents[] }` usage for every agent. |
| `POST /api/brain/archive/uploads` | JSON `{ name, size, sha256, sourceHost, sourcePath, secretScan: { status, tool, findings } }` | `{ uploadId, chunkSize, totalChunks, received[], missing, hasManifest }`. Same agent + sha256 + size with an open upload returns that upload (resume). |
| `GET /api/brain/archive/uploads/<uploadId>` | | Upload status. |
| `PUT /api/brain/archive/uploads/<uploadId>/manifest` | raw manifest bytes, `X-Manifest-Sha256` | `{ files }` |
| `PUT /api/brain/archive/uploads/<uploadId>/chunks/<n>` | raw bytes, `Content-Type: application/octet-stream`, `X-Chunk-Sha256` | `{ index, sha256, stored }`. Re-sending a stored chunk is a no-op. |
| `POST /api/brain/archive/uploads/<uploadId>/commit` | | `{ archive }` record with `sha256` and `verified: true` |
| `DELETE /api/brain/archive/uploads/<uploadId>` | | Abort and delete the partial upload. |
| `GET /api/brain/archive/<id>` | | The archive record. |
| `GET /api/brain/archive/<id>/manifest` | | The stored manifest. |
| `GET /api/brain/archive/<id>/download` | | Streamed `.tar.zst` with `Content-Length` and `X-Archive-Sha256`. |

Error codes worth knowing: `chunk_sha_mismatch` (422), `bad_chunk_length` (400), `incomplete` (409, lists missing chunks), `sha_mismatch` (422, whole file; nothing committed), `quota_exceeded` (413), `low_disk` (507), `agent_not_configured` (403).

### Integrity checks

- Every chunk: length must be exactly `chunkSize` (the last one: the remainder) and its sha256 must match `X-Chunk-Sha256`.
- Manifest: sha256 must match `X-Manifest-Sha256`; paths must be relative with no `..`; file entries need a size and sha256.
- Commit: every chunk present, assembled size equals the declared size, and the whole file is re-hashed and compared with the sha256 declared at init. Only then is it moved into place.
- Restore: the server hashes the file while streaming it and holds the last block back until the hash is known. On a mismatch it drops the connection instead of finishing, so a client can never receive a "complete" bad file. The CLI also hashes what it receives, checks it against the record, and only then renames `<id>.tar.zst.part` into place.
- After extraction the CLI re-hashes every restored file against the manifest (skip with `--no-verify-files`).

## CLI: `scripts/overclaw-archive`

Node 18+ with built-ins only, plus `tar` and `zstd` on the PATH (`brew install zstd` on macOS). `gitleaks` is optional.

```
export OVERCLAW_URL=https://<overclaw-host>
export OVERCLAW_AGENT=<your agent name>          # sent as X-Agent-Name
export OVERCLAW_TOKEN_FILE=<path to the existing agent key file>   # or OVERCLAW_TOKEN

overclaw-archive push <folder> [--delete-local] [--allow-secrets] [--dry-run] [--keep-archive] [--work-dir <dir>] [--level <1-19>] [--no-gitleaks]
overclaw-archive list
overclaw-archive restore <id> [dest] [--no-extract] [--force] [--no-verify-files]
```

- `push` scans, builds the manifest and `tar.zst` in `--work-dir` (default: the system temp dir, which needs room for the compressed archive), uploads missing chunks with retries, commits, and prints a JSON line `{ id, size, sha256, notePath }`.
- Resume: if a push is interrupted, run the same command again. The CLI keeps a small state file in the work dir, reuses the built archive after re-checking its sha256, and the server hands back the same upload with the chunks it already has.
- `--delete-local` deletes the source folder only when the commit returned `verified: true` with the same sha256 and size **and** a second `GET` of the record matches. Without the flag nothing local is deleted. The temporary `.tar.zst` is removed after a successful push unless `--keep-archive`.
- `restore` downloads to `<dest>/<id>.tar.zst.part`, verifies, extracts into `<dest>`, and refuses to overwrite an existing folder unless `--force`. `--no-extract` keeps just the verified file.
- Exit codes: `3` blocked by secret scan, `4` server re-check mismatch (folder kept), `5` restored files do not match the manifest.
- The key is read from the file or env and only used in the `Authorization` header. It is never printed.

## Secret scanning

The scan runs on the agent host before anything is built or uploaded. It is a guard against shipping credentials into long-lived storage by accident, not a guarantee.

What runs:

1. **File names** (always, built-in): `.env*` (not `.env.example`/`.sample`/`.template`), SSH private keys and anything else under `.ssh/` except `*.pub`, `known_hosts`, `config`; `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, `*.keystore`, `*.ppk`, `*.asc`, `*.gpg`, `*.kdbx`, `*.ovpn`; cloud CLI credential files (AWS, Docker, kube, gcloud); `*service-account*.json`, `*credential*.json`, `*client_secret*.json`; `.netrc`, `.npmrc`, `.pypirc`, `.pgpass`, `.git-credentials`, `.htpasswd`; names ending in `.token`, `-token`, `.secret`, `-secrets` and similar; Terraform state.
2. **Contents** (always, built-in): text files up to 2 MB (binary files are skipped), line by line: private key blocks, AWS access key ids, GitHub, GitLab, Slack, Google, Stripe live, OpenAI, Anthropic, xAI, Twilio, SendGrid, Resend and npm tokens, GCP service account JSON, JWTs, URLs with embedded passwords, and `password|secret|api_key|access_key|*_token|client_secret = "<12+ chars>"` style assignments.
3. **gitleaks** (when installed, `gitleaks dir` or `gitleaks detect --no-git`, with `--redact`): its findings are added to the built-in ones, not used instead of them.

Behavior:

- Any finding blocks the push (exit `3`). The CLI lists `rule  file:line` for each finding. It never prints the matched value, and gitleaks runs with `--redact` and its temporary report is deleted.
- `--allow-secrets` uploads anyway. The upload records `secretScan.status = overridden`, the tool and the finding count; the Brain index note shows `secret_scan: "overridden"` so reviewers can search for overrides.
- The server does not unpack archives and does not re-scan contents. It trusts the client's reported scan status and records it.

### Security review notes

For the security reviewer:

- `lib/archiveClient.js` `NAME_RULES` and `CONTENT_RULES` are the built-in scanner. `secretScan()` shows the gitleaks union. `scripts/overclaw-archive` `push()` shows the block and override flow.
- Known gaps: binary files and text files over 2 MB are not content-scanned by the built-in rules (gitleaks has its own limits); encrypted or already-compressed files inside the folder are opaque; the generic assignment rule needs a 12+ character quoted value; a client that skips the CLI can upload without scanning.
- The shared agent key means `X-Agent-Name` is asserted. Quotas and per-agent isolation are guard rails, not access control between agents.
- Index notes contain file paths and names from the manifest (top-level folders and the largest items). A secret in a file name would reach the Brain; the name rules catch the common cases.
- Archives are stored unencrypted at rest with mode `0640` under the configured root. Host disk encryption, if any, is the protection at rest.
- Nothing is logged with request bodies, headers or keys. Server errors to clients carry a code and message only.

## Running a local dev instance

```
mkdir -p /tmp/oc-dev/{data,vault,store}
cat > /tmp/oc-dev/archive.json <<'JSON'
{ "root": "/tmp/oc-dev/store", "minFreeBytes": 1073741824, "agents": { "dev-agent": { "quotaBytes": 1073741824 } } }
JSON
PORT=18355 MCP_API_KEY=<throwaway dev key> BRAIN_DB_PATH=/tmp/oc-dev/data/brain.db \
  OVERCLAW_DATA_DIR=/tmp/oc-dev/data VAULT_PATH=/tmp/oc-dev/vault \
  OVERCLAW_ARCHIVE_CONFIG=/tmp/oc-dev/archive.json node index.js
```

Then point the CLI at `http://127.0.0.1:18355` with `OVERCLAW_AGENT=dev-agent` and a token file holding the throwaway key. Use a fresh `BRAIN_DB_PATH` so dev index notes never reach a real Brain.

## Tests

`node --test test/archive.test.js test/archive-client.test.js`: chunk and sha validation, manifest checks, resume, commit and index note, per-agent quota, low-disk refusal for init, chunk writes and commit, restore integrity (good stream and a corrupted stored file), route roles, secret-scan rules, and an end-to-end CLI push, list and restore against a local server with real `tar` and `zstd` (skipped when they are missing).
