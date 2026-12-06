# Brain Archive remote ingest (Phase 1)

Remote ingest lets an agent that cannot reach the OverClaw host push and restore Brain Archive folders through a private object store. The host polls the store outbound; it opens no port and never uses the Brain token. The local and LAN API in [archive.md](archive.md) is unchanged. The full design, including the later relay and multi-agent phase, is in `docs/archive-remote-ingest.md` (PR #66).

**It is off by default.** With no `remote` block, or `remote.enabled` not `true`, the service behaves exactly as before. Deploying this code changes nothing until an operator turns it on.

Phase 1 scope: Google Cloud Storage, no relay, one pilot agent named in host config.

## How it works

Push (`overclaw-archive push <folder> --remote`):

1. Same local secret scan as today. Findings block unless overridden under the existing rules.
2. `tar | zstd` is streamed into `age` encryption to the host's public key and uploaded as `inbox/<agent>/uploads/<upload-id>/chunk-NNNNNN` (8 MB objects). The manifest is uploaded encrypted as `manifest.json.age`. Nothing is written to the bucket in the clear.
3. `complete.json` is written last: ids, sizes, the ciphertext and inner sha256 values, and the scan claim.
4. The CLI polls `receipts/<agent>/<upload-id>.json` and verifies its Ed25519 signature with the **receipt public key pinned in the agent config**. The key is never read from the bucket or the receipt. Receipts that do not verify are ignored.
5. The CLI also checks that the receipt's `manifestSha256` and `objectKey` match what this push uploaded (`objectKey` is the inbox `complete.json` key, not the receipt path). A mismatch keeps the folder. `--delete-local` deletes the folder only after a committed receipt verifies, a host-staged copy (via the restore path below) decrypts and matches every hash, decodes with zstd, lists exactly like the manifest, and the folder still re-hashes to what was archived. If any excluded paths still exist (for example `node_modules/`, `build/`, `dist/`, `out/`), the folder is kept and the command exits 4 unless `--delete-excluded` is also passed.

Host poller (inside the OverClaw service):

1. Lists `inbox/<pilot>/uploads/`. Keys that do not match the expected layout are skipped. The agent comes from the object path; an envelope naming another agent is rejected.
2. Checks the envelope against `maxArchiveBytes`, the agent quota, the global cap and the disk floor before downloading anything.
3. Downloads every object once at the generation it listed (TOCTOU pin) into a 0700 temp folder under the archive root, then re-checks each generation. Any change rejects.
4. Verifies the ciphertext sha256, decrypts with the host age key (output capped at the claimed size), and verifies the inner sha256.
5. Decrypts and validates the manifest. Decodes the `tar.zst` with output capped at the smallest of the manifest-derived tar size, `maxUncompressedBytes`, and the space above `minFreeBytes`. Compares the tar listing with the manifest (unsafe paths, extra entries and entries under symlinks are refused) and checks the in-archive `manifest.json` against the uploaded one.
6. Extracts with `--no-same-owner --no-same-permissions` (also capped) and re-scans with the isolated gitleaks path. This fails closed: with `requireGitleaks` (default true) a host without gitleaks rejects. Non-overridable findings always reject. Overridable findings pass only when the client's override digest and reason match the host's own findings.
7. Commits through the existing archive store (quota, disk floor, index note), so on-disk files and index notes are identical to a local push. The index note records the host re-scan.
8. Writes a signed receipt (create-only, so it is idempotent) whose `objectKey` is the uploaded inbox `complete.json` key, keeps a local copy, then deletes the inbox objects. Rejections get a signed `rejected` receipt with a code. Low disk and storage errors are retried on the next poll.

Idempotency and crash safety: a local record of every receipt means a replayed upload or a lost receipt object never commits twice. A crash between commit and receipt is recovered on the next poll from a pending marker, without a second commit.

Restore (`overclaw-archive restore <id> [dest] --remote`): the CLI writes `outbox/<agent>/requests/<request-id>.json` with a one-time age public key. The host checks the archive belongs to that agent, encrypts it and its manifest to that key under `outbox/<agent>/objects/`, and writes a signed ticket in `outbox/<agent>/tickets/`. The CLI verifies the ticket with the pinned key, downloads, decrypts, checks every hash, and then runs the same listing, extract and per-file checks as a local restore. Tickets and staged objects expire after `ticketTtlMinutes` (default 120) and the host deletes them.

`list --remote` is not offered in Phase 1. Archive ids come back in the signed receipts.

## Turning it on

Nothing below has been created. Each step needs an operator yes.

1. **Bucket and identities.** Create the bucket, the pilot and host service accounts, and the prefix-conditioned IAM bindings exactly as in the design doc, Phase 1, "Exact GCS resources and IAM". The pilot needs only create on `inbox/<pilot>/` and `outbox/<pilot>/requests/`, and get on `receipts/<pilot>/`, `outbox/<pilot>/tickets/` and `outbox/<pilot>/objects/`. It never needs list or delete.
2. **Host keys.** On the OverClaw host, as the service user:

   ```
   overclaw-archive keygen /home/<service-user>/.config/overclaw
   ```

   This writes `archive-age.key` and `archive-receipt.key` (0600) and prints only the public halves. It refuses to overwrite existing keys.
3. **Host config.** Add to `config/archive.json` (see `config/archive.example.json`), with the pilot already listed under `agents` with a quota:

   ```json
   "remote": {
     "enabled": true,
     "provider": "gcs",
     "bucket": "overclaw-archive-inbox",
     "credentialFile": "/home/<service-user>/.config/overclaw/archive-ingest.json",
     "ageKeyFile": "/home/<service-user>/.config/overclaw/archive-age.key",
     "receiptKeyFile": "/home/<service-user>/.config/overclaw/archive-receipt.key",
     "pilotAgent": "<pilot-agent>",
     "pollSeconds": 60,
     "ticketTtlMinutes": 120,
     "requireGitleaks": true
   }
   ```

   Restart the service. The log shows `Brain Archive remote ingest enabled`. Key and credential files must be mode 0600 or the poller refuses to start.
4. **Agent config.** On the pilot machine, save `~/.config/overclaw/archive-remote.json` (see `config/archive-remote.example.json`) with the bucket, the pilot SA key path (0600), the agent name, `hostAgeRecipient` and `receiptPublicKey` from step 2. Then:

   ```
   overclaw-archive push <folder> --remote
   overclaw-archive restore <id> [dest] --remote
   ```

Exit codes for `push --remote`: 0 committed, 3 blocked by the local scan, 4 `--delete-local` refused (folder kept, including when excluded paths are still present and `--delete-excluded` was not passed), 5 rejected by the host (signed receipt, folder kept).

## Storage backends

`lib/archiveObjectStore.js` defines the interface (put with a create-only precondition, head, get pinned to a generation, list, delete). Phase 1 ships the GCS JSON API backend (Node built-ins, service account JWT) and an in-memory backend used by the tests. An R2 or S3 backend can be added behind the same interface. `endpoint` plus `emulatorNoAuth: true` points the GCS backend at a local emulator such as fake-gcs-server; anonymous mode refuses the real GCS endpoint.

## Tests

`test/archive-remote.test.js` runs end to end against the in-memory store (with the pilot limited to the IAM prefixes above) and through the GCS backend against a local fake JSON API server: happy push and receipt, receipt `objectKey` and `manifestSha256` checks, `--delete-local` and restore via ticket, `--delete-local` refusal when excluded paths remain (unless `--delete-excluded`), forged receipts ignored, a host re-scan finding with a signed reject, gitleaks unavailable failing closed, oversize and quota before download, a zstd bomb, unsafe tar paths, a forged envelope agent, a generation change mid-pull, replay and lost-receipt idempotency, and crash recovery between commit and receipt. `age` output is checked against the `age` CLI when it is installed.
