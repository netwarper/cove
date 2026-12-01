'use strict';
/* Server-side zero-knowledge vault storage (lib/zkvault). */
const fs = require('fs');
const os = require('os');
const path = require('path');
const zk = require('../lib/zkvault');
const { harness } = require('./helpers');

const t = harness('zkvault');
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mn-zk-'));

try {
  t.eq(zk.exists(DIR), false, 'no vault initially');
  t.eq(zk.verify(DIR, 'anything'), false, 'verify fails with no vault');

  const descriptor = { v: 1, kdf: { alg: 'PBKDF2-SHA256', iters: 600000, salt: 'c2FsdA==' }, slots: { pass: { iv: 'x', ct: 'y' }, recovery: { iv: 'r', ct: 's' } } };
  const AUTH = 'base64-authhash-value-aaaaaaaaaaaaaaaaaaaa';
  zk.create(DIR, descriptor, AUTH);

  t.eq(zk.exists(DIR), true, 'vault exists after create');
  t.ok(zk.verify(DIR, AUTH), 'correct authHash verifies');
  t.eq(zk.verify(DIR, 'wrong-authhash'), false, 'wrong authHash is rejected');

  // the stored record must NOT contain the authHash in the clear (only a salted HMAC)
  const raw = fs.readFileSync(path.join(DIR, 'zk-vault.json'), 'utf8');
  t.ok(raw.indexOf(AUTH) < 0, 'authHash is not stored verbatim (only a salted HMAC verifier)');

  // descriptor round-trips for the client to unlock with
  t.eq(zk.getVault(DIR).kdf.salt, 'c2FsdA==', 'vault descriptor is returned intact');
  t.eq(zk.kdf(DIR).iters, 600000, 'kdf params are readable (for prelogin)');

  // passphrase change swaps descriptor + verifier; old authHash stops verifying
  const newDescriptor = Object.assign({}, descriptor, { kdf: { alg: 'PBKDF2-SHA256', iters: 600000, salt: 'bmV3c2FsdA==' } });
  const NEWAUTH = 'different-authhash-bbbbbbbbbbbbbbbbbbbbbbbb';
  zk.setPassphrase(DIR, newDescriptor, NEWAUTH);
  t.ok(zk.verify(DIR, NEWAUTH), 'new authHash verifies after change');
  t.eq(zk.verify(DIR, AUTH), false, 'old authHash no longer verifies');
  t.eq(zk.getVault(DIR).kdf.salt, 'bmV3c2FsdA==', 'descriptor updated to the new salt');

  // recovery verifier (forgot-passphrase gate)
  const RDIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mn-zk-rec-'));
  const RAUTH = 'recovery-authhash-cccccccccccccccccccc';
  zk.create(RDIR, descriptor, 'pass-auth', RAUTH);
  t.ok(zk.verifyRecovery(RDIR, RAUTH), 'correct recovery credential verifies');
  t.eq(zk.verifyRecovery(RDIR, 'wrong-recovery'), false, 'wrong recovery credential rejected');
  const NODIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mn-zk-norec-'));
  zk.create(NODIR, descriptor, 'pass-auth'); // no recovery verifier stored
  t.eq(zk.verifyRecovery(NODIR, RAUTH), false, 'verifyRecovery is false when no recovery verifier was stored');
  // changing the passphrase keeps the recovery verifier working
  zk.setPassphrase(RDIR, descriptor, 'new-pass-auth');
  t.ok(zk.verifyRecovery(RDIR, RAUTH), 'recovery verifier survives a passphrase change');
  fs.rmSync(RDIR, { recursive: true, force: true }); fs.rmSync(NODIR, { recursive: true, force: true });

  // verifier uses a random salt → two verifiers of the same authHash differ
  const v1 = zk.makeVerifier(AUTH); const v2 = zk.makeVerifier(AUTH);
  t.ok(v1.mac !== v2.mac, 'verifier is salted (same input → different MAC)');
  t.ok(zk.checkVerifier(v1, AUTH) && zk.checkVerifier(v2, AUTH), 'both verifiers still check out');
} catch (ex) {
  t.ok(false, 'unexpected exception: ' + ex.stack);
} finally {
  fs.rmSync(DIR, { recursive: true, force: true });
  t.done();
}
