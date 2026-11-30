'use strict';
/* scripts/import-vault — migrating a single-user vault into a multi-user base. */
const fs = require('fs');
const os = require('os');
const path = require('path');
const c = require('../lib/crypto');
const { Store } = require('../lib/store');
const users = require('../lib/users');
const { importVault } = require('../scripts/import-vault');
const { harness } = require('./helpers');

const t = harness('import');

// Build a realistic single-user vault (like a Google Drive DATA_DIR) with data.
function seedVault(dir, pass) {
  fs.mkdirSync(dir, { recursive: true });
  const { vault, dek } = c.createVault(pass);
  fs.writeFileSync(path.join(dir, 'vault.json'), JSON.stringify({ vault }, null, 2));
  const s = new Store(dir, dek);
  s.ensureInitialized();
  const ws = s.createWorkspace('Drive Project');
  s.createNote(ws.id, { title: 'Imported note' });
  // transient files that must NOT be carried over
  fs.writeFileSync(path.join(dir, 'instance.lock'), JSON.stringify({ pid: 1 }));
  fs.writeFileSync(path.join(dir, 'instance.json'), JSON.stringify({ port: 29510 }));
  fs.writeFileSync(path.join(dir, 'meeting-notes-viewer.html'), '<html></html>');
  return { dek, wsId: ws.id };
}

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mn-imp-'));
try {
  const PASS = 'correct horse battery';
  const src = path.join(ROOT, 'drive-data');
  const seed = seedVault(src, PASS);

  const base = path.join(ROOT, 'server-data');
  const r = importVault({ base, username: 'Alice', from: src });

  // registry + first-user-admin
  t.eq(r.user.username, 'alice', 'username normalized + registered');
  t.eq(r.user.admin, true, 'first imported account becomes admin');
  const u = users.findUser(base, 'alice');
  t.ok(u && u.id === r.user.id, 'user is in the registry');

  // the vault + data landed in the account dir
  const udir = users.userDir(base, u);
  t.eq(fs.existsSync(path.join(udir, 'vault.json')), true, 'vault.json copied into the account');
  t.eq(fs.existsSync(path.join(udir, 'ws', seed.wsId, 'workspace.json.enc')), true, 'workspace files copied');

  // transient junk was NOT copied
  t.eq(fs.existsSync(path.join(udir, 'instance.lock')), false, 'instance.lock not carried over');
  t.eq(fs.existsSync(path.join(udir, 'instance.json')), false, 'instance.json not carried over');
  t.eq(fs.existsSync(path.join(udir, 'meeting-notes-viewer.html')), false, 'offline viewer not carried over');

  // the SAME passphrase unlocks the imported account and the data is intact
  const vault = JSON.parse(fs.readFileSync(path.join(udir, 'vault.json'), 'utf8')).vault;
  const dek = c.unlockVault(vault, PASS);
  t.ok(!!dek, 'imported vault unlocks with the original passphrase');
  const s2 = new Store(udir, dek);
  const names = s2.listWorkspaces().map((w) => w.name);
  t.ok(names.indexOf('Drive Project') >= 0, 'the imported workspace is readable');

  // a second import is a different, non-admin account with its own vault
  const src2 = path.join(ROOT, 'drive-data-2');
  seedVault(src2, 'second passphrase here');
  const r2 = importVault({ base, username: 'bob', from: src2 });
  t.eq(r2.user.admin, false, 'second imported account is not admin');
  t.ok(users.userDir(base, users.findUser(base, 'bob')) !== udir, 'second account gets its own dir');

  // re-importing over an existing account needs --force
  t.ok((() => { try { importVault({ base, username: 'alice', from: src }); return false; } catch (_e) { return true; } })(), 'refuses to overwrite without --force');
  const r3 = importVault({ base, username: 'alice', from: src, force: true });
  t.eq(r3.user.username, 'alice', 'force overwrite succeeds');

  // bad source is rejected
  t.ok((() => { try { importVault({ base, username: 'carol', from: path.join(ROOT, 'nope') }); return false; } catch (_e) { return true; } })(), 'rejects a source with no vault.json');
} catch (ex) {
  t.ok(false, 'unexpected exception: ' + ex.stack);
} finally {
  fs.rmSync(ROOT, { recursive: true, force: true });
  t.done();
}
