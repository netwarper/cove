#!/usr/bin/env node
'use strict';

/*
 * import-vault — move an existing single-vault Cove install (e.g. one whose
 * DATA_DIR lives in a Google Drive / Dropbox / Box folder) into a multi-user
 * server as one named account.
 *
 * A single-user vault and a multi-user account hold exactly the same files
 * (vault.json + index.json.enc + ws/…); they only differ in WHERE they live
 * (DATA_DIR/… vs DATA_DIR/users/<id>/…). This registers the username and copies
 * the vault into that account's private directory. The account then unlocks
 * with the SAME passphrase and recovery key as before — nothing is re-encrypted.
 *
 * Usage:
 *   node scripts/import-vault.js --base <server DATA_DIR> --user <name> \
 *        --from <old DATA_DIR> [--admin] [--force]
 *
 * Stop the server first, and copy the Google Drive folder to a local path
 * before importing (don't import straight from the live synced folder).
 */

const fs = require('fs');
const path = require('path');
const users = require('../lib/users');

// Only these belong to a vault; everything else in a DATA_DIR is transient
// (locks, the auto-written offline viewer, instance.json, inbox/, tmp files,
// cloud-sync conflict copies) and must NOT be carried over.
const VAULT_FILE = 'vault.json';
const INDEX_FILE = 'index.json.enc';
const WS_DIR = 'ws';

function copyRecursive(src, dst) {
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true });
    for (const name of fs.readdirSync(src)) copyRecursive(path.join(src, name), path.join(dst, name));
  } else if (st.isFile()) {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
}

/**
 * Import `from` (a single-user DATA_DIR) into `base` (a multi-user server's
 * DATA_DIR) as account `username`. Returns { user, copied: [...] }.
 */
function importVault({ base, username, from, admin, force }) {
  if (!base || !username || !from) throw new Error('base, username and from are all required');
  base = path.resolve(base);
  from = path.resolve(from);

  const srcVault = path.join(from, VAULT_FILE);
  if (!fs.existsSync(srcVault)) throw new Error('no vault.json found in --from (' + from + ') — is that the right data folder?');
  try { const v = JSON.parse(fs.readFileSync(srcVault, 'utf8')); if (!v || !v.vault) throw 0; }
  catch (_e) { throw new Error('the vault.json in --from is missing or unreadable'); }

  if (!users.validUsername(username)) throw new Error('invalid username (2–32 chars: letters, digits, dot, dash, underscore)');

  let user = users.findUser(base, username);
  if (user) {
    const dir = users.userDir(base, user);
    if (fs.existsSync(path.join(dir, VAULT_FILE)) && !force) {
      throw new Error('account "' + username + '" already exists and has a vault — pass --force to overwrite it');
    }
  } else {
    user = users.createUser(base, username, { admin: !!admin });
  }
  const dir = users.userDir(base, user);

  if (fs.existsSync(path.join(dir, VAULT_FILE)) && force) {
    // wipe the existing vault files before copying the new ones in
    for (const n of [VAULT_FILE, INDEX_FILE]) { try { fs.rmSync(path.join(dir, n), { force: true }); } catch (_e) {} }
    try { fs.rmSync(path.join(dir, WS_DIR), { recursive: true, force: true }); } catch (_e) {}
  }

  const copied = [];
  fs.mkdirSync(dir, { recursive: true });
  for (const n of [VAULT_FILE, INDEX_FILE]) {
    if (fs.existsSync(path.join(from, n))) { fs.copyFileSync(path.join(from, n), path.join(dir, n)); copied.push(n); }
  }
  if (fs.existsSync(path.join(from, WS_DIR))) { copyRecursive(path.join(from, WS_DIR), path.join(dir, WS_DIR)); copied.push(WS_DIR + '/'); }

  return { user: { id: user.id, username: user.username, admin: !!user.admin }, copied };
}

function parseArgs(argv) {
  const a = {}; const list = argv.slice(2);
  for (let i = 0; i < list.length; i++) {
    const k = list[i];
    if (k === '--admin') a.admin = true;
    else if (k === '--force') a.force = true;
    else if (k === '--base') a.base = list[++i];
    else if (k === '--user') a.user = list[++i];
    else if (k === '--from') a.from = list[++i];
  }
  return a;
}

if (require.main === module) {
  const a = parseArgs(process.argv);
  const base = a.base || process.env.DATA_DIR || path.join(__dirname, '..', 'data');
  if (!a.user || !a.from) {
    console.error('Usage: node scripts/import-vault.js --base <server DATA_DIR> --user <name> --from <old DATA_DIR> [--admin] [--force]');
    console.error('Stop the Cove server first, and copy the Google Drive folder to a local path before importing.');
    process.exit(2);
  }
  try {
    const r = importVault({ base, username: a.user, from: a.from, admin: a.admin, force: a.force });
    console.log(`\n  Imported into account "${r.user.username}"${r.user.admin ? ' (admin)' : ''} at`);
    console.log(`    ${path.join(path.resolve(base), 'users', r.user.id)}`);
    console.log(`  Copied: ${r.copied.join(', ')}`);
    console.log('\n  Start the server with MULTIUSER=1 and sign in as this username with the SAME passphrase.\n');
  } catch (e) {
    console.error('\n  import-vault failed: ' + e.message + '\n');
    process.exit(1);
  }
}

module.exports = { importVault };
