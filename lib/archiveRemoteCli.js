'use strict';
/**
 * `overclaw-archive ... --remote` (or OVERCLAW_ARCHIVE_REMOTE=1) and
 * `overclaw-archive keygen <dir>`. Kept apart from scripts/overclaw-archive so
 * the local/LAN path is untouched. See docs/archive-remote-ingest.md, Phase 1.
 */
const R = require('./archiveRemote');

const USAGE = `remote transport (object store; no route to the OverClaw host needed):
  overclaw-archive push <folder> --remote [--delete-local] [--delete-excluded] [--no-wait] [--dry-run] [--exclude <glob>] [--no-default-excludes] [--allow-secrets <d> --allow-reason "<why>"]
  overclaw-archive restore <id> [dest] --remote [--no-extract] [--force] [--no-verify-files]
  overclaw-archive keygen <dir>        host only: writes the age and receipt key files (0600), prints the public halves
config: OVERCLAW_ARCHIVE_REMOTE_CONFIG=<file> (default ~/.config/overclaw/archive-remote.json),
        see config/archive-remote.example.json. The receipt public key is pinned there.
'list --remote' is not offered in Phase 1: archive ids come back in the signed receipts.`;

async function main(cmd, pos, flags, { log = (...a) => console.error(...a) } = {}) {
  if (cmd === 'keygen') {
    if (!pos[0]) throw new Error('keygen needs a directory');
    const k = await R.keygen(pos[0]);
    console.log(JSON.stringify({ ageKeyFile: k.ageKeyFile, receiptKeyFile: k.receiptKeyFile, hostAgeRecipient: k.hostAgeRecipient, receiptPublicKey: k.receiptPublicKey }, null, 2));
    return;
  }
  if (!cmd || cmd === 'help' || flags.help) { console.log(USAGE); return; }
  const cfg = R.loadClientConfig();
  if (cmd === 'push') {
    const res = await R.pushRemote({
      folder: pos[0], cfg, log,
      opts: {
        deleteLocal: !!flags['delete-local'], deleteExcluded: !!flags['delete-excluded'], dryRun: !!flags['dry-run'], noWait: !!flags['no-wait'],
        noGitleaks: !!flags['no-gitleaks'], workDir: flags['work-dir'], level: flags.level,
        allowSecrets: flags['allow-secrets'] === true ? 'invalid' : flags['allow-secrets'], allowReason: flags['allow-reason'],
        maxScanBytes: flags['max-scan-bytes'] ? Number(flags['max-scan-bytes']) : undefined,
        exclude: flags.exclude, noDefaultExcludes: !!flags['no-default-excludes'],
      },
    });
    if (res.status === 'blocked') { process.exitCode = 3; return; }
    if (res.status === 'rejected') { console.log(JSON.stringify(res)); process.exitCode = 5; return; }
    if (res.status === 'dry-run') { log(`Dry run: ${res.entries} entries, nothing uploaded.`); return; }
    console.log(JSON.stringify(res));
    if (res.deleteRefused) process.exitCode = 4;
    return;
  }
  if (cmd === 'restore') {
    if (!pos[0]) throw new Error('restore needs an archive id');
    const r = await R.restoreRemote({ cfg, id: pos[0], dest: pos[1], noExtract: !!flags['no-extract'], force: !!flags.force, verifyFiles: !flags['no-verify-files'], log });
    console.log(r.target || r.file);
    return;
  }
  if (cmd === 'list') throw new Error("'list --remote' is not available in Phase 1; archive ids are in the signed receipts printed by push");
  console.error(USAGE); process.exitCode = 2;
}

module.exports = { main, USAGE };
