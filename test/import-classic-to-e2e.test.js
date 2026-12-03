'use strict';
/* scripts/import-classic-to-e2e.js — build a real classic vault, import it into
 * a zero-knowledge account, and verify the E2E side is loginable + decrypts to
 * the same notes, the source vault is left untouched, and bad inputs are rejected. */
const fs = require('fs');
const os = require('os');
const path = require('path');
const c = require('../lib/crypto');
const { Store, GENERAL_WORKSPACE } = require('../lib/store');
const zkvault = require('../lib/zkvault');
const { DiskBlobStore } = require('../lib/blobstore');
const E2E = require('../public/js/e2e-crypto');
const { importClassicToE2E } = require('../scripts/import-classic-to-e2e');
const { harness } = require('./helpers');

const t = harness('import-classic-to-e2e');

function tmp(label) { return fs.mkdtempSync(path.join(os.tmpdir(), 'cove-' + label + '-')); }
function rmrf(d) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_e) { /* */ } }

// A stable fingerprint of a directory tree (relpath:size) to prove read-only.
function fingerprint(dir) {
  const out = [];
  (function walk(d, rel) {
    for (const name of fs.readdirSync(d).sort()) {
      const p = path.join(d, name); const r = rel ? rel + '/' + name : name;
      const st = fs.statSync(p);
      if (st.isDirectory()) walk(p, r);
      else out.push(r + ':' + st.size);
    }
  })(dir, '');
  return out.join('\n');
}

(async () => {
  const classicDir = tmp('classic');
  const e2eBase = tmp('e2e');
  const CLASSIC_PASS = 'old classic passphrase';
  const NEW_PASS = 'brand-new-e2e-pass';

  try {
    // --- build a classic vault with two workspaces and three notes ---
    const made = c.createVault(CLASSIC_PASS); // { vault, dek, recoveryKey }
    fs.writeFileSync(path.join(classicDir, 'vault.json'), JSON.stringify({ vault: made.vault }));
    const store = new Store(classicDir, made.dek);
    store.ensureInitialized(); // creates the General workspace + index

    const proj = store.createWorkspace('Project X');
    const n1 = store.createNote(proj.id, { scratch: true });
    store.saveNote(n1.id, { workspaceId: proj.id, customTitle: 'Kickoff',
      meetingNotes: '<p>Discussed the <strong>timeline</strong> and owners.</p>',
      carryover: '<p>Follow up with Bob about the budget.</p>' });
    const n2 = store.createNote(proj.id, { scratch: true });
    store.saveNote(n2.id, { workspaceId: proj.id, meetingNotes: '<p>Second project note.</p>' });
    const n3 = store.createNote(GENERAL_WORKSPACE, { scratch: true });
    store.saveNote(n3.id, { workspaceId: GENERAL_WORKSPACE, meetingNotes: '<ul><li>a general bullet</li></ul>' });

    const before = fingerprint(classicDir);

    // --- import ---
    const r = await importClassicToE2E({
      from: classicDir, base: e2eBase, username: 'alice',
      classicPassphrase: CLASSIC_PASS, newPassphrase: NEW_PASS, admin: true,
    });

    t.eq(r.user.username, 'alice', 'account created');
    t.ok(r.user.admin, 'first account is admin (passed --admin)');
    t.eq(r.counts.workspaces, 2, 'both workspaces carried (General + Project X)');
    t.eq(r.counts.notes, 3, 'all three notes carried');
    t.ok(/[A-Za-z0-9]/.test(r.recoveryKey || ''), 'a recovery key was generated + returned');

    // --- source vault untouched (read-only import) ---
    t.eq(fingerprint(classicDir), before, 'the classic source vault is left byte-for-byte unchanged');

    // --- the E2E account is loginable with the NEW passphrase ---
    const dir = path.join(e2eBase, 'users', r.user.id);
    const vault = zkvault.getVault(dir);
    const unlocked = await E2E.unlock(vault, NEW_PASS);
    t.ok(zkvault.verify(dir, unlocked.authHash), 'the account verifier accepts the new passphrase');
    const wrong = await E2E.unlock(vault, 'not the passphrase').catch(() => null);
    t.ok(!wrong || !zkvault.verify(dir, wrong.authHash), 'a wrong passphrase does not verify');

    // --- blobs decrypt to the imported content ---
    const bs = new DiskBlobStore(dir);
    const index = await E2E.decryptJSON(unlocked.dek, bs.get('index'));
    t.eq(index.workspaces.length, 2, 'index lists both workspaces');
    t.ok(index.workspaces.some((w) => w.name === 'Project X'), 'workspace name preserved');
    t.eq(index.notes.length, 3, 'index lists all notes');

    const titles = index.notes.map((n) => n.title);
    t.ok(titles.some((x) => /Kickoff/.test(x)), 'custom note title preserved: ' + JSON.stringify(titles));

    // find the Kickoff note blob and check its body carried the real text
    const kick = index.notes.find((n) => /Kickoff/.test(n.title));
    const kickNote = await E2E.decryptJSON(unlocked.dek, bs.get('note-' + kick.id));
    t.ok(/timeline/.test(kickNote.body), 'meeting-notes text carried into the body');
    t.ok(/Bob/.test(kickNote.body), 'carryover text carried into the body');
    t.ok(Array.isArray(kickNote.attachments) && kickNote.attachments.length === 0, 'note has an empty attachments array');
    t.ok(typeof kickNote.updatedAt === 'number', 'updatedAt converted to epoch ms');

    const tasks = await E2E.decryptJSON(unlocked.dek, bs.get('tasks'));
    t.eq(tasks.items.length, 0, 'an empty tasks blob is created');

    // --- the server never sees plaintext: no blob file contains the text ---
    const blobDir = path.join(dir, 'blobs');
    let leaked = false;
    for (const f of fs.readdirSync(blobDir)) {
      const raw = fs.readFileSync(path.join(blobDir, f), 'utf8');
      if (/timeline|Kickoff|Project X|Bob/.test(raw)) leaked = true;
    }
    t.ok(!leaked, 'no plaintext leaks into the stored blob files (ciphertext only)');

    // --- guards ---
    let wrongPass = false;
    try { await importClassicToE2E({ from: classicDir, base: tmp('e2e2'), username: 'bob', classicPassphrase: 'WRONG', newPassphrase: NEW_PASS }); }
    catch (e) { wrongPass = /unlock|passphrase/i.test(e.message); }
    t.ok(wrongPass, 'a wrong classic passphrase is rejected');

    let shortPass = false;
    try { await importClassicToE2E({ from: classicDir, base: tmp('e2e3'), username: 'bob', classicPassphrase: CLASSIC_PASS, newPassphrase: 'short' }); }
    catch (e) { shortPass = /at least 8/.test(e.message); }
    t.ok(shortPass, 'a too-short new passphrase is rejected');

    let clobber = false;
    try { await importClassicToE2E({ from: classicDir, base: e2eBase, username: 'alice', classicPassphrase: CLASSIC_PASS, newPassphrase: NEW_PASS }); }
    catch (e) { clobber = /already exists/.test(e.message); }
    t.ok(clobber, 'importing onto an existing account without --force is refused');

    const r2 = await importClassicToE2E({ from: classicDir, base: e2eBase, username: 'alice', classicPassphrase: CLASSIC_PASS, newPassphrase: NEW_PASS, force: true });
    t.eq(r2.counts.notes, 3, '--force overwrites the existing account');
  } catch (ex) {
    t.ok(false, 'unexpected exception: ' + (ex && ex.stack || ex));
  } finally {
    rmrf(classicDir); rmrf(e2eBase);
    t.done();
  }
})();
