# Brain Archive remote ingest (design)

Status: design only. No code, no buckets, no credentials and no cloud changes have been made. This document is the review surface for a later implementation, after the operator approves the store and the identities listed at the end.

Today an agent can push, list and restore only if it can make HTTPS calls to the OverClaw host. Agents on computers with no LAN path and no tailnet cannot. The aim is to make Brain Archive work for those agents as an OverClaw feature, with no Tailscale, no Funnel and no new inbound ports on the OverClaw host. The existing server API, on-disk layout, quotas, disk floor and index notes stay as they are. The host's listen address is unchanged.

Local and LAN clients keep using the current API. Remote ingest is an additional transport into the same store.

## Shape: pull-based staging inbox

```
agent host                         object store                      OverClaw host
----------                         ------------                      -------------
scan (unchanged)                   private bucket                    poller (outbound only)
tar | zstd in 8 MB chunks   -->    inbox/<agent>/uploads/<id>/       GET / list / delete
manifest + complete.json    -->    (lifecycle: delete after 7 days)

                                   receipts/<agent>/<id>.json   <--  after commit only
agent polls receipt         <--

restore request             -->    outbox/<agent>/requests/
                                   outbox/<agent>/objects/...   <--  host stages the blob
agent GET via short-lived   <--    outbox/<agent>/tickets/...        host writes a ticket
signed URL or temp creds
```

1. The CLI does the same secret scan as today. Findings still block the push unless overridden under the existing rules. The scan stays client-side. A server re-scan of pulled archives is a later, optional follow-up; it is not in the first build.
2. The CLI streams `tar | zstd` straight into 8 MB object PUTs under `inbox/<agent>/uploads/<upload-id>/` (chunk-000000, chunk-000001, ...), plus `manifest.json`. Nothing the size of the folder is staged on the agent's disk, the same as today's streaming push.
3. After every chunk and the manifest are up, the CLI writes `complete.json` last: size, sha256, totalChunks, the secret-scan claim, source host and path, and the folder name. The host poller ignores an upload until this object exists.
4. A worker on the OverClaw host, running as a timer next to the existing service, reaches the bucket outbound. It lists recent `complete.json` objects, pulls the chunks in order, assembles the `.tar.zst`, and verifies: size, sha256, zstd decode (the equivalent of `zstd -t`) and the tar listing against the manifest, using the same checks as local commit and restore. Unsafe `manifest.root` and paths are refused.
5. Only then does it hand the bytes to the existing archive store (quota, disk floor, index note, record). The on-disk files and Brain note are identical to a local commit.
6. After a successful commit, the worker writes `receipts/<agent>/<upload-id>.json` with `{ status: "committed", archiveId, sha256, size, verified: true, notePath }`. This receipt is the server-confirmed sha the CLI must see before `--delete-local`. Then, and only then, it deletes the staged inbox objects. If that delete fails, the 7-day lifecycle still removes them; the receipt already exists.
7. On refusal (quota, disk floor, verification failure) the worker writes a receipt with `status: "rejected"` and a code, and does not commit. Transient `low_disk` is retried until success, expiry or a later rejection. A quota rejection stays until the object expires; the agent can push again once space exists.
8. Restore is the reverse. The agent writes `outbox/<agent>/requests/<archive-id>.json`. The worker, after checking that the archive belongs to that agent, stages the blob to `outbox/<agent>/objects/` and writes a ticket (a short-lived signed GET URL, plus sha256 and size). The agent downloads, then the worker deletes the staged object. The existing host download path (hash-as-it-streams, last block held back) is reused when the worker reads from disk.

The host never accepts a new inbound port or Funnel route for this feature.

## Object layout

```
<bucket>/
  inbox/<agent>/uploads/<upload-id>/
    manifest.json
    chunk-000000
    chunk-000001
    complete.json
  receipts/<agent>/<upload-id>.json
  outbox/<agent>/requests/<archive-id>.json
  outbox/<agent>/objects/<archive-id>.tar.zst
  outbox/<agent>/tickets/<archive-id>.json
```

`<agent>` is the same lowercase agent name the archive store already uses. `<upload-id>` is a new 32-hex id chosen by the CLI, distinct from the final archive id the store assigns at commit. The bucket is private: uniform access, public access prevention, no public ACLs, and a lifecycle rule that deletes objects 7 days after creation.

## Credential model

Three options were compared. The constraint is: no inbound to the OverClaw host, no shared admin key in agent environments, per-agent scope, and no long-lived JSON keys if they can be avoided.

### Option A: per-agent service accounts or HMAC keys, prefix IAM

