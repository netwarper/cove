'use strict';

/*
 * Zero-knowledge vault storage (server side).
 *
 * In E2E mode the server stores, per user: the client's vault DESCRIPTOR
 * (KDF params + the DEK wrapped by the passphrase/recovery keys — non-secret,
 * produced by public/js/e2e-crypto.js) and a login VERIFIER. The verifier is a
 * salted HMAC of the client's `authHash` (itself a PBKDF2-derived value the
 * client sends to log in). The server never sees the passphrase, the DEK, or
 * any plaintext — only authHash (to check) and the opaque descriptor (to hand
 * back so the client can unlock locally).
 *
 * A leaked verifier can't be reversed to authHash (256-bit), and authHash can't
 * derive the encryption key (independent HKDF label), so neither the server nor
 * a server-DB thief can read a note.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function vaultPath(dir) { return path.join(dir, 'zk-vault.json'); }

function read(dir) {
  try { return JSON.parse(fs.readFileSync(vaultPath(dir), 'utf8')); } catch (_e) { return null; }
}
function write(dir, rec) {
  fs.mkdirSync(dir, { recursive: true });
  const p = vaultPath(dir);
  const tmp = p + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(rec, null, 2));
  fs.renameSync(tmp, p);
  return rec;
}
function exists(dir) { return fs.existsSync(vaultPath(dir)); }

function makeVerifier(authHash) {
  const salt = crypto.randomBytes(16);
  const mac = crypto.createHmac('sha256', salt).update(String(authHash)).digest();
  return { salt: salt.toString('base64'), mac: mac.toString('base64') };
}
function checkVerifier(v, authHash) {
  if (!v || !v.salt || !v.mac) return false;
  let expected;
  try { expected = Buffer.from(v.mac, 'base64'); } catch (_e) { return false; }
  const got = crypto.createHmac('sha256', Buffer.from(v.salt, 'base64')).update(String(authHash || '')).digest();
  return expected.length === got.length && crypto.timingSafeEqual(expected, got);
}

// Create a user's zero-knowledge vault record from the client-produced
// descriptor + authHash (+ optional recovery verifier). Does not touch any key.
function create(dir, vault, authHash, recoveryAuthHash) {
  const rec = { vault, verifier: makeVerifier(authHash), createdAt: new Date().toISOString() };
  if (recoveryAuthHash) rec.recoveryVerifier = makeVerifier(recoveryAuthHash);
  return write(dir, rec);
}
function verify(dir, authHash) {
  const rec = read(dir);
  return !!(rec && checkVerifier(rec.verifier, authHash));
}
// Gate for forgot-passphrase recovery: proves knowledge of the recovery key
// (via its derived credential) so the descriptor can be released and re-wrapped.
function verifyRecovery(dir, recoveryAuthHash) {
  const rec = read(dir);
  return !!(rec && rec.recoveryVerifier && checkVerifier(rec.recoveryVerifier, recoveryAuthHash));
}
function getVault(dir) { const rec = read(dir); return rec ? rec.vault : null; }
function kdf(dir) { const v = getVault(dir); return v && v.kdf ? v.kdf : null; }

// Passphrase change: the client re-wrapped the SAME DEK under a new passphrase
// (new salt + new authHash). Replace descriptor + verifier; data is untouched.
function setPassphrase(dir, newVault, newAuthHash) {
  const rec = read(dir) || {};
  rec.vault = newVault;
  rec.verifier = makeVerifier(newAuthHash);
  rec.rotatedAt = new Date().toISOString();
  return write(dir, rec);
}

module.exports = { exists, read, write, create, verify, verifyRecovery, getVault, kdf, setPassphrase, makeVerifier, checkVerifier };
