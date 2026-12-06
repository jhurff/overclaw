# Brain Archive

Per-agent archive storage on the OverClaw host. An agent packs a folder into one `.tar.zst` (with a `manifest.json` inside), uploads it in chunks, and OverClaw keeps it outside the repo and outside the vault. Each committed archive gets a searchable index note in the Brain. Agents can list their archives with quota usage and restore any of them with a sha256 check.

The feature is off until a config file exists on the host (see [Config](#config)). With no config, every archive route answers `503`.

## How it fits together

`push` **streams**: nothing the size of the folder is ever written to the agent's disk.

```
agent host                                   OverClaw host
-----------                                  -------------
overclaw-archive push <folder>
  1. resolve the root (realpath; refuse symlinks, /, $HOME)
  2. ONE walk of the folder: inventory + secret scan of exactly the files
     that will be archived. Default and `--exclude` directories are skipped
     (not archived, not scanned). Findings block the push (exit 3).
  3. manifest.json built from that same walk (path, type, size, sha256, and
     the exclusion list with per-pattern file and byte counts)
  4. POST .../uploads {maxBytes}                   -> quota + disk check; the server
                                                      reserves maxBytes (an upper bound)
  5. PUT  .../uploads/<id>/manifest
  6. tar (explicit file list) | zstd  -> 8 MB chunks, each PUT as it fills
     (sha256 of the whole stream is computed on the fly; a tap decodes the
      stream again and checks every file against the manifest)
  7. re-walk the folder: any size/mtime/ctime/inode change since step 2 -> abort
  8. POST .../uploads/<id>/commit {size, sha256, totalChunks}
                                                   -> chunk lengths checked, whole
                                                      file re-hashed, moved into
                                                      <root>/<agent>/, index note written
  9. (--delete-local) only after: GET record (sha + size match), a FRESH re-download that
     is streamed (not stored): sha256 + size == record, zstd decode (zstd -t) ok, tar
     listing == manifest, and a full re-hash of the folder == manifest. If any excluded
     paths still exist (for example node_modules/, build/, dist/, out/), the folder is
     kept and the command exits 4 unless --delete-excluded is also passed. Any other
     failure also keeps the folder and exits 4
```

The only local disk use is the small manifest and file list in `--work-dir` (default: system temp, mode 0700). Peak disk use on the agent host does not depend on folder size. A test runs a 14 MB push under `ulimit -f 2048` (no file may exceed 2 MB) to prove this.

**Resume is dropped.** An interrupted push aborts its server-side upload and the next push starts over with a fresh walk, scan and manifest. There is no saved archive, saved state or saved scan result that can go stale. (The server still accepts fixed-size uploads with resume for other clients, but the CLI does not use that path.)

## Storage layout

```
<root>/<agent>/
  <id>.tar.zst          the archive (mode 0600; the root and agent folders are 0700)
  <id>.manifest.json    the manifest the client uploaded
  <id>.record.json      id, agent, size, sha256, source host and path, scan claim, note path
  .uploads/<upload>/    in-progress uploads: meta.json, data.part, chunks/<n> ("<sha256> <length>")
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
| `globalQuotaBytes` | 0 (no cap) | Optional cap on committed archives plus open reservations across **all** agents. An upload that would pass it is refused (`413 global_quota_exceeded`). Per-agent quotas still apply. |
| `uploadTtlHours` | 72 | Open uploads idle longer than this are deleted. |
| `agents.<name>.quotaBytes` | none | Per-agent quota. Committed archives plus open uploads count against it. |
| `agents.<name>.noteDir` | none | Per-agent Brain folder for index notes. `{agent}` and `{Agent}` are filled in. |
| `allowUnlistedAgents` | false | When false, an agent without an entry is refused (`403 agent_not_configured`). |
| `defaultQuotaBytes` | 0 | Quota for unlisted agents when `allowUnlistedAgents` is true. |
| `indexNote.dirTemplate` | `Archive/{Agent}` | Brain folder for index notes when the agent has no `noteDir`. |
| `indexNote.largestItems` | 10 | How many largest files the note lists. |

The root must not be inside, equal to, or contain the vault, the OverClaw repo or the data directory (symlinks are resolved); otherwise the feature stays off and logs why. It is created with mode 0700 and tightened to 0700 if an earlier version left it looser. Archive, manifest, record and upload files are 0600.

Agent names are plain lowercase (`^[a-z][a-z0-9-]{0,31}$`), the same value the agent sends in `X-Agent-Name`.

## Auth


The routes live under `/api/brain/archive` and use the existing Brain auth (the agent bearer key, or a dashboard session). No new keys, tokens, users or roles.

| Caller | Can |
|---|---|
| Agent key + `X-Agent-Name: <agent>` | Upload, list, read and restore **its own** archives only. `?agent=<other>` is refused. A missing or malformed `X-Agent-Name` is `400`. |
| Admin session | List every agent's usage (`GET /api/brain/archive`), list one agent (`?agent=`), read and restore any archive, and delete one (`DELETE /api/brain/archive/<id>?agent=<agent>`). Cannot upload. |
| Viewer or editor session | Refused (`403`). |
| Nobody | `401`. |

Note: the agent key is shared across the swarm, so `X-Agent-Name` is an asserted identity, not a proven one. The per-agent split stops mistakes (one agent filling or restoring another's space by accident); it is not a boundary against a caller who already holds the key. See [Security review notes](#security-review-notes).


### Deployment requirements (read this)

- `X-Agent-Name` is **unproven**. All agents share one key, so any holder of the key can claim any agent name and read, restore, fill or (for its own name) upload to that agent's space. The per-agent split prevents mistakes, not a hostile key holder. Real separation needs per-agent keys, which this feature deliberately does not add.
- Keep the OverClaw server on `127.0.0.1`, or reachable only over Tailscale or HTTPS, and let only hosts that run the CLI reach it. Do not expose the archive routes to the public internet.
- Archives are **not encrypted at rest** and the server does not re-scan them. Anything an agent uploads is readable by anyone with the key and by whoever can read `<root>` on the host.
- The scan result stored with each archive is a **client claim** (`unverified-client-claim`), never a server-verified fact.

## API

All JSON responses carry `ok`. Errors carry `code` and `error`, never stack traces or file system paths.

| Method and path | Body | Result |
|---|---|---|
| `GET /api/brain/archive` | | `{ usage, archives[] }` for the caller. Admin without `?agent=`: `{ agents[] }` usage for every agent. |
| `POST /api/brain/archive/uploads` | **Stream mode:** `{ name, maxBytes, sourceHost, sourcePath, secretScan }`. **Fixed mode:** `{ name, size, sha256, ... }` | `{ uploadId, mode, chunkSize, totalChunks (null in stream mode), received[], hasManifest }`. Fixed mode: same agent + sha256 + size returns the open upload (resume). Stream mode never resumes. |
| `GET /api/brain/archive/uploads/<uploadId>` | | Upload status. |
| `PUT /api/brain/archive/uploads/<uploadId>/manifest` | raw manifest bytes, `X-Manifest-Sha256` | `{ files }` |
| `PUT /api/brain/archive/uploads/<uploadId>/chunks/<n>` | raw bytes, `X-Chunk-Sha256` | `{ index, sha256, stored }`. Re-sending a stored chunk is a no-op. In stream mode a chunk that would pass `maxBytes` is refused (`413 over_max_bytes`). |
| `POST /api/brain/archive/uploads/<uploadId>/commit` | stream mode: `{ size, sha256, totalChunks }` | `{ archive }` record with `sha256` and `verified: true` |
| `DELETE /api/brain/archive/uploads/<uploadId>` | | Abort and delete the partial upload; frees the quota reservation. |
| `GET /api/brain/archive/<id>` | | The archive record. |
| `GET /api/brain/archive/<id>/manifest` | | The stored manifest. |
| `GET /api/brain/archive/<id>/download` | | Streamed `.tar.zst` with `Content-Length` and `X-Archive-Sha256`. |
| `DELETE /api/brain/archive/<id>?agent=<agent>` | | **Admin only.** Removes the archive files and its Brain index note. |

`secretScan` is `{ status: "passed" | "overridden", tool, findings, digest?, reason? }`. `overridden` requires `findings >= 1`, a 16-hex `digest` and a `reason` of at least 10 characters.

Error codes worth knowing: `chunk_sha_mismatch` (422), `bad_chunk_length` (400/409), `incomplete` (409, lists missing chunks), `extra_chunks` (409), `bad_chunk_count` (400), `over_max_bytes` (413), `sha_mismatch` (422, whole file; nothing committed), `quota_exceeded` (413), `low_disk` (507), `bad_manifest` (400), `bad_override` (400), `agent_not_configured` (403).

### Integrity checks

- Every chunk: length must be exactly `chunkSize` (the last one: the remainder) and its sha256 must match `X-Chunk-Sha256`.
- Manifest: sha256 must match `X-Manifest-Sha256`. `root` must be a **single path segment** (no `/`, `\`, `..`, empty or NUL). Every path must be relative with no `..`, entry `type` must be `file`, `dir` or `symlink`, and files need a size and sha256.
- Commit: every chunk present with the right length, no chunks past the end, assembled size equals the declared size, and the whole file is re-hashed and compared with the declared sha256. Only then is it moved into place.
- Restore (below) verifies the archive again on the client.

### Index note

Every commit writes a Brain note. File names, paths and host names are escaped (backticks, `[[ ]]`, `<`, `|`, newlines) so a hostile file name cannot inject markup or links. The frontmatter has `secret_scan: "unverified-client-claim"`, `secret_scan_claim`, `secret_scan_findings` and, for overrides, `secret_override_digest` and `secret_override_reason`.

## CLI: `scripts/overclaw-archive`

Node 18+ with built-ins only, plus **GNU tar or bsdtar** and `zstd` on the PATH. The CLI prefers `OVERCLAW_TAR` (an absolute path; a symlink is followed and the resolved target must be a regular executable GNU tar or bsdtar binary), then `gtar`, then `tar` if it is GNU, then `bsdtar`. On macOS, GNU tar (`brew install gnu-tar`, `OVERCLAW_TAR=/opt/homebrew/bin/gtar`) is still preferred: that Homebrew path is usually a symlink and is accepted after it is resolved. The system `bsdtar` is a supported fallback. The bsdtar path packs hard links as regular files (GNU uses `--hard-dereference`) and passes `--no-xattrs`, `--no-acls` and `--no-fflags` when the binary accepts them, so the archive holds only what the scan saw. `gitleaks` is optional but recommended.

```
export OVERCLAW_URL=https://<overclaw-host>
export OVERCLAW_AGENT=<your agent name>          # sent as X-Agent-Name
export OVERCLAW_TOKEN_FILE=<path to the existing agent key file>   # or OVERCLAW_TOKEN

overclaw-archive push <folder> [--dry-run] [--delete-local] [--delete-excluded]
                      [--exclude <glob>] [--no-default-excludes]
                      [--allow-secrets <digest> --allow-reason "<why>"]
                      [--no-gitleaks] [--max-scan-bytes <n>] [--work-dir <dir>] [--level 1-19]
overclaw-archive list
overclaw-archive restore <id> [dest] [--no-extract] [--force] [--no-verify-files]
```

Exit codes: `0` ok, `1` error (restore failures are `1`), `2` usage, `3` push blocked by the scan, `4` pushed but `--delete-local` was refused (the folder is kept, including when excluded paths such as `node_modules/` are still present and `--delete-excluded` was not passed), `130` / `143` interrupted by SIGINT / SIGTERM.

`--exclude <glob>` is repeatable. Default excludes (directory names at any depth): `node_modules`, `.next`, `out`, `dist`, `build`, `.cache`, `cache`, `.venv`. Turn them off with `--no-default-excludes`. Excluded paths are omitted from the archive and from the secret scan; the exclusion list and per-pattern file and byte counts are stored in the manifest and in the Brain index note. Patterns with `..` or an absolute path are refused, as are patterns that would exclude the archive root or `manifest.json`. A private key outside an excluded path still hard-blocks the push. A symlink whose path is not itself excluded is archived as a symlink, even if it points into an excluded directory.


**Interrupts.** On SIGINT or SIGTERM a push stops `tar` and `zstd`, aborts its server-side upload (releasing the quota reservation) and removes its stage folder before exiting. Nothing is committed. A hard kill (SIGKILL, power loss) cannot run cleanup; the server prunes the reservation after `uploadTtlHours`.

**Block messages.** The `--allow-secrets <digest>` hint and the digest are shown only when every finding is overridable. If any finding can never be overridden, the message says so and each such finding is marked.

**Roots.** The folder is resolved with `realpath`. A symlink root, `/`, `$HOME`, or any folder that contains `$HOME` is refused. The archived name is the folder's own basename.

### Restore

1. Fetch the record and manifest; refuse an unsafe `manifest.root` or path before touching the disk.
2. Download to `<id>.tar.zst.part`, hashing as it arrives; sha256 and size must match the record before the rename.
3. `zstd -t`, then list the tar and compare it with the manifest (missing, extra, wrong type, size, link target, entries under a symlink). Any difference stops the restore.
4. Extract into a fresh `mkdtemp` folder (mode 0700) with `--no-same-owner --no-same-permissions`, re-hash every file against the manifest, then move `<root>` into `dest`.
5. An existing `manifest.json` in `dest` is never deleted or replaced. An existing target folder is refused unless `--force`, which moves it aside as `<name>.old-<time>`.

Restore still downloads the whole file before extracting (see deferred items).

## Secret scanning

`push` scans exactly the entries it will archive, in the same walk that builds the manifest. A finding **blocks** the push (exit 3) and prints the file, line, rule and a digest, never the matching text. The scan covers:

- **Names** (`name:*`): `.env` and `*.env` (not `.env.example`), private key files, `*.pem *.key *.p12 *.pfx *.jks *.ppk *.kdbx *.ovpn`, cloud credential files, `kubeconfig` / `.kube/config`, service-account JSON, `.netrc .npmrc .pgpass .git-credentials`, `*.token`, `tokens.json`, `token.txt`, `secrets.*`, browser stores (`Cookies`, `Login Data`, `Local State`, `cookies.sqlite`, `logins.json`, `key4.db`), anything under `.ssh/` except `known_hosts`, `config` and `*.pub`, Terraform state, and `.gitleaksignore` / `.gitleaks.toml` anywhere in the tree (`name:gitleaks-config`).
- **Contents**: private key blocks, cloud and SaaS API keys, tokens, JWTs, URLs with passwords and generic `password=` style assignments. Lines longer than 20,000 characters are scanned in overlapping windows. UTF-16 files (BOM or NUL-interleaved) are decoded and scanned.
- **gitleaks** (when installed) over the folder, and over the history of every `.git` directory.
- **Unscanned content** is a finding too, so nothing passes silently:

| Rule | Meaning | Overridable |
|---|---|---|
| `unscanned:too-large` | file bigger than `--max-scan-bytes` (default 2 MB) | yes |
| `unscanned:binary` | binary content that cannot be read as text | yes |
| `unscanned:git-history` | a `.git` directory when gitleaks is not available | yes |
| `unscanned:unreadable` | file could not be opened or read | **no** |
| `unscanned:special-file` | socket, device or FIFO | **no** |
| `unscanned:changed-during-scan` | file changed while it was being read | **no** |
| `unscanned:gitleaks-ignore` | a `.gitleaksignore` or `.gitleaks.toml` is present and gitleaks could not be isolated from it | **no** |
| any `private-key*` rule | a private key block or key file | **no** |

### gitleaks isolation

gitleaks runs with an explicit `--config` owned by OverClaw, an empty `--gitleaks-ignore-path`, an empty working directory and no `GITLEAKS_*` environment variables. The binary is `OVERCLAW_GITLEAKS` if set, otherwise `gitleaks` on `PATH`.

That is not enough on its own. In current gitleaks (verified 8.30.1), `Detector()` still loads `<source>/.gitleaksignore` even when `--gitleaks-ignore-path` points elsewhere, so a fingerprint in that file can hide findings only gitleaks would catch, including git history. A `.gitleaks.toml` in the folder is already overridden by `--config`, but is treated the same way.

When either file is present anywhere in the tree it is flagged by name (`name:gitleaks-config`). Then:

- **Preferred, no folder copy:** on Linux, gitleaks is started inside `unshare --user --map-root-user --mount`, and an overlay (a nonce file, or OverClaw's own config) is bind-mounted over every `.gitleaksignore` and `.gitleaks.toml`. `unshare` and `mount` are resolved to `/usr/bin` or `/bin` at startup and never taken from `PATH`. The script runs under `set -eu`, `lstat`s each hide path and requires a regular file (not a symlink), exits with a distinct code if any `mount --bind` fails, and `cmp`s the path against the overlay before gitleaks starts. A success marker is written only after those checks. Peak extra disk use is a few kilobytes. The original files are not renamed or rewritten; this is tested with a fingerprint taken from a real gitleaks report.
- **Fallback:** if isolation is not available (macOS, no `unshare`, a symlink at that name) or the isolated run does not fully succeed (non-zero exit, a signal, or a missing success marker), we do not stage a copy of the folder and we do not trust the gitleaks result. The push is blocked with a non-overridable `unscanned:gitleaks-ignore` finding.

Inline `gitleaks:allow` comments are still honoured by gitleaks itself; the built-in scanner has its own rules that ignore them.

### Overrides

Every block prints a 16-hex **digest** of the findings (rule, file, line; no values). To push anyway, a human who has looked at the findings passes both:

```
--allow-secrets <digest> --allow-reason "why this is fine (10+ chars)"
```

The digest must match the current findings, so the override stops working if the folder changes. A wrong digest or a missing reason is refused. Findings of the non-overridable kinds above can never be overridden. The digest, the reason and the finding count are stored in the record and in the Brain note.

### Known limits

Encrypted, compressed or otherwise opaque files cannot be scanned (binary files are flagged, not read); a secret in a low-entropy form no rule knows will pass; the server does not re-scan; archives are not encrypted at rest; the scan result is a client claim.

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

`node --test test/archive.test.js test/archive-scan.test.js test/archive-tar.test.js test/archive-client.test.js`

- server: chunk and sha validation, manifest and `root` checks, fixed and stream uploads, quota reservation, commit checks, index note escaping, low-disk refusal, restore integrity, route roles.
- scan: name rules, `.ssh` allow list, long lines, UTF-16, big/binary/unreadable/special files, override rules, gitleaks config/ignore/env bypass attempts, a real gitleaks fingerprint in `.gitleaksignore`, `.git` history.
- tar: the pure-JS tar reader, manifest comparison, safe-root and safe-path rules.
- follow-ups: `--delete-local` re-download verification (corrupted download keeps the folder, in process and through the CLI, exit 4), no override hint for non-overridable findings, SIGTERM mid-upload cleanup, root guard and file modes, global cap. Test temp dirs are removed when the test process exits.
- client (end to end, real `tar`, `zstd` and an in-process server): round trip with symlinks, hard links and odd names, streaming under a 2 MB file-size limit, stale-resume scenario, a file changed during the archive, `--delete-local` checks, override flow, symlink / `/` / `$HOME` roots, malicious `manifest.root`, a crafted archive that differs from its manifest, a corrupted stored archive, the admin delete route.

Tests that need tar and zstd skip themselves when they are missing. A bsdtar round-trip test runs when `bsdtar` is installed.

## Deferred / follow-ups

- Restore downloads the whole file before extracting; it is not streamed.
- No server-side re-scan, no encryption at rest.
- No `retentionDays` auto-delete: deleting data on a timer is an owner decision (admin `DELETE` exists for manual cleanup).
- Per-agent keys (needed to prove `X-Agent-Name`).
- (done) bsdtar is a supported fallback when GNU tar is not available.
- CodeQL flags `lib/archive.js` (path expressions and request-parameter typing on ids that are already checked by strict regexes, and no rate limiting on the routes). Not required checks; to be tightened in a separate change.
- A hard kill (SIGKILL) cannot run the signal cleanup; the reservation is pruned after `uploadTtlHours`.
