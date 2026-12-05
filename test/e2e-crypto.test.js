'use strict';
/* Zero-knowledge client crypto core (public/js/e2e-crypto.js), run under Node's
 * webcrypto. Proves the properties the E2E design depends on. */
const E2E = require('../public/js/e2e-crypto');
const { harness } = require('./helpers');

const t = harness('e2e-crypto');

(async () => {
  const PASS = 'correct horse battery staple';

  // create → unlock round trip
  const made = await E2E.createVault(PASS);
  t.ok(made.vault && made.vault.slots && made.vault.slots.pass && made.vault.slots.recovery, 'vault has pass + recovery slots');
  t.ok(made.vault.kdf.iters >= 600000, 'KDF iteration count meets the floor');
  t.ok(typeof made.authHash === 'string' && made.authHash.length >= 40, 'authHash is produced for the server');
  t.ok(typeof made.recoveryKey === 'string' && made.recoveryKey.includes('-'), 'a readable recovery key is produced');

  // data encrypted with the created DEK decrypts after an unlock with the passphrase
  const note = { title: 'secret', body: 'launch codes: 0000' };
  const blob = await E2E.encryptJSON(made.dek, note);
  t.ok(blob.iv && blob.ct && !JSON.stringify(blob).includes('launch codes'), 'ciphertext does not leak plaintext');

  // binary round-trip (attachments): encryptBytes/decryptBytes preserve bytes
  const raw = new Uint8Array([0, 1, 2, 255, 128, 64, 13, 10, 0, 200]);
  const encBin = await E2E.encryptBytes(made.dek, raw);
  const decBin = await E2E.decryptBytes(made.dek, encBin);
  t.eq(Array.from(decBin).join(','), Array.from(raw).join(','), 'encryptBytes/decryptBytes round-trips arbitrary bytes');
  let binTamper = false;
  try { await E2E.decryptBytes(made.dek, { iv: encBin.iv, ct: E2E._toB64((() => { const u = E2E._fromB64(encBin.ct); u[0] ^= 1; return u; })()) }); } catch (_e) { binTamper = true; }
  t.ok(binTamper, 'tampered attachment bytes fail to decrypt');

  const opened = await E2E.unlock(made.vault, PASS);
  t.eq(opened.authHash, made.authHash, 'unlock derives the same authHash as creation (stable login credential)');
  // deriveAuthHash (prelogin path) matches what unlock/create produce
  t.eq(await E2E.deriveAuthHash(PASS, made.vault.kdf), made.authHash, 'deriveAuthHash matches the vault authHash (prelogin → login)');
  t.ok((await E2E.deriveAuthHash('wrong', made.vault.kdf)) !== made.authHash, 'deriveAuthHash differs for a wrong passphrase');
  const back = await E2E.decryptJSON(opened.dek, blob);
  t.eq(back.body, note.body, 'the unlocked DEK decrypts data written by the created DEK');

  // wrong passphrase fails (GCM auth), and yields a different authHash
  let threw = false;
  try { await E2E.unlock(made.vault, 'wrong passphrase here'); } catch (e) { threw = /incorrect passphrase/.test(e.message); }
  t.ok(threw, 'a wrong passphrase is rejected');

  // tampered ciphertext is rejected (authenticated encryption)
  const tampered = { iv: blob.iv, ct: E2E._toB64((() => { const b = E2E._fromB64(blob.ct); b[0] ^= 1; return b; })()) };
  let tamperThrew = false;
  try { await E2E.decryptJSON(opened.dek, tampered); } catch (_e) { tamperThrew = true; }
  t.ok(tamperThrew, 'tampered ciphertext fails to decrypt');

  // recovery slot unlocks the same DEK; a wrong recovery key fails
  const rec = await E2E.unlockWithRecovery(made.vault, made.recoveryKey);
  const viaRec = await E2E.decryptJSON(rec.dek, blob);
  t.eq(viaRec.title, note.title, 'the recovery key unlocks the same vault/DEK');
  let recThrew = false;
  try { await E2E.unlockWithRecovery(made.vault, 'AAAAA-BBBBB-CCCCC-DDDDD'); } catch (_e) { recThrew = true; }
  t.ok(recThrew, 'a wrong recovery key is rejected');

  // forgot-passphrase recovery: recovery credential + re-wrap under a new pass
  t.eq(await E2E.deriveRecoveryAuth(made.recoveryKey), made.recoveryAuthHash, 'deriveRecoveryAuth matches the vault recoveryAuthHash');
  t.ok((await E2E.deriveRecoveryAuth('ZZZZZ-ZZZZZ-ZZZZZ-ZZZZZ')) !== made.recoveryAuthHash, 'a different recovery key yields a different recovery credential');
  const RECOVERED_PASS = 'recovered fresh passphrase';
  const rr = await E2E.recoverAndRewrap(made.vault, made.recoveryKey, RECOVERED_PASS);
  t.ok(rr.vault && rr.authHash && rr.dek, 'recoverAndRewrap returns a new vault, authHash and the DEK');
  t.eq((await E2E.decryptJSON(rr.dek, blob)).body, note.body, 'the recovered DEK decrypts existing data');
  t.eq((await E2E.unlock(rr.vault, RECOVERED_PASS)).authHash, rr.authHash, 'the new passphrase unlocks the re-wrapped vault');
  let oldPassAfterRecover = false;
  try { await E2E.unlock(rr.vault, PASS); } catch (_e) { oldPassAfterRecover = true; }
  t.ok(oldPassAfterRecover, 'the old passphrase no longer unlocks after recovery');
  t.ok(!!(await E2E.unlockWithRecovery(rr.vault, made.recoveryKey)).dek, 'the recovery key still works after a recovery (slot preserved)');
  let badRecThrew = false;
  try { await E2E.recoverAndRewrap(made.vault, 'AAAAA-BBBBB-CCCCC-DDDDD', RECOVERED_PASS); } catch (_e) { badRecThrew = true; }
  t.ok(badRecThrew, 'recoverAndRewrap rejects a wrong recovery key');

  // change passphrase: new one works, old one stops working, DEK (and data) unchanged
  const NEWPASS = 'a different long passphrase';
  const changed = await E2E.changePassphrase(made.vault, PASS, NEWPASS);
  t.ok(changed.authHash !== made.authHash, 'changing the passphrase changes the authHash (server must re-store it)');
  const reopened = await E2E.unlock(changed.vault, NEWPASS);
  const afterChange = await E2E.decryptJSON(reopened.dek, blob);
  t.eq(afterChange.body, note.body, 'data encrypted before the change still decrypts (DEK preserved — no re-encryption)');
  let oldFails = false;
  try { await E2E.unlock(changed.vault, PASS); } catch (_e) { oldFails = true; }
  t.ok(oldFails, 'the old passphrase no longer unlocks after a change');
  // recovery still works after a passphrase change
  const recAfter = await E2E.unlockWithRecovery(changed.vault, made.recoveryKey);
  t.ok(!!(await E2E.decryptJSON(recAfter.dek, blob)), 'recovery still unlocks after a passphrase change');

  // two vaults from the same passphrase differ (random salt + DEK) → no cross-vault reuse
  const made2 = await E2E.createVault(PASS);
  t.ok(made2.vault.kdf.salt !== made.vault.kdf.salt, 'each vault gets a unique salt');
  t.ok(made2.authHash !== made.authHash, 'same passphrase, different vault → different authHash (salted)');
  let crossFails = false;
  try { await E2E.decryptJSON((await E2E.unlock(made2.vault, PASS)).dek, blob); } catch (_e) { crossFails = true; }
  t.ok(crossFails, 'a different vault’s DEK cannot read the first vault’s data');

  // recovery-string codec round-trips
  const rb = new Uint8Array([0, 1, 2, 250, 251, 255, 128, 64, 32, 16]);
  t.eq(E2E._toB64(E2E._fromRecoveryString(E2E._toRecoveryString(rb))), E2E._toB64(rb), 'recovery string encodes/decodes losslessly');

  // --- device slot: passphrase-free offline unlock (phase D) ---
  const deviceSecret = E2E._toB64(new Uint8Array(32).map((_, i) => (i * 7 + 3) & 255));
  const devSlot = await E2E.createDeviceSlot(made.vault, PASS, deviceSecret);
  t.ok(devSlot && devSlot.iv && devSlot.ct, 'createDeviceSlot returns an opaque {iv,ct} slot');
  const devOpened = await E2E.openDeviceSlot(devSlot, deviceSecret);
  t.ok(!!(await E2E.decryptJSON(devOpened.dek, blob)), 'the device slot unlocks the SAME DEK (decrypts vault data)');
  t.eq(devOpened.authHash, made.authHash, 'the device slot also recovers the login credential (authHash)');
  let wrongSecret = false;
  try { await E2E.openDeviceSlot(devSlot, E2E._toB64(new Uint8Array(32))); } catch (_e) { wrongSecret = true; }
  t.ok(wrongSecret, 'a wrong device secret cannot open the slot');
  let wrongEnroll = false;
  try { await E2E.createDeviceSlot(made.vault, 'not the passphrase', deviceSecret); } catch (_e) { wrongEnroll = true; }
  t.ok(wrongEnroll, 'enrolling a device slot requires the correct passphrase');

  // PIN-derived device secret (same slot mechanism, stretched + salted)
  const pinSalt = E2E.randomSaltB64();
  const pinSecret = await E2E.deviceSecretFromPin('13579', pinSalt);
  const pinSlot = await E2E.createDeviceSlot(made.vault, PASS, pinSecret);
  const pinOpened = await E2E.openDeviceSlot(pinSlot, await E2E.deviceSecretFromPin('13579', pinSalt));
  t.ok(!!(await E2E.decryptJSON(pinOpened.dek, blob)), 'a PIN device slot unlocks the DEK');
  let wrongPin = false;
  try { await E2E.openDeviceSlot(pinSlot, await E2E.deviceSecretFromPin('00000', pinSalt)); } catch (_e) { wrongPin = true; }
  t.ok(wrongPin, 'a wrong PIN cannot open the slot');
  t.ok((await E2E.deviceSecretFromPin('13579', pinSalt)) !== (await E2E.deviceSecretFromPin('13579', E2E.randomSaltB64())), 'the per-slot salt makes the PIN secret unique');

  // --- crypto agility: a SHA-512-suite vault through the full lifecycle ---
  t.ok(E2E.listSuites().length >= 2 && E2E.DEFAULT_HASH === 'SHA-256', 'suites listed; default is SHA-256');
  const v512 = await E2E.createVault('another passphrase', { hash: 'SHA-512' });
  t.eq(v512.vault.kdf.hash, 'SHA-512', 'a stronger-suite vault records its hash');
  t.eq(v512.vault.kdf.alg, 'PBKDF2-SHA512', 'alg name reflects the suite');
  const b512 = await E2E.encryptJSON(v512.dek, { ok: 512 });
  // unlock() must pick the suite from the descriptor
  const u512 = await E2E.unlock(v512.vault, 'another passphrase');
  t.eq((await E2E.decryptJSON(u512.dek, b512)).ok, 512, 'a SHA-512 vault unlocks via the suite in its descriptor');
  t.eq(u512.authHash, v512.authHash, 'unlock authHash matches creation for the SHA-512 suite');
  // login path: deriveAuthHash must honor the suite hash from prelogin
  t.eq(await E2E.deriveAuthHash('another passphrase', v512.vault.kdf), v512.authHash, 'deriveAuthHash honors the suite hash (login works)');
  // wrong hash → wrong authHash (proves the suite actually changes derivation)
  t.ok((await E2E.deriveAuthHash('another passphrase', { salt: v512.vault.kdf.salt, iters: v512.vault.kdf.iters, hash: 'SHA-256' })) !== v512.authHash, 'the wrong suite hash yields a different authHash');
  // change-passphrase keeps the suite
  const ch512 = await E2E.changePassphrase(v512.vault, 'another passphrase', 'new 512 passphrase');
  t.eq(ch512.vault.kdf.hash, 'SHA-512', 'changePassphrase preserves the suite');
  t.ok(!!(await E2E.decryptJSON((await E2E.unlock(ch512.vault, 'new 512 passphrase')).dek, b512)), 'the re-wrapped SHA-512 vault still unlocks');
  // recovery works across the suite (recovery slot is suite-independent)
  const rr512 = await E2E.recoverAndRewrap(v512.vault, v512.recoveryKey, 'recovered 512 pass');
  t.eq(rr512.vault.kdf.hash, 'SHA-512', 'recovery keeps the suite');
  t.ok(!!(await E2E.decryptJSON((await E2E.unlock(rr512.vault, 'recovered 512 pass')).dek, b512)), 'the recovered SHA-512 vault unlocks');
  // a device slot works on a SHA-512 vault
  const dsSecret = E2E._toB64(new Uint8Array(32).fill(9));
  const ds512 = await E2E.createDeviceSlot(v512.vault, 'another passphrase', dsSecret);
  t.ok(!!(await E2E.decryptJSON((await E2E.openDeviceSlot(ds512, dsSecret)).dek, b512)), 'a device slot unlocks a SHA-512 vault');

  // --- backward compatibility: a legacy descriptor with NO kdf.hash → SHA-256 ---
  const legacy = { v: 1, kdf: { alg: 'PBKDF2-SHA256', iters: made.vault.kdf.iters, salt: made.vault.kdf.salt }, slots: made.vault.slots };
  t.ok(!!(await E2E.decryptJSON((await E2E.unlock(legacy, PASS)).dek, blob)), 'a legacy vault with no kdf.hash still unlocks (defaults to SHA-256)');

  return t.done();
})().catch((e) => { t.ok(false, 'unexpected exception: ' + e.stack); t.done(); });
