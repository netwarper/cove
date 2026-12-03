#!/usr/bin/env node
'use strict';

/*
 * import-classic-to-e2e — move a classic (server-readable) Cove vault into a
 * zero-knowledge (E2E) account.
 *
 * The two builds encrypt differently — classic wraps a server-side data key;
 * zero-knowledge derives the key in the browser and the server never sees it —
 * so there is no in-place "convert". This tool does the honest equivalent
 * offline: it unlocks the classic vault with its passphrase, reads the notes
 * (each rendered to Markdown), then creates a brand-new E2E vault under a NEW
 * passphrase and writes the notes as encrypted E2E blobs.
 *
 * Because a zero-knowledge vault is independent of the old one, the new account
 * gets its own passphrase AND its own recovery key — the recovery key is printed
 * once at the end; save it.
 *
 * Disk storage only: the target E2E instance must run with E2E_STORAGE=disk
 * (the Drive backends keep blobs in the user's Google Drive, which needs a live
 * OAuth token this offline tool doesn't have).
 *
 * What carries over: workspaces, and every note's title + text (To-Do, Ongoing
 * Notes, Meeting Notes and Transcript, flattened to Markdown). What does NOT:
 * attachments, the task list, tags as structured data, version history and
 * reminders — the zero-knowledge note is just { title, body }.
 *
 * Usage:
 *   node scripts/import-classic-to-e2e.js \
 *     --from <classic DATA_DIR> --base <E2E server DATA_DIR> --user <name> [--admin] [--force]
 *
 * Passphrases are NOT passed on the command line (they'd leak in the process
 * list). Set them in the environment, or you'll be prompted (hidden) for each:
 *   CLASSIC_PASSPHRASE=…   the existing vault's passphrase
 *   E2E_PASSPHRASE=…       the new zero-knowledge passphrase (min 8 chars)
 *
 * Stop both the old and new servers first (don't read a live, mid-write vault).
 */

const fs = require('fs');
const path = require('path');
const c = require('../lib/crypto');
const { Store } = require('../lib/store');
const users = require('../lib/users');
const zkvault = require('../lib/zkvault');
const { DiskBlobStore } = require('../lib/blobstore');
const E2E = require('../public/js/e2e-crypto');

/**
 * Core (testable) importer. Reads `from` (a classic single-user DATA_DIR) with
 * `classicPassphrase`, creates account `username` under `base` (an E2E server's
 * DATA_DIR) sealed with `newPassphrase`, and writes the notes as E2E blobs.
 * Returns { user, recoveryKey, counts:{ workspaces, notes } }.
 */
async function importClassicToE2E({ from, base, username, classicPassphrase, newPassphrase, admin, force }) {
  if (!from || !base || !username) throw new Error('from, base and username are all required');
  if (!classicPassphrase) throw new Error('the classic vault passphrase is required');
  if (!newPassphrase || String(newPassphrase).length < 8) throw new Error('the new E2E passphrase must be at least 8 characters');
  from = path.resolve(from);
  base = path.resolve(base);

  if (!users.validUsername(username)) throw new Error('invalid username (2–32 chars: letters, digits, dot, dash, underscore)');

  // --- unlock + read the classic vault (read-only) ---
  const vaultFile = path.join(from, 'vault.json');
  if (!fs.existsSync(vaultFile)) throw new Error('no vault.json in --from (' + from + ') — is that a classic Cove data folder?');
  let classicVault;
  try { classicVault = JSON.parse(fs.readFileSync(vaultFile, 'utf8')).vault; if (!classicVault) throw 0; }
  catch (_e) { throw new Error('the vault.json in --from is missing or unreadable'); }
  const dek = c.unlockVault(classicVault, String(classicPassphrase));
  if (!dek) throw new Error('could not unlock the classic vault — wrong passphrase?');
  const snapshot = new Store(from, dek).exportForMigration();

  // --- target account: refuse to clobber unless --force ---
  let user = users.findUser(base, username);
  if (user) {
    const dir = users.userDir(base, user);
    if (fs.existsSync(path.join(dir, 'zk-vault.json')) && !force) {
      throw new Error('account "' + username + '" already exists and has a vault — pass --force to overwrite it');
    }
  } else {
    user = users.createUser(base, username, { admin: !!admin });
  }
  const dir = users.userDir(base, user);
  fs.mkdirSync(dir, { recursive: true });
  if (force) {
    // wipe any existing E2E vault + blobs before writing the new ones
    try { fs.rmSync(path.join(dir, 'zk-vault.json'), { force: true }); } catch (_e) { /* */ }
    try { fs.rmSync(path.join(dir, 'blobs'), { recursive: true, force: true }); } catch (_e) { /* */ }
  }

  // --- create the new E2E vault (new passphrase → new recovery key) ---
  const made = await E2E.createVault(String(newPassphrase));
  zkvault.create(dir, made.vault, made.authHash, made.recoveryAuthHash);

  // --- write the notes as E2E blobs (index + one per note + empty tasks) ---
  const store = new DiskBlobStore(dir);
  const toMs = (iso) => { const t = Date.parse(iso); return Number.isFinite(t) ? t : Date.now(); };
  const index = {
    v: 1,
    workspaces: snapshot.workspaces.map((w) => ({ id: w.id, name: w.name })),
    notes: snapshot.notes.map((n) => ({ id: n.id, wsId: n.wsId, title: n.title, updatedAt: toMs(n.updatedAt) })),
  };
  store.put('index', await E2E.encryptJSON(made.dek, index));
  for (const n of snapshot.notes) {
    const note = { id: n.id, wsId: n.wsId, title: n.title, body: n.body, updatedAt: toMs(n.updatedAt), attachments: [] };
    store.put('note-' + n.id, await E2E.encryptJSON(made.dek, note));
  }
  store.put('tasks', await E2E.encryptJSON(made.dek, { v: 1, items: [] }));

  return {
    user: { id: user.id, username: user.username, admin: !!user.admin },
    recoveryKey: made.recoveryKey,
    counts: { workspaces: snapshot.workspaces.length, notes: snapshot.notes.length },
  };
}

