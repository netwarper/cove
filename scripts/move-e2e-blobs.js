#!/usr/bin/env node
'use strict';

/*
 * move-e2e-blobs — copy a zero-knowledge account's ciphertext blobs between
 * server-disk storage and the user's Google Drive, so you can switch
 * E2E_STORAGE (disk <-> drive-server / drive-hybrid) without re-registering.
 *
 * The blobs are opaque {iv,ct} ciphertext in both backends — identical format —
 * so this is a pure store-to-store copy. It needs NO passphrase and never
 * touches plaintext: it cannot read your notes, only shuttle the encrypted
 * blobs. The vault descriptor (zk-vault.json) and your passphrase/recovery key
 * are unaffected and stay on the server either way.
 *
 * Copy is the default and is non-destructive (it leaves the source intact and
 * just overwrites matching blobs on the destination). Pass --delete-source to
 * remove each blob from the source AFTER it's copied — only once you've verified
 * the move.
 *
 * The Drive side reuses the same config and stored per-user refresh token the
 * server uses: DRIVE_CLIENT_ID / DRIVE_CLIENT_SECRET / DRIVE_REDIRECT_URI in the
 * environment, and <DATA_DIR>/users/<id>/drive-token.enc on disk (so the account
 * must already have connected Google in a drive-mode instance).
 *
 * Usage:
 *   node scripts/move-e2e-blobs.js --base <DATA_DIR> --user <name> \
 *     --from disk --to drive [--delete-source] [--dry-run]
 *
 * Stop the server first so nothing is mid-write.
 */

const path = require('path');
const users = require('../lib/users');
const { DiskBlobStore } = require('../lib/blobstore');
const drive = require('../lib/drive');
const esec = require('../lib/e2e-secret');

/**
 * Copy every blob from `src` to `dst` (both implement the blobstore contract;
 * sync or async). Idempotent — a re-run overwrites matching blobs. With
 * `deleteSource`, each blob is removed from `src` only after a successful copy.
 * `dryRun` reads + counts but writes nothing. Returns { total, copied, deleted, skipped }.
 */
async function moveBlobs({ src, dst, deleteSource = false, dryRun = false, onBlob } = {}) {
  const manifest = await src.manifest();
  let copied = 0, deleted = 0, skipped = 0;
  for (const entry of manifest) {
    const id = entry.id;
    const blob = await src.get(id);
    if (!blob || typeof blob.iv !== 'string' || typeof blob.ct !== 'string') { skipped++; continue; }
    if (!dryRun) {
      await dst.put(id, { iv: blob.iv, ct: blob.ct }); // dest assigns its own version
      if (deleteSource) { await src.delete(id); deleted++; }
    }
    copied++;
    if (onBlob) onBlob(id);
  }
  return { total: manifest.length, copied, deleted, skipped };
}

/** Build a blob store for `kind` ('disk' | 'drive'). */
function makeStore(kind, { userDir, dataDir, driveEndpoints } = {}) {
  if (kind === 'disk') return new DiskBlobStore(userDir);
  if (kind === 'drive') {
    const driveOpts = Object.assign({
      clientId: process.env.DRIVE_CLIENT_ID || '',
      clientSecret: process.env.DRIVE_CLIENT_SECRET || '',
      redirectUri: process.env.DRIVE_REDIRECT_URI || '',
    }, driveEndpoints || {});
    return new drive.DriveBlobStore({
      driveOpts,
      getRefreshToken: () => esec.readRefreshToken(dataDir, userDir),
      tokenCache: new Map(),
    });
  }
  throw new Error('unknown store "' + kind + '" (use disk or drive)');
}

// --- CLI ---
function parseArgs(argv) {
  const a = {}; const list = argv.slice(2);
  for (let i = 0; i < list.length; i++) {
    const k = list[i];
    if (k === '--delete-source') a.deleteSource = true;
    else if (k === '--dry-run') a.dryRun = true;
    else if (k === '--base') a.base = list[++i];
    else if (k === '--user') a.user = list[++i];
    else if (k === '--from') a.from = list[++i];
    else if (k === '--to') a.to = list[++i];
    else if (k === '-h' || k === '--help') a.help = true;
  }
  return a;
}

function main() {
  const a = parseArgs(process.argv);
  const USAGE = 'Usage: node scripts/move-e2e-blobs.js --base <DATA_DIR> --user <name> --from disk|drive --to disk|drive [--delete-source] [--dry-run]\n' +
    '  Copies a zero-knowledge account\'s ciphertext blobs between server disk and Google Drive.\n' +
    '  Drive side needs DRIVE_CLIENT_ID/SECRET/REDIRECT_URI and a connected account. Stop the server first.';
  if (a.help || !a.base || !a.user || !a.from || !a.to) { console.error(USAGE); process.exit(a.help ? 0 : 2); }
  if (a.from === a.to) { console.error('--from and --to must differ (disk vs drive).'); process.exit(2); }
  if (![a.from, a.to].every((k) => k === 'disk' || k === 'drive')) { console.error('--from/--to must each be "disk" or "drive".'); process.exit(2); }

  const base = path.resolve(a.base);
  const user = users.findUser(base, a.user);
  if (!user) { console.error('no such account "' + a.user + '" under ' + base); process.exit(1); }
  const userDir = users.userDir(base, user);

  if ((a.from === 'drive' || a.to === 'drive')) {
    if (!(process.env.DRIVE_CLIENT_ID && process.env.DRIVE_CLIENT_SECRET && process.env.DRIVE_REDIRECT_URI)) {
      console.error('the drive side needs DRIVE_CLIENT_ID, DRIVE_CLIENT_SECRET and DRIVE_REDIRECT_URI in the environment.'); process.exit(1);
    }
    if (!esec.readRefreshToken(base, userDir)) {
      console.error('account "' + a.user + '" has no stored Google Drive token — connect Google in a drive-mode instance first.'); process.exit(1);
    }
  }

  const src = makeStore(a.from, { userDir, dataDir: base });
  const dst = makeStore(a.to, { userDir, dataDir: base });

  moveBlobs({ src, dst, deleteSource: a.deleteSource, dryRun: a.dryRun, onBlob: (id) => process.stdout.write('  ' + (a.dryRun ? 'would copy' : 'copied') + ' ' + id + '\n') })
    .then((r) => {
      console.log('\n  ' + (a.dryRun ? 'Dry run: ' : '') + a.from + ' -> ' + a.to + ': ' + r.copied + '/' + r.total + ' blob(s)' +
        (r.deleted ? ', ' + r.deleted + ' removed from source' : '') + (r.skipped ? ', ' + r.skipped + ' skipped (unreadable)' : '') + '.');
      if (!a.dryRun) console.log('  Now set E2E_STORAGE=' + (a.to === 'disk' ? 'disk' : 'drive-server (or drive-hybrid)') + ' and restart the server.\n');
      else console.log('');
    })
    .catch((e) => { console.error('\n  move-e2e-blobs failed: ' + e.message + '\n'); process.exit(1); });
}

if (require.main === module) main();

module.exports = { moveBlobs, makeStore };