Each agent gets a long-lived key that can write `inbox/<agent>/uploads/` and read `receipts/<agent>/` and `outbox/<agent>/`. On GCS, IAM conditions can enforce the prefix. On R2, a durable API token is typically bucket-scoped, not prefix-scoped, so a stolen agent token could read or write other prefixes unless a gateway enforces the prefix.

This needs no relay and no inbound anywhere. It fails the "avoid long-lived JSON keys" test: every agent box holds a durable secret, and rotation is manual. It is the fallback if the operator does not want a minting service.

### Option B: the OverClaw host mints signed URLs

Short-lived V4 (or S3-compatible) signed URLs are the right kind of credential: write-only, prefix-scoped, minutes of life. But the agent has to ask someone to mint them. If that someone is the OverClaw host, the agent needs an inbound path to the host, which this design is not allowed to add.

### Option C (recommended): a small relay mints prefix-scoped, short-lived credentials

A tiny HTTPS service that is not the OverClaw host (a Cloudflare Worker on the operator's existing Cloudflare account, or a Cloud Run service if the store is GCS) authenticates the agent and mints credentials that can only touch that agent's prefixes, for a short TTL (15 to 60 minutes, reminted as the stream continues).

- For R2, the platform already provides this: `POST /accounts/{account_id}/r2/temp-access-credentials` can mint temporary S3 credentials scoped to prefixes and to an explicit action list (`PutObject`, `CreateMultipartUpload`, `UploadPart`, `CompleteMultipartUpload` for the upload prefix; `GetObject` and `HeadObject` for receipts and outbox tickets). The parent token never leaves the relay.
- For GCS, the relay's service account signs V4 URLs, or mints a short-lived STS token limited by IAM conditions to the agent's prefixes.
- The agent presents a per-agent archive token (`OVERCLAW_ARCHIVE_REMOTE_TOKEN` or a file), issued by the operator and distinct from the Brain API key. The shared Brain key is not used and is not sufficient: it would let any holder of that key claim any agent name. This token is a long-lived secret, but it is useless against the bucket itself; it only talks to the relay, can be rotated per agent, and is not an admin key.
- The relay is an inbound endpoint, but it is not on the OverClaw host. Agents already make outbound HTTPS. The host still only makes outbound calls to the bucket.

**Pick: option C**, with option A as a documented fallback for a first pilot if the operator wants zero new services. Option B is rejected because it requires inbound to the OverClaw host.

### Who signs restore URLs, without a key file on the agent

The agent does not hold a signing key. After a restore request appears, the **host poller** (which does have a credential, see below) writes the object to the outbox and mints a short-lived GET URL itself, then stores that URL in `outbox/<agent>/tickets/<id>.json`. The agent fetches the ticket the same way it fetches a receipt (temporary read credentials from the relay, or a prefix read in option A) and then GETs the signed URL. Signing happens on the host or in the relay, never on the agent, and never through a new inbound port on the host.

### Identity of the host poller

The poller is a dedicated identity, not an agent key and not an admin session.

- GCS: a service account such as `overclaw-archive-ingest@<project>.iam.gserviceaccount.com` with `get`, `list` and `delete` on `inbox/` and `receipts/`, and `create` plus `delete` on `outbox/`. No write to other buckets, no `storage.admin`.
- R2: a bucket-scoped API token (S3 HMAC or API token) used only by the poller, with object read, write and delete on this one bucket.

The OverClaw host is a machine in the operator's home, not a VM in the same cloud, so Workload Identity Federation would take extra setup. The practical first step is a credential file on the host:

```
/home/<service-user>/.config/overclaw/archive-ingest.json
```

Mode 0600, owned by the service user, path referenced from `config/archive.json` as `remote.credentialFile`. It is not in the repo, not in the vault and not in environment files that get logged. Federation without a key file is a later hardening step, not required to ship.

## Provider recommendation: R2 first, GCS acceptable

A read-only check of the operator's connected Cloudflare account (December 2026) returned: R2 is **not enabled** ("Please enable R2 through the Cloudflare Dashboard."). Nothing was enabled. There are no R2 buckets today. Enabling R2, creating a bucket, or creating tokens are operator decisions and are listed under [Asks for the operator](#asks-for-the-operator).

**Recommend Cloudflare R2** if the operator is willing to enable it on that account:

- Internet egress is free. That is the line item that makes GCS more than pennies.
- Temporary credentials can be prefix-scoped, which is the recommended minting path.
- The existing Cloudflare connection can be used later to create the bucket, once approved. This design does not do that.
- The published free tier (10 GB-month, 1 million Class A, 10 million Class B, free egress) covers the modelled pilot and the 10 GB/month steady state, unless the account already uses R2 elsewhere (it does not, today).

**GCS remains a sound fallback** if the operator prefers to stay in an existing GCP project and accept egress at about $0.12/GB. It has stronger native prefix IAM, which helps option A. A bucket in a project already used for another product should be an explicit yes, not an assumption.

The CLI and poller should speak the S3-compatible API (R2 and GCS XML/S3 interop) so the provider is a config value, not a code fork.

## Cost estimate (December 2026 public list prices, excluding tax)

Assumptions: 8 MB chunks; one manifest, one complete object and one receipt per upload; objects live 7 days then the lifecycle or the poller deletes them; "25 GB pilot" is one 25 GB push (3,200 chunks) that the host pulls, with an optional one-time restore of the same bytes; "10 GB/month steady" is 10 GB pushed and pulled each month, with an optional matching restore. Storage is GB-month, so 25 GB held 7 days is 25 * 7/30 = 5.8 GB-month.

GCS Standard, US, internet egress $0.12/GB, storage $0.020/GB-month, Class A $0.005/1,000, Class B $0.0004/1,000:

| Scenario | Storage | Ops | Egress | Total |
|---|---|---|---|---|
| 25 GB pilot, ingest only | $0.12 | $0.02 | $3.00 | about $3.14 |
| 25 GB pilot, ingest + one restore | $0.12 | $0.03 | $6.00 | about $6.15 |
| 10 GB/month, pull only | $0.05 | $0.01 | $1.20 | about $1.26/month |
| 10 GB/month, pull + restore | $0.05 | $0.01 | $2.40 | about $2.46/month |

R2 Standard, published rates: storage $0.015/GB-month, Class A $4.50/million, Class B $0.36/million, egress $0. The modelled storage (5.8 GB-month for the pilot, about 2.3 GB-month at 10 GB/month with a 7-day life) and the operation counts (a few thousand) sit inside the free tier if it is available:

| Scenario | Storage | Ops | Egress | Total |
|---|---|---|---|---|
| 25 GB pilot, ingest only | $0 (free tier) | $0 | $0 | $0 |
| 25 GB pilot, ingest + one restore | $0 | $0 | $0 | $0 |
| 10 GB/month, pull and/or restore | $0 | $0 | $0 | $0 |
| Same, if the free tier is already used up | about $0.09 | pennies | $0 | pennies |

The relay (a Cloudflare Worker) is a small number of request-and-CPU units, also typically inside a free or very cheap allowance at this volume. It is not a paid add-on plan.

**Plainly:** GCS egress is the expensive part. A 25 GB pilot pulled to the OverClaw host costs about three dollars in egress, and a restore of the same bytes costs about three dollars more. That is a few dollars, not pennies. A 10 GB/month cadence is about $1.20 per month to pull, or about $2.50 if every archive is also restored. R2, if enabled, brings the same traffic to zero egress and, with the free tier, to zero or pennies. That is the reason to prefer R2. No paid plan is required in either case beyond ordinary usage.

## Failure modes and security

| Case | Handling |
|---|---|
| Replay of a completed inbox | The receipt is keyed by `<agent>/<upload-id>`. A second poll of the same `complete.json` finds the receipt and only retries a leftover delete. The store also rejects a duplicate of the same sha256+size if we add an idempotency check at commit; the first build will treat a second commit of the same upload-id as a no-op. |
| Forged or hostile manifest | The manifest is untrusted. The poller re-hashes the assembled file, decodes with zstd, compares the tar listing to the manifest, and applies the same path and `root` rules as local restore. A mismatch writes `rejected` and does not commit. |
| Cross-agent prefix access | The poller takes the agent name from the object path and requires `complete.json` to match it. Receipts and outbox objects are only written under that same prefix. The relay (or GCS IAM conditions, in option A) refuses to mint credentials outside `inbox/<agent>/`, `receipts/<agent>/` and `outbox/<agent>/`. |
| Partial upload | No `complete.json` means the poller does not pull. Lifecycle deletes the leftovers after 7 days. The CLI treats a missing receipt as in-progress or failed and can retry with a new upload-id. |
| Poisoned staged objects (wrong bytes under a correct name) | The poller never trusts the client sha without recomputing it, and never extracts on the host except as a listing for verification. A poisoned chunk fails sha or the tar listing and is rejected. |
| Worker crash mid-move | Downloads land in a temporary directory under the archive root (0700). Commit uses the existing store move-into-place. A crash before commit leaves a temp that the next poll retry can discard or resume. A crash after commit but before inbox delete: the next poll sees the receipt and deletes. A crash after commit but before the receipt is written: the next poll sees a store record with the same sha and writes the receipt rather than committing twice. |
| Lifecycle expiry before pull | The receipt becomes `expired` if `complete.json` has vanished and there is no store record. The agent must push again. The poller runs about once a minute, so a healthy host has days of margin. An unprocessed `complete.json` older than 24 hours should be flagged in the host log (and later in a Brain heartbeat). |
| Stolen agent archive token | It can only ask the relay to mint that agent's prefixes, and only for a short TTL. It cannot read other agents, and it cannot call OverClaw admin routes. Rotate the token. |
| Stolen host ingest credential | It can read and delete the staging bucket and, if abused, stage hostile outbox objects for agents. It cannot change OverClaw config or the Brain token. Keep the file 0600, owned by the service user; rotate if it leaks. |
| `--delete-local` without a receipt | Refused. Only a `committed` receipt whose sha256 matches both the stream the CLI uploaded and the receipt is enough. |

The existing notes still apply: `X-Agent-Name` on the local API is an asserted identity under a shared key; remote ingest does not use that key. Archives are not encrypted at rest on the host. The secret-scan field in the receipt and the index note remains an unverified client claim until a server re-scan exists.

## CLI and host config (for the later build)

The existing commands stay. The CLI chooses the remote transport when `OVERCLAW_ARCHIVE_REMOTE=1` (or `--remote`) is set, otherwise it uses the host API as today.

```
overclaw-archive push <folder> --remote
overclaw-archive list --remote
overclaw-archive restore <id> [dest] --remote
```

`--delete-local` on a remote push waits for the `committed` receipt, then does the same verification as the follow-up local path (receipt sha, a download of the committed object or a second pull of the ticket, zstd decode, tar listing, folder re-hash) before deleting.

Host `config/archive.json` gains an optional block (names illustrative):

```json
"remote": {
  "enabled": true,
  "provider": "r2",
  "bucket": "overclaw-archive-inbox",
  "endpoint": "https://<accountid>.r2.cloudflarestorage.com",
  "credentialFile": "/home/<service-user>/.config/overclaw/archive-ingest.json",
  "pollSeconds": 60
}
```

With `remote.enabled` false or absent, behaviour is exactly as today.

## Asks for the operator

Nothing below has been created. Please answer these before any build that touches the cloud:

1. **Provider.** Enable R2 on the existing Cloudflare account (recommended; it is not enabled today; this design has not enabled it) **or** use GCS in a GCP project you name. If GCS, confirm whether a project already used for another product is acceptable, or whether this should be a dedicated project.
2. **Bucket name and location.** Proposal: `overclaw-archive-inbox`, location `enam` (R2) or `us-east1` (GCS), close to the OverClaw host. Uniform access, public access prevention, no public ACLs.
3. **Lifecycle.** Delete objects 7 days after creation, all prefixes.
4. **Relay.** Approve a small Cloudflare Worker (R2) or Cloud Run service (GCS) whose only job is to mint prefix-scoped temporary credentials after checking a per-agent archive token. Or, if you prefer no relay, accept option A (a long-lived per-agent key).
5. **Host identity.** Approve a dedicated ingest identity (R2 bucket token, or GCS service account with the prefix roles above). Store its credential at `/home/<service-user>/.config/overclaw/archive-ingest.json`, mode 0600, referenced from `config/archive.json`. Not in the repo.
6. **Per-agent archive tokens.** Approve one token per agent that may use remote ingest, held in `OVERCLAW_ARCHIVE_REMOTE_TOKEN` or a file on that agent, distinct from the Brain API key. Start with the pilot agent only.
7. **Spend.** For R2, expected cost is $0 to pennies at the modelled volume, inside the free tier, with no paid plan. For GCS, expect about $3 of egress for a 25 GB ingest and about $1.20 per 10 GB pulled each month. Please confirm which you accept.
8. **Listen address.** Leave the host bind address as it is; this feature does not change it.
9. **Do not use the Brain token** for bucket access, for the relay, or for the poller.

## ETA to build

After the operator answers the asks and a security review of this design:

- CLI remote transport, receipt polling and `--delete-local` against a receipt: about two working sessions.
- Host poller, verification, existing store commit, crash safety and the restore outbox: about two working sessions.
- Tests (fake bucket, forged manifest, partial upload, crash mid-move, prefix isolation, receipt before delete), docs and a QA pass: about one to two sessions.

Calendar estimate: about one week after approval, including security review and QA, if the bucket and identities are ready at the start. The current LAN path and the existing host setup stay in place the whole time, so a pilot that can already reach the host does not wait on this work.

## Out of scope for the first build

- Server-side re-scan of pulled archives.
- Encryption at rest on the host or in the bucket beyond the provider's default.
- Per-agent keys for the local OverClaw API (a separate, already listed follow-up).
- Changing the host listen address.
- Enabling R2, creating buckets, creating tokens, or any cloud write. Those wait on the asks above.