// --- CLI ---
function parseArgs(argv) {
  const a = {}; const list = argv.slice(2);
  for (let i = 0; i < list.length; i++) {
    const k = list[i];
    if (k === '--admin') a.admin = true;
    else if (k === '--force') a.force = true;
    else if (k === '--base') a.base = list[++i];
    else if (k === '--user') a.user = list[++i];
    else if (k === '--from') a.from = list[++i];
    else if (k === '-h' || k === '--help') a.help = true;
  }
  return a;
}

// Read a secret from the TTY without echoing it.
function promptHidden(label) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    if (!stdin.isTTY) return reject(new Error('no passphrase in the environment and no TTY to prompt on'));
    process.stdout.write(label);
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true); stdin.resume(); stdin.setEncoding('utf8');
    let buf = '';
    const onData = (ch) => {
      if (ch === '\r' || ch === '\n' || ch === '\u0004') {
        stdin.setRawMode(wasRaw); stdin.pause(); stdin.removeListener('data', onData);
        process.stdout.write('\n'); resolve(buf);
      } else if (ch === '\u0003') { // Ctrl-C
        stdin.setRawMode(wasRaw); stdin.pause(); process.stdout.write('\n'); process.exit(130);
      } else if (ch === '\u007f' || ch === '\b') { // backspace
        buf = buf.slice(0, -1);
      } else {
        buf += ch;
      }
    };
    stdin.on('data', onData);
  });
}

async function main() {
  const a = parseArgs(process.argv);
  const USAGE = 'Usage: node scripts/import-classic-to-e2e.js --from <classic DATA_DIR> --base <E2E DATA_DIR> --user <name> [--admin] [--force]\n' +
    '  Set CLASSIC_PASSPHRASE and E2E_PASSPHRASE in the environment, or you will be prompted.\n' +
    '  The target E2E instance must use E2E_STORAGE=disk. Stop both servers first.';
  if (a.help || !a.from || !a.base || !a.user) { console.error(USAGE); process.exit(a.help ? 0 : 2); }

  const classicPassphrase = process.env.CLASSIC_PASSPHRASE || (await promptHidden('Classic vault passphrase: '));
  const newPassphrase = process.env.E2E_PASSPHRASE || (await promptHidden('New zero-knowledge passphrase (min 8): '));

  const r = await importClassicToE2E({
    from: a.from, base: a.base, username: a.user,
    classicPassphrase, newPassphrase, admin: a.admin, force: a.force,
  });
  console.log('\n  Imported into E2E account "' + r.user.username + '"' + (r.user.admin ? ' (admin)' : '') + ' at');
  console.log('    ' + path.join(path.resolve(a.base), 'users', r.user.id));
  console.log('  Carried over: ' + r.counts.workspaces + ' workspace(s), ' + r.counts.notes + ' note(s).');
  console.log('\n  ┌─ SAVE THIS RECOVERY KEY (shown once) ─────────────────────');
  console.log('  │  ' + r.recoveryKey);
  console.log('  └───────────────────────────────────────────────────────────');
  console.log('\n  Start the E2E server (E2E=1 E2E_STORAGE=disk MULTIUSER=1 …) and sign in');
  console.log('  as "' + r.user.username + '" with the NEW passphrase.\n');
}

if (require.main === module) {
  main().catch((e) => { console.error('\n  import-classic-to-e2e failed: ' + e.message + '\n'); process.exit(1); });
}

module.exports = { importClassicToE2E };
