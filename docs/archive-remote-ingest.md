# Brain Archive remote ingest (design)

Status: design only. No code, no buckets, no credentials and no cloud changes have been made. This document is the review surface for a later implementation, after the operator approves the store and the identities listed at the end. [Phase 1](#phase-1) is a planned, narrower first slice: GCS, no relay, one pilot agent, with age encryption, a host re-scan and signed receipts, aiming to ship in days once the cloud resources exist. The relay and multi-agent support stay in a later phase.

Today an agent can push, list and restore only if it can make HTTPS calls to the OverClaw host. Agents on computers with no LAN path and no tailnet cannot. The aim is to make Brain Archive work for those agents as an OverClaw feature, with no Tailscale, no Funnel and no new inbound ports on the OverClaw host. The existing server API, on-disk layout, quotas, disk floor and index notes stay as they are. The host's listen address is unchanged.

Local and LAN clients keep using the current API. Remote ingest is an additional transport into the same store.

## Shape: pull-based staging inbox

```
agent host                            object store                         OverClaw host
----------                            ------------                         -------------
scan (unchanged)                      private bucket                       poller (outbound only)
tar | zstd | age (host pubkey)  -->   inbox/<agent>/uploads/<id>/          GET / list / delete
chunked ciphertext + envelope   -->   (inbox lifecycle: 7 days)

                                      receipts/<agent>/<id>.json      <--  signed after commit
agent Get/Head receipt          <--

restore request Put             -->   outbox/<agent>/requests/
                                      outbox/<agent>/objects/...      <--  host stages age ciphertext
agent reads ticket, then a      <--   outbox/<agent>/tickets/...           no Put/Delete/Copy for agents
15-minute signed GET of one object
```

1. The CLI does the same secret scan as today. Findings still block the push unless overridden under the existing rules. A token holder can also PUT objects without the CLI, so the host does not trust the client's scan claim. After decrypt and before commit, the poller re-scans with the same isolated gitleaks path the CLI uses, and refuses any finding that cannot be overridden.
2. The CLI streams `tar | zstd` into `age` encryption to the host's age public key, then PUTs the ciphertext in 8 MB objects under `inbox/<agent>/uploads/<upload-id>/` (chunk-000000, chunk-000001, ...). The manifest is also age-encrypted as its own object. Nothing the size of the folder is staged in the clear on the agent's disk, and no plaintext archive is written to the bucket.
3. After every ciphertext chunk and the encrypted manifest are up, the CLI writes a small plaintext `complete.json` last. That envelope holds only what the poller needs to decide whether to download: agent name (informational; the path is authoritative), upload-id, totalChunks, ciphertext size, `cipherSha256`, claimed inner `tar.zst` size, claimed `innerSha256`, and the secret-scan claim (status, digest, reason, finding count). The poller ignores an upload until this object exists. It checks the envelope against `maxArchiveBytes` and the agent's quota before downloading anything.
4. A worker on the OverClaw host, running as a timer next to the existing service, reaches the bucket outbound. It lists recent `complete.json` objects. It rejects any key that contains `..` or `//`, and any agent name that fails `AGENT_RE`. For an accepted upload it HEADs each object, pins the etag (or generation), and downloads each object once into a 0700 temp folder, reading the pinned version. If any etag or generation changes during that download, the upload is rejected. The poller then verifies `cipherSha256` on those exact bytes, decrypts with the host age private key, verifies `innerSha256` of the inner `tar.zst`, caps zstd output while decoding, and compares the tar listing to the decrypted manifest, using the same path and `root` rules as local commit and restore.
5. Still in the temp folder, the poller extracts the tar (symlink-safe, output capped) and runs the isolated gitleaks scan. Non-overridable findings refuse the upload, even if the envelope claims an override. Overridable findings are accepted only when the envelope carries a digest and reason that match the *server* scan, under the same rules as the CLI. Only then does the poller hand the inner `tar.zst` to the existing archive store (quota, disk floor, index note, record). The on-disk files and index note are identical to a local commit. The store's `sha256` remains the inner `tar.zst` hash.
6. After a successful commit, the worker writes a *host-signed* `receipts/<agent>/<upload-id>.json` (signature over the receipt body; see [Receipts](#receipts)). The body includes `{ status: "committed", archiveId, cipherSha256, innerSha256, size, verified: true }`. This signed receipt is what the CLI must verify before `--delete-local`. Then, and only then, it deletes the staged inbox objects. If that delete fails, the 7-day inbox lifecycle still removes them; the receipt is kept (receipts are not on the 7-day delete rule) and the host also records `upload-id + innerSha256 + size` so a later poll cannot commit twice.
7. On refusal (quota, disk floor, verification failure, scan failure, etag change) the worker writes a signed receipt with `status: "rejected"` and a code, and does not commit. Transient `low_disk` is retried until success, expiry or a later rejection. A quota rejection stays until the inbox objects expire; the agent can push again once space exists.
8. Restore is the reverse, and also encrypted. The agent PUTs `outbox/<agent>/requests/<archive-id>.json`, including an age public key for this restore. Agents may Put only under `outbox/<agent>/requests/`. They never receive Put, Delete or Copy on outbox objects or tickets. The worker, after checking that the archive belongs to that agent, encrypts the inner `tar.zst` to that public key, stages the ciphertext under `outbox/<agent>/objects/`, and writes a ticket that names the object key, the hashes, the size and an expiry (hours, not days). The ticket does not contain a signed URL. The agent asks the relay to mint a 15-minute signed GET for that one object, downloads it, and decrypts locally. After a successful download (or when the ticket expires) the worker deletes the staged object and the ticket.

The host never accepts a new inbound port or Funnel route for this feature.

## Hashes: ciphertext vs inner archive

Two hashes travel with every upload. They are not interchangeable.

| Field | What it covers | Where it is used |
|---|---|---|
| `cipherSha256` | SHA-256 of the age ciphertext (the concatenation of the inbox chunk objects, or the single outbox object) | `complete.json`, the poller's first check after the pinned download, the signed receipt |
| `innerSha256` | SHA-256 of the plaintext `tar.zst` produced by decrypt (the same hash the store already records as `sha256`) | store record, index note, zstd and tar-listing checks, `--delete-local` content checks, the signed receipt |

The poller verifies `cipherSha256` before it decrypts, and `innerSha256` after. `--delete-local` checks both fields on a valid signed receipt, then re-downloads a host-staged copy and checks `innerSha256`, zstd decode and the tar listing against that copy. A receipt that only echoes a client-supplied hash, or a hash of the ciphertext labelled as the store `sha256`, is not sufficient.

## Object layout

```
<bucket>/
  inbox/<agent>/uploads/<upload-id>/
    manifest.json.age
    chunk-000000
    chunk-000001
    complete.json
  receipts/<agent>/<upload-id>.json
  outbox/<agent>/requests/<archive-id>.json
  outbox/<agent>/objects/<archive-id>.tar.zst.age
  outbox/<agent>/tickets/<archive-id>.json
```

`<agent>` is the same lowercase agent name the archive store already uses and must match `AGENT_RE`. `<upload-id>` is a new 32-hex id chosen by the CLI, distinct from the final archive id the store assigns at commit. The bucket is private: uniform access, public access prevention, no public ACLs, and object versioning on.

Lifecycle (distinct from versioning):

- `inbox/` objects are deleted 7 days after creation.
- `receipts/` are kept. A 7-day delete on receipts would let the same `upload-id` commit twice. The host also stores an idempotency key (`upload-id` + `innerSha256` + size) so a missing receipt object cannot replay a commit.
- `outbox/` objects, tickets and requests expire in hours (a few hours, not days).

## Encryption and host keys

Every inbox archive and every outbox object is encrypted with `age` before it is written to the bucket. The host holds an age key pair:

- The public key is distributed to agents (config or the relay). It is not a secret.
- The private key lives only on the OverClaw host, mode 0600, owned by the service user. It is installed through the operator's existing host secret-card process. It is not in the repo, not in the staging bucket, and not on any agent.

A second host key signs receipts (Ed25519, or equivalent). The private half is installed the same way, on the same secret card. Agents verify with the public half. HMAC is not used for receipts: verification would require a shared secret on every agent.

The poller's bucket credential and the age / signing private keys are separate secrets. A stolen ingest credential can read and delete ciphertext, but cannot decrypt it. A stolen age private key can decrypt, so it is stored and rotated independently.

## Receipts

The host signs every receipt (committed or rejected). The signature covers the canonical receipt body, including `status`, `upload-id`, `agent`, `archiveId` (when committed), `cipherSha256`, `innerSha256`, `size` and a issued-at timestamp.

Agent credentials can only `Get` and `Head` `receipts/<agent>/`. They are never granted `Put`, `Delete` or `Copy` on that prefix. A written receipt that does not verify under the host public key is ignored.

`--delete-local` on a remote push:

1. Waits for a receipt at `receipts/<agent>/<upload-id>.json`.
2. Verifies the host signature. No valid signature means refuse; the local folder is kept.
3. Checks the body: `status` is `committed`, the agent and upload-id match, and `innerSha256` / `cipherSha256` / size match what this CLI run produced.
4. Downloads a copy the host has staged (the same outbox path as restore, encrypted to an ephemeral agent public key) and repeats the content checks already used on the local API: hash, capped zstd decode, tar listing against the manifest, folder re-hash.
5. Only then does it delete the local folder.

A forged or unsigned receipt, or a receipt whose hashes do not match the staged copy, is refused.

## Credential model

Two options remain. The constraint is: no inbound to the OverClaw host, no shared admin key in agent environments, per-agent scope, and no long-lived JSON keys if they can be avoided.

Option A on R2 is **out**. Durable R2 API tokens are scoped to the whole bucket, not to a prefix. A long-lived R2 token on an agent would be able to read and write every prefix. A pilot without a minting relay can only run on **GCS**, and only with IAM conditions that pin each agent identity to `inbox/<agent>/`, `receipts/<agent>/` and `outbox/<agent>/requests/` plus `Get`/`Head` on `receipts/<agent>/` and `outbox/<agent>/tickets/`. Even then, those keys are long-lived and rotation is manual. That is the documented no-relay fallback, and it is GCS-only.

### Option B: the OverClaw host mints signed URLs

Short-lived signed URLs are the right kind of credential, but the agent has to ask the host to mint them. That needs an inbound path to the host, which this design is not allowed to add. Option B is rejected.

### Option C (recommended): a small relay mints prefix-scoped, short-lived credentials

A tiny HTTPS service that is not the OverClaw host (a Cloudflare Worker on the operator's existing Cloudflare account, or a Cloud Run service if the store is GCS) authenticates the agent and mints credentials. The relay is an inbound endpoint, but it is not on the OverClaw host. Agents already make outbound HTTPS. The host still only makes outbound calls to the bucket.

Minting rules (required, not optional):

- Use an **explicit action list**, never the `object-read-write` or `object-read-only` presets. Those presets include list and write across a broader scope than we want.
- **One mint per prefix.** The requested prefix must have a trailing slash, and the agent segment must match `AGENT_RE`. The relay will not mint a credential that spans more than one prefix.
- Allowed mints for an authenticated agent:
  - `inbox/<agent>/uploads/`: `PutObject`, `CreateMultipartUpload`, `UploadPart`, `CompleteMultipartUpload`, `AbortMultipartUpload`.
  - `receipts/<agent>/`: `GetObject`, `HeadObject` only.
  - `outbox/<agent>/requests/`: `PutObject` only.
  - `outbox/<agent>/tickets/`: `GetObject`, `HeadObject` only.
  - A single outbox object, after a ticket exists: one signed GET (`GetObject` / `HeadObject`) for that object key only, TTL about 15 minutes.
- Never grant `CopyObject`, `DeleteObject`, `DeleteObjectsByPrefix`, `ListBucket` or `ListObjects` to an agent credential. Never grant `Put`, `Delete` or `Copy` on `receipts/`, on `outbox/<agent>/objects/`, or on tickets.
- TTL for prefix credentials is 15 to 60 minutes, reminted as the stream continues.

Tests that must pass before a pilot:

- A minted inbox or requests credential cannot `Put` (or `Delete` or `Copy`) a receipt.
- A credential minted for agent A cannot read or write agent B's prefixes.
- A minted credential cannot list the bucket.

### Relay token lifecycle

The agent presents a per-agent archive token (`OVERCLAW_ARCHIVE_REMOTE_TOKEN` or a file), issued by the operator and distinct from the Brain API key. The shared Brain key is not used and is not sufficient: it would let any holder of that key claim any agent name.

- **Mint.** The operator issues a high-entropy token bound to exactly one agent name that already passes `AGENT_RE`. One token, one agent. The token is delivered to that agent out of band and is not written to the bucket or to index notes.
- **Store.** The relay stores only a hash of the token (SHA-256, with a server-side pepper in Worker secrets), plus the agent name, issued-at, and a revoked flag. The plaintext token is not stored.
- **Rotate.** The operator issues a new token for the same agent, updates the agent, then revokes the old hash. There is no implicit overlap: a revoked hash fails the next request.
- **Revoke.** Revoke takes effect immediately. The relay does not cache an auth decision past the current request.
- **Rate limits.** Mints and failed authentication are rate-limited per token hash, per agent and per source address.
- **Logging.** The relay and the poller never log tokens, token hashes in a reversible form, temporary credentials, or signed URLs (not in application logs, not in index notes, not in receipts, not in tickets).
- **Parent R2 token.** The token the Worker uses to call `temp-access-credentials` is bucket-scoped and lives only in Worker secrets. It is not on the OverClaw host, not in the repo, and not on any agent.

For GCS, the relay's service account signs V4 URLs or mints a short-lived STS token limited by IAM conditions to the same prefixes and actions as above. The same token lifecycle applies.

**Pick: option C.** The no-relay pilot is GCS-only, with prefix IAM conditions, as described at the start of this section. Option B is rejected. Option A on R2 is rejected.

### Who signs restore URLs, without a key file on the agent

The agent does not hold a bucket signing key. After a restore request appears, the host poller stages the encrypted object and writes a ticket that names the object, the hashes, the size and the expiry. The ticket does not include a signed URL. The agent then asks the relay for a 15-minute signed GET of that one object, downloads it, and decrypts with the age key it put in the request. The worker deletes the object after download or expiry. Signed GET URLs are never written to notes, receipts, tickets or logs.

### Identity of the host poller

The poller is a dedicated identity, not an agent key and not an admin session.

- GCS: a service account such as `overclaw-archive-ingest@<project>.iam.gserviceaccount.com` with `get`, `list` and `delete` on `inbox/` and `outbox/`, `get` and `create` (not delete-by-agent) on `receipts/`, and `create` plus `delete` on `outbox/`. No write to other buckets, no `storage.admin`.
- R2: a bucket-scoped API token used only by the poller, with object read, write and delete on this one bucket.

The OverClaw host is a machine in the operator's home, not a VM in the same cloud, so Workload Identity Federation would take extra setup. The practical first step is a credential file on the host:

```
/home/<service-user>/.config/overclaw/archive-ingest.json
```

Mode 0600, owned by the service user, path referenced from `config/archive.json` as `remote.credentialFile`. It is not in the repo, not in the vault and not in environment files that get logged. The age private key and the receipt signing key are not in this file; they arrive through the secret-card process and are referenced by separate paths in config. Federation without a key file is a later hardening step, not required to ship.

## Inbox TOCTOU, size caps and the poller

The poller treats every object as untrusted.

- Path checks: a key with `..` or `//`, or an agent name that fails `AGENT_RE`, is skipped and logged (without the object body).
- Size checks: before any download, `complete.json` is compared to `maxArchiveBytes` and to the agent's remaining quota (and the optional global cap). The ciphertext size is used as a lower bound; a claimed inner size above the cap also refuses. No chunk is pulled if either check fails.
- Download once: each object is HEADed, the etag or generation is pinned, and the object is written into a 0700 temp folder under the archive root. The poller commits (or hashes and decrypts) those exact bytes. If a later HEAD or the download response shows a different etag or generation, the upload is rejected. Versioning is on, so an overwrite becomes a new version and will not silently replace the pinned one.
- zstd cap: while decompressing the inner `tar.zst`, output is capped (the declared sum of manifest file sizes, themselves capped, or a configured uncompressed ceiling, and never enough to breach `minFreeBytes`). Crossing the cap aborts, the temp is deleted, and the receipt is `rejected`. The existing `archiveTar` path has no expansion cap today; this cap is required so a zstd bomb cannot fill the host.
- Temporary disk: a pull needs space for the ciphertext, the inner `tar.zst`, and the extracted tree used for the server re-scan. The poller will not run a pull that would leave the host below `minFreeBytes`.
- Agent identity for the store commit comes from the object path, not from a field the client can set independently. A `complete.json` whose claimed agent does not match the path is rejected.

## Provider recommendation: R2 first, GCS acceptable

A read-only check of the operator's connected Cloudflare account (December 2026) returned: R2 is **not enabled** ("Please enable R2 through the Cloudflare Dashboard."). Nothing was enabled. There are no R2 buckets today. Enabling R2, creating a bucket, or creating tokens are operator decisions and are listed under [Asks for the operator](#asks-for-the-operator).

**Recommend Cloudflare R2** if the operator is willing to enable it on that account:

- Internet egress is free. That is the line item that makes GCS more than pennies when Always Free does not apply.
- Temporary credentials can be prefix-scoped and given an explicit action list, which is the recommended minting path.
- The existing Cloudflare connection can be used later to create the bucket, once approved. This design does not do that.
- The published free tier (10 GB-month, 1 million Class A, 10 million Class B, free egress) covers the modelled pilot and the 10 GB/month steady state, unless the account already uses R2 elsewhere (it does not, today).

Enabling R2 is the operator's call. It is likely to need a payment card on file. R2 has no hard stop that refuses further writes when spend exceeds the free tier; overage is billed at list rates. That is not a reason to reject R2 at this volume (modelled spend is still zero or pennies), but it should be an informed yes.

**GCS remains a sound fallback** if the operator prefers to stay in an existing GCP project. It has stronger native prefix IAM, which is the only way to run a no-relay pilot. A bucket in a project already used for another product should be an explicit yes, not an assumption. To use Always Free, the bucket must be in `us-east1`, `us-west1` or `us-central1`.

The CLI and poller should speak the S3-compatible API (R2 and GCS XML/S3 interop) so the provider is a config value, not a code fork.

## Cost estimate (December 2026 public list prices, excluding tax)

Assumptions: 8 MB chunks; one encrypted manifest, one `complete.json` and one receipt per upload; inbox objects live 7 days; receipts are kept (their size is negligible); "25 GB pilot" is one 25 GB push (3,200 chunks) that the host pulls, with an optional one-time restore of the same bytes; "10 GB/month steady" is 10 GB pushed and pulled each month, with an optional matching restore. Storage is GB-month, so 25 GB held 7 days is 25 * 7/30 = 5.8 GB-month. Age ciphertext is slightly larger than the inner `tar.zst`; the tables use the inner size, which is close enough at this precision.

### GCS, with Always Free applied

Always Free (per billing account, only in `us-east1`, `us-west1` and `us-central1`, aggregated): 5 GB-month Standard storage, 5,000 Class A operations, 50,000 Class B operations, and 100 GB/month egress from North America to destinations other than China and Australia. If the bucket is in one of those three regions and the billing account has not already used the allowance, the modelled figures are:

| Scenario | Storage | Ops | Egress | Total |
|---|---|---|---|---|
| 25 GB pilot, ingest only | about $0.02 (5.8 minus 5 GB-month) | pennies (about 3,200 Class A PUTs, near the 5,000 free cap) | $0 (25 GB is under 100 GB) | pennies |
| 25 GB pilot, ingest + one restore | about $0.02 | pennies | $0 (50 GB is under 100 GB) | pennies |
| 10 GB/month, pull only | $0 (about 2.3 GB-month is under 5) | $0 | $0 | $0 |
| 10 GB/month, pull + restore | $0 | $0 | $0 | $0 |

### GCS, if Always Free does not apply

If the bucket is outside those three regions, or the billing account has already used the allowance, list rates apply (Standard storage about $0.020/GB-month, Class A $0.005/1,000, Class B $0.0004/1,000, internet egress about $0.12/GB):

| Scenario | Storage | Ops | Egress | Total |
|---|---|---|---|---|
| 25 GB pilot, ingest only | $0.12 | $0.02 | $3.00 | about $3.14 |
| 25 GB pilot, ingest + one restore | $0.12 | $0.03 | $6.00 | about $6.15 |
| 10 GB/month, pull only | $0.05 | $0.01 | $1.20 | about $1.26/month |
| 10 GB/month, pull + restore | $0.05 | $0.01 | $2.40 | about $2.46/month |

### R2

R2 Standard, published rates: storage $0.015/GB-month, Class A $4.50/million, Class B $0.36/million, egress $0. The modelled storage (5.8 GB-month for the pilot, about 2.3 GB-month at 10 GB/month with a 7-day inbox life) and the operation counts (a few thousand) sit inside the free tier if it is available:

| Scenario | Storage | Ops | Egress | Total |
|---|---|---|---|---|
| 25 GB pilot, ingest only | $0 (free tier) | $0 | $0 | $0 |
| 25 GB pilot, ingest + one restore | $0 | $0 | $0 | $0 |
| 10 GB/month, pull and/or restore | $0 | $0 | $0 | $0 |
| Same, if the free tier is already used up | about $0.09 | pennies | $0 | pennies |

The relay (a Cloudflare Worker) is a small number of request-and-CPU units, also typically inside a free or very cheap allowance at this volume. It is not a paid add-on plan. Enabling R2 itself may still require a card on file, as noted above, and overage is not hard-stopped.

**Plainly:** if GCS Always Free is available in `us-east1` (or `us-west1` / `us-central1`) and is not already consumed, a 25 GB pilot and a 10 GB/month cadence are pennies or zero, not three dollars. If Always Free does not apply, GCS egress is the expensive part: about $3 to pull a 25 GB pilot, about $6 with a restore, and about $1.20 per 10 GB pulled each month. R2, if enabled, brings the same traffic to zero egress and, with the free tier, to zero or pennies, with no regional restriction. That is still the reason to prefer R2. No paid plan is required in either case beyond ordinary usage, but R2 enablement likely needs a card and will bill list rates if usage later exceeds the free tier, with no hard cap.

## Failure modes and security

| Case | Handling |
|---|---|
| Replay of a completed inbox | Receipts are kept (not on the 7-day lifecycle). The host also records `upload-id + innerSha256 + size`. A second poll is a no-op: it will not commit twice. |
| Forged or hostile manifest | The manifest is untrusted and is decrypted only after `cipherSha256` matches the pinned bytes. The poller re-hashes the inner `tar.zst`, decodes with a zstd cap, compares the tar listing, and applies the same path and `root` rules as local restore. A mismatch writes a signed `rejected` receipt and does not commit. |
| Forged agent in the envelope | The poller takes the agent from the object path (after `AGENT_RE`, and after rejecting `..` and `//`). A `complete.json` whose claimed agent disagrees is rejected. |
| Cross-agent prefix access | The relay (or GCS IAM conditions, in the no-relay GCS fallback) refuses to mint credentials outside the one requested prefix. Tests assert a credential cannot read another prefix or list the bucket. |
| Partial upload | No `complete.json` means the poller does not pull. Inbox lifecycle deletes the leftovers after 7 days. The CLI treats a missing receipt as in-progress or failed and can retry with a new upload-id. |
| Poisoned staged objects / etag change | Objects are downloaded once, with etag or generation pinned, and those exact bytes are what get hashed and committed. A change mid-pull rejects the upload. Versioning is on. The poller never trusts the client hashes without recomputing them. |
| zstd bomb | Decompression output is capped. Crossing the cap rejects the upload and deletes the temp. The extract used for the server re-scan is also capped and is removed afterwards. The disk floor still applies. |
| Worker crash mid-move | Downloads land in a 0700 temp directory under the archive root. Commit uses the existing store move-into-place. A crash before commit leaves a temp that the next poll retry discards. A crash after commit but before inbox delete: the next poll sees the receipt or the idempotency record and deletes. A crash after commit but before the receipt is written: the next poll sees the store record / idempotency key and writes the signed receipt rather than committing twice. |
| Lifecycle expiry before pull | If `complete.json` has vanished and there is no store record, the CLI must push again. The poller runs about once a minute, so a healthy host has days of margin on a 7-day inbox. An unprocessed `complete.json` older than 24 hours should be flagged in the host log (and later in a heartbeat). Receipts do not expire on that rule. Outbox objects and tickets expire in hours; a late download needs a new request. |
| Stolen agent archive token | It can only ask the relay to mint that one agent's prefixes, for a short TTL, with the action lists above. It cannot put a receipt, cannot read other agents, and cannot call OverClaw admin routes. It can upload ciphertext, which is why the host re-scans and why non-overridable findings always refuse. Revoke the token immediately; the next mint fails. |
| Stolen host ingest credential | It can read and delete ciphertext in the staging bucket and, if abused, stage hostile outbox objects. It cannot decrypt archives (age private key is separate) and cannot change OverClaw config or the Brain token. Keep the file 0600; rotate if it leaks. |
| Stolen age private key | An attacker who also has bucket access can decrypt staged and historical inbox ciphertext that has not yet been deleted. Rotate the age key, and treat in-flight inbox objects as compromised. Receipts already committed to the host store are not rewritten. |
| `--delete-local` without a valid signed receipt | Refused. The CLI must verify the host signature, then the hashes and a download of the host-staged copy. An unsigned, forged or mismatched receipt keeps the folder. |
| Inbox objects left in the clear | They are not. Chunks and the manifest are age-encrypted to the host public key before the first PUT. Outbox objects are age-encrypted to the requesting agent's public key. |

The existing notes still apply: `X-Agent-Name` on the local API is an asserted identity under a shared key; remote ingest does not use that key. Archives at rest on the host are stored as they are today (inner `tar.zst`). The secret-scan field in the index note records both the client's claim and the server re-scan result.

## CLI and host config (for the later build)

The existing commands stay. The CLI chooses the remote transport when `OVERCLAW_ARCHIVE_REMOTE=1` (or `--remote`) is set, otherwise it uses the host API as today.

```
overclaw-archive push <folder> --remote
overclaw-archive list --remote
overclaw-archive restore <id> [dest] --remote
```

`--delete-local` on a remote push waits for a host-signed `committed` receipt, verifies the signature, then does the content checks against a host-staged copy, as described under [Receipts](#receipts).

Host `config/archive.json` gains an optional block (names illustrative):

```json
"remote": {
  "enabled": true,
  "provider": "r2",
  "bucket": "overclaw-archive-inbox",
  "endpoint": "https://<accountid>.r2.cloudflarestorage.com",
  "credentialFile": "/home/<service-user>/.config/overclaw/archive-ingest.json",
  "ageKeyFile": "/home/<service-user>/.config/overclaw/archive-age.key",
  "receiptKeyFile": "/home/<service-user>/.config/overclaw/archive-receipt.key",
  "pollSeconds": 60
}
```

The public halves of the age and receipt keys are not secrets and can be distributed to agents. With `remote.enabled` false or absent, behaviour is exactly as today.

## Abuse tests (required in the first build)

The first build is not complete without tests for:

- Receipt forgery: an unsigned or wrongly signed receipt is ignored, and `--delete-local` keeps the folder.
- Prefix escape: a minted credential cannot read or write another agent's prefix, cannot list the bucket, and cannot put a receipt.
- Etag or generation change mid-pull: the poller rejects and does not commit.
- zstd bomb: decompression above the cap is rejected, and the host is not filled.
- Forged manifest agent: a `complete.json` or manifest that names a different agent than the object path is rejected.
- `--delete-local` without a valid signed receipt: exit non-zero, folder kept.


## Phase 1

Plan only. This section is the proposed first slice so a single remote agent can archive without Tailscale, without a minting relay, and without waiting on R2. It has not been built, and none of the cloud resources below have been created.

### Scope

In scope for Phase 1:

- One GCS bucket and the no-relay credential path (a long-lived service account key held by the pilot agent, limited by IAM prefix conditions). R2 and the minting relay are out.
- A single configured pilot agent. The poller and the CLI refuse any other agent name on the remote path. Multi-agent support comes later, with the relay.
- The security controls already required of the full design: client-side `age` encryption to the host public key before the first PUT; outbox objects encrypted to an agent-supplied public key; host re-scan after decrypt (same isolated gitleaks, non-overridable findings always refuse); host-signed receipts; `--delete-local` verifies the signature and a host-staged copy; inbox TOCTOU (download once, pin etag or generation); size check against `maxArchiveBytes` and quota before download; capped zstd output; receipts kept plus host `upload-id + innerSha256 + size` idempotency; object versioning; poller rejects `..`, `//`, and names that fail `AGENT_RE`.
- The existing local and LAN API is unchanged. The host listen address is unchanged. The Brain token is not used.

Out of Phase 1 (later):

- The minting relay, relay tokens, and 15-minute single-object signed GET URLs. In Phase 1 the pilot service account itself has `storage.objects.get` on `outbox/<pilot-agent>/objects/` and `.../tickets/` (objects are still age-encrypted and expire in hours). That is broader than a one-object URL, and is accepted only because there is no relay to mint a tighter cred.
- Multi-agent remote ingest.
- Enabling R2, a Cloudflare Worker, or Cloud Run.
- Any cloud write by this repository. The operator creates the resources below before implementation starts.

### Exact GCS resources and IAM

Nothing below has been created. Names are proposals.

**Project.** A GCP project the operator names. Using a project that already serves another product is an explicit yes, not an assumption. Prefer a project whose Cloud Storage Always Free allowance is unused, or a dedicated project.

**Bucket.** `overclaw-archive-inbox`

- Location: `us-east1` (Always Free region, close to the OverClaw host).
- Storage class: Standard.
- Uniform bucket-level access: on.
- Public access prevention: enforced.
- Object versioning: on.
- No `allUsers` or `allAuthenticatedUsers` bindings.

**Lifecycle** (bucket rules):

- Prefix `inbox/`: delete after 7 days.
- Prefix `outbox/`: delete after 1 day, as a safety net. GCS lifecycle age is measured in days, so the host poller is what expires outbox objects, tickets and requests in hours.
- Prefix `receipts/`: no delete rule. Receipts are kept.

**Custom roles** in the same project (these avoid `roles/storage.objectViewer` and `roles/storage.objectAdmin`, which include list or write more broadly than we want):

- `overclaw.archive.objectCreate`: `storage.objects.create` only.
- `overclaw.archive.objectGet`: `storage.objects.get` only.
- `overclaw.archive.hostIngest`: `storage.objects.get`, `storage.objects.list`, `storage.objects.create`, `storage.objects.delete`, and `storage.buckets.get`.

**Pilot agent service account.** `overclaw-archive-pilot@<project>.iam.gserviceaccount.com`

Bind these roles on the bucket (not project-wide), with IAM conditions. Replace `<pilot-agent>` with the configured pilot agent's lowercase name, which must already match `AGENT_RE`.

1. Role `projects/<project>/roles/overclaw.archive.objectCreate`, member the pilot SA, condition title `pilot-write-prefixes`, expression:

```
resource.name.startsWith("projects/_/buckets/overclaw-archive-inbox/objects/inbox/<pilot-agent>/") ||
resource.name.startsWith("projects/_/buckets/overclaw-archive-inbox/objects/outbox/<pilot-agent>/requests/")
```

2. Role `projects/<project>/roles/overclaw.archive.objectGet`, member the pilot SA, condition title `pilot-read-prefixes`, expression:

```
resource.name.startsWith("projects/_/buckets/overclaw-archive-inbox/objects/receipts/<pilot-agent>/") ||
resource.name.startsWith("projects/_/buckets/overclaw-archive-inbox/objects/outbox/<pilot-agent>/tickets/") ||
resource.name.startsWith("projects/_/buckets/overclaw-archive-inbox/objects/outbox/<pilot-agent>/objects/")
```

The pilot SA is not granted `storage.objects.list`, `storage.objects.delete`, `storage.objects.update`, `storage.objects.copy`, or any bucket-wide role. A single JSON key is issued for this SA, stored only on that agent's machine at mode 0600, distinct from the Brain token. This is a long-lived key; rotation is manual. That is the trade-off for skipping the relay.

**Host reader identity.** `overclaw-archive-ingest@<project>.iam.gserviceaccount.com`

Bind `projects/<project>/roles/overclaw.archive.hostIngest` on the bucket only, with no other buckets and no `storage.admin`. This identity lists and pulls `inbox/`, writes signed receipts, and stages and deletes `outbox/` objects. It is not granted delete on a prefix-wide `DeleteObjectsByPrefix` API beyond ordinary per-object delete. The credential file lives at `/home/<service-user>/.config/overclaw/archive-ingest.json`, mode 0600, referenced from `config/archive.json` as `remote.credentialFile`. The host age private key and the receipt signing key are not in that file; they arrive through the operator's secret-card process as separate 0600 files.

**APIs.** Cloud Storage API on the chosen project (no other APIs are required for Phase 1).

### Phase 1 ETA

About **four days** after the bucket, both service accounts, the IAM bindings, one pilot key, one host key, and the secret-card age and receipt keys are in place:

- Day 1: CLI remote transport to GCS, `age` encrypt, receipt poll and signature verify.
- Day 2: host poller (pinned download, decrypt, size and zstd caps, existing store commit, signed receipts, idempotency).
- Day 3: isolated re-scan, restore outbox, `--delete-local` against a signed receipt and a host-staged copy, crash safety.
- Day 4: abuse tests (receipt forgery, prefix escape against the IAM conditions, etag change, zstd bomb, forged manifest agent, `--delete-local` without a valid signed receipt), docs, and a QA pass.

The later relay and multi-agent work stay on the earlier two-week calendar and do not block this slice. The current LAN path stays up, so a pilot that can already reach the host does not wait on Phase 1.

### Phase 1 asks for the operator

Please answer these before any Phase 1 build that touches the cloud. Nothing below has been created.

1. **Project.** Name the GCP project for this bucket. Confirm whether a project already used for another product is acceptable, or whether this should be a dedicated project.
2. **Bucket.** Approve creating `overclaw-archive-inbox` in `us-east1`, with uniform access, public access prevention, versioning, and the lifecycle rules above.
3. **Pilot service account and IAM.** Approve creating `overclaw-archive-pilot@<project>.iam.gserviceaccount.com` and the two prefix-conditioned bindings (create on `inbox/<pilot-agent>/` and `outbox/<pilot-agent>/requests/`; get on `receipts/<pilot-agent>/`, `outbox/<pilot-agent>/tickets/`, and `outbox/<pilot-agent>/objects/`). The operator names the pilot agent, which must match `AGENT_RE`.
4. **Host service account and IAM.** Approve creating `overclaw-archive-ingest@<project>.iam.gserviceaccount.com` with `overclaw.archive.hostIngest` on this bucket only, and storing its key at `/home/<service-user>/.config/overclaw/archive-ingest.json` (0600).
5. **Keys.** Approve one JSON key for the pilot SA (on that agent's machine, 0600) and the host key above. Install the age private key and the receipt signing key through the secret-card process, as separate 0600 files. Distribute the public halves to the pilot agent.
6. **Spend.** For a bucket in `us-east1` with unused Always Free, expected cost is pennies or zero at the modelled 25 GB pilot and 10 GB/month. If Always Free does not apply, expect about $3 of egress for a 25 GB pull and about $1.20 per 10 GB/month. Please confirm.
7. **Leave the host bind address as it is.** Do not use the Brain token for bucket access or for the poller. Do not enable R2 for Phase 1.

## Asks for the operator

Nothing below has been created. Please answer these before any build that touches the cloud:

1. **Provider.** Enable R2 on the existing Cloudflare account (recommended; it is not enabled today; this design has not enabled it) **or** use GCS in a GCP project you name. Enabling R2 is the operator's call, is likely to need a payment card on file, and has no hard stop on overage (usage above the free tier is billed at list rates). If GCS, confirm whether a project already used for another product is acceptable, or whether this should be a dedicated project, and prefer `us-east1`, `us-west1` or `us-central1` so Always Free can apply.
2. **Bucket name and location.** Proposal: `overclaw-archive-inbox`, location `enam` (R2) or `us-east1` (GCS), close to the OverClaw host. Uniform access, public access prevention, no public ACLs, object versioning on.
3. **Lifecycle.** Delete `inbox/` objects 7 days after creation. Keep `receipts/`. Expire `outbox/` objects, tickets and requests in hours.
4. **Relay.** Approve a small Cloudflare Worker (R2) or Cloud Run service (GCS) whose only job is to mint prefix-scoped temporary credentials, with the action lists and token lifecycle above, after checking a per-agent archive token. A no-relay pilot is GCS-only, with prefix IAM conditions. It is not available on R2, because durable R2 tokens are bucket-wide.
5. **Host identity and secret card.** Approve a dedicated ingest identity (R2 bucket token, or GCS service account with the prefix roles above). Store its credential at `/home/<service-user>/.config/overclaw/archive-ingest.json`, mode 0600, referenced from `config/archive.json`. Install the age private key and the receipt signing key through the existing host secret-card process, as separate 0600 files, not in the ingest JSON and not in the repo.
6. **Per-agent archive tokens.** Approve one token per agent that may use remote ingest, held in `OVERCLAW_ARCHIVE_REMOTE_TOKEN` or a file on that agent, distinct from the Brain API key. Start with the pilot agent only. The relay stores only a hash; revoke is immediate.
7. **Spend.** For R2, expected cost is $0 to pennies at the modelled volume, inside the free tier, with no paid plan, subject to a card on file and no hard overage cap. For GCS in `us-east1` (or the other Always Free regions) with unused Always Free, also pennies to zero. For GCS without Always Free, expect about $3 of egress for a 25 GB ingest and about $1.20 per 10 GB pulled each month. Please confirm which you accept.
8. **Listen address.** Leave the host bind address as it is; this feature does not change it.
9. **Do not use the Brain token** for bucket access, for the relay, or for the poller.

## ETA to build

After the operator answers the asks and a security review of this revised design:

- CLI remote transport, `age` encrypt / decrypt, receipt signature verify, and `--delete-local` against a signed receipt and a host-staged copy: about two to three working sessions.
- Host poller: pinned download, decrypt, size and zstd caps, isolated re-scan, existing store commit, crash safety, signed receipts, idempotency, and the restore outbox: about three working sessions.
- Relay: explicit per-prefix action lists, token hash store, rotate, immediate revoke, rate limits, and the 15-minute single-object GET: about two working sessions.
- Tests (fake bucket, the abuse list above, partial upload, crash mid-move, prefix isolation), docs and a QA pass: about two sessions.

Calendar estimate for the full design (relay plus multi-agent): about two weeks after approval, including security review and QA, if the bucket, identities and secret-card keys are ready at the start. Phase 1, which drops the relay and limits the work to one agent, is about four days; see [Phase 1](#phase-1). That is longer than the earlier one-week estimate, because encryption, the server re-scan, signed receipts, token lifecycle and the abuse tests are now in the first build. The current LAN path and the existing host setup stay in place the whole time, so a pilot that can already reach the host does not wait on this work.

## Out of scope for the first build

- Per-agent keys for the local OverClaw API (a separate, already listed follow-up).
- Changing the host listen address.
- Workload Identity Federation without a host credential file.
- Enabling R2, creating buckets, creating tokens, or any cloud write. Those wait on the asks above.
