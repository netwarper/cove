'use strict';

/*
 * e2e-crypto — client-side (zero-knowledge) crypto core for Cove.
 *
 * This is the foundation for an end-to-end-encrypted mode in which the SERVER
 * never sees the passphrase, the data-encryption key, or any plaintext — it
 * only ever stores and serves opaque ciphertext. All key derivation and all
 * encrypt/decrypt happens here, in the browser, using the Web Crypto API only
 * (no dependencies). The same module runs under Node's webcrypto for tests.
 *
 * Design (mirrors Cove's server-side envelope model, but browser-side):
 *
 *   passphrase --PBKDF2(600k,SHA-256,salt)--> masterBits (never leaves client)
 *        masterBits --HKDF "cove/enc/v1"--> encKey   (wraps the DEK; stays here)
 *        masterBits --HKDF "cove/auth/v1"--> authHash (the ONLY thing sent to
 *                                                      the server, to log in)
 *   DEK = 32 random bytes, generated here, wrapped by encKey (and by a
 *   recovery key) into the vault descriptor. Notes/index/etc. are AES-256-GCM
 *   encrypted with the DEK.
 *
 * The server stores the vault descriptor (wrapped DEK + KDF params) and a
 * server-side hash of authHash as the login verifier. Because authHash is
 * PBKDF2-derived and distinct from encKey, a server that holds authHash still
 * cannot derive encKey or the DEK, and so cannot read any note.
 *
 * NOTE: this module is not yet wired into the running app — see
 * docs/zero-knowledge-design.md for the phased plan.
 */

(function (root, factory) {
  const mod = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = mod;
  if (typeof window !== 'undefined') window.CoveE2E = mod;
})(typeof self !== 'undefined' ? self : this, function () {
  // Web Crypto, from the browser global or Node's webcrypto (for tests).
  const webcrypto = (typeof globalThis !== 'undefined' && globalThis.crypto && globalThis.crypto.subtle)
    ? globalThis.crypto
    : (typeof require === 'function' ? require('crypto').webcrypto : null);
  if (!webcrypto || !webcrypto.subtle) throw new Error('Web Crypto API is not available');
  const subtle = webcrypto.subtle;

  const VERSION = 1;
  const PBKDF2_ITERS = 600000; // OWASP 2023 floor for PBKDF2-HMAC-SHA256
  const SALT_LEN = 16;
  const IV_LEN = 12;
  const DEK_LEN = 32; // AES-256
  const RECOVERY_LEN = 20; // 160 bits of recovery entropy

  // Crypto-agility: a vault records which hash its passphrase KDF + key-split use
  // (AES-256-GCM is constant and already post-quantum-sound; the hash is the one
  // agile knob here). Legacy vaults have no `kdf.hash` → SHA-256, unchanged.
  // The RECOVERY slot is keyed by a high-entropy recovery key, so it uses a FIXED
  // hash independent of the suite (the client proves recovery before it has the
  // vault, so it can't know the suite at that point).
  const SUITES = { 'SHA-256': true, 'SHA-512': true };
  const DEFAULT_HASH = 'SHA-256';
  const RECOVERY_HASH = 'SHA-256';
  function suiteHash(h) { return SUITES[h] ? h : DEFAULT_HASH; }
  function hashOf(vault) { return suiteHash(vault && vault.kdf && vault.kdf.hash); }
  // The algorithm suites a new vault can be created with (all Web-Crypto-native,
  // zero-dependency; AES-256-GCM is constant and already post-quantum-sound).
  function listSuites() {
    return [
      { id: 'SHA-256', label: 'Standard — PBKDF2-SHA-256 · AES-256-GCM', default: true },
      { id: 'SHA-512', label: 'Stronger hash — PBKDF2-SHA-512 · AES-256-GCM' },
    ];
  }

  // ---- small encoders (Buffer under Node, btoa/atob in the browser) ----
  const utf8 = (s) => new TextEncoder().encode(String(s));
  function toB64(bytes) {
    const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (typeof Buffer !== 'undefined') return Buffer.from(u).toString('base64');
    let bin = ''; for (let i = 0; i < u.length; i++) bin += String.fromCharCode(u[i]);
    return btoa(bin);
  }
  function fromB64(b64) {
    if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(b64, 'base64'));
    const bin = atob(b64); const u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    return u;
  }
  function randomBytes(n) { const b = new Uint8Array(n); webcrypto.getRandomValues(b); return b; }

  // Crockford-ish base32 for a readable recovery key: XXXXX-XXXXX-XXXXX-…
  const B32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  function toRecoveryString(bytes) {
    let bits = 0, val = 0, out = '';
    for (let i = 0; i < bytes.length; i++) {
      val = (val << 8) | bytes[i]; bits += 8;
      while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; }
    }
    if (bits > 0) out += B32[(val << (5 - bits)) & 31];
    return out.replace(/(.{5})/g, '$1-').replace(/-$/, '');
  }
  function fromRecoveryString(str) {
    const clean = String(str).toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
    let bits = 0, val = 0; const out = [];
    for (const ch of clean) {
      const idx = B32.indexOf(ch); if (idx < 0) continue;
      val = (val << 5) | idx; bits += 5;
      if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; }
    }
    return new Uint8Array(out);
  }

  // ---- key derivation ----
  async function deriveMasterBits(passphrase, salt, iters, hash) {
    const base = await subtle.importKey('raw', utf8(passphrase), 'PBKDF2', false, ['deriveBits']);
    const bits = await subtle.deriveBits({ name: 'PBKDF2', salt, iterations: iters, hash: suiteHash(hash) }, base, 256);
    return new Uint8Array(bits);
  }
  async function hkdf(ikm, info, length, hash) {
    const base = await subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
    const bits = await subtle.deriveBits({ name: 'HKDF', hash: suiteHash(hash), salt: new Uint8Array(0), info: utf8(info) }, base, (length || 32) * 8);
    return new Uint8Array(bits);
  }
  async function aesKey(raw) { return subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']); }

  // encKey (wraps the DEK) + authHash (server login credential) from a secret,
  // using the suite's hash so both sides derive the same values.
  async function splitMaster(masterBits, hash) {
    const encRaw = await hkdf(masterBits, 'cove/enc/v1', 32, hash);
    const authRaw = await hkdf(masterBits, 'cove/auth/v1', 32, hash);
    return { encKey: await aesKey(encRaw), authHash: toB64(authRaw) };
  }

  // ---- blob encryption with the DEK ----
  async function encryptBytes(key, bytes) {
    const iv = randomBytes(IV_LEN);
    const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes));
    return { iv: toB64(iv), ct: toB64(ct) };
  }
  async function decryptBytes(key, blob) {
    const pt = await subtle.decrypt({ name: 'AES-GCM', iv: fromB64(blob.iv) }, key, fromB64(blob.ct));
    return new Uint8Array(pt);
  }
  async function encryptJSON(dek, obj) { return encryptBytes(dek, utf8(JSON.stringify(obj))); }
  async function decryptJSON(dek, blob) { return JSON.parse(new TextDecoder().decode(await decryptBytes(dek, blob))); }

  // ---- vault lifecycle ----
  // A vault descriptor is non-secret: KDF params + the DEK wrapped once per key
  // slot. It's safe to hand to the server (and thus to store in Google Drive).
  function algName(hash) { return 'PBKDF2-' + String(hash).replace('SHA-', 'SHA'); } // SHA-256 → PBKDF2-SHA256
  async function createVault(passphrase, opts) {
    const hash = suiteHash(opts && opts.hash); // SHA-256 (default) or SHA-512
    const salt = randomBytes(SALT_LEN);
    const master = await deriveMasterBits(passphrase, salt, PBKDF2_ITERS, hash);
    const { encKey, authHash } = await splitMaster(master, hash);
    const dekRaw = randomBytes(DEK_LEN);
    const dek = await aesKey(dekRaw);

    // The recovery slot + credential use a FIXED hash (not the suite's): the
    // client must reproduce them from the recovery key alone, before it has the
    // vault, so it can't know the suite at that point. A recovery key is high-
    // entropy, so the hash choice there is not security-relevant.
    const recoveryBytes = randomBytes(RECOVERY_LEN);
    const recKey = await aesKey(await hkdf(recoveryBytes, 'cove/recovery/v1', 32, RECOVERY_HASH));
    const recoveryAuthHash = toB64(await hkdf(recoveryBytes, 'cove/recovery-auth/v1', 32, RECOVERY_HASH));

    const vault = {
      v: VERSION,
      kdf: { alg: algName(hash), iters: PBKDF2_ITERS, salt: toB64(salt), hash: hash },
      slots: {
        pass: await encryptBytes(encKey, dekRaw),
        recovery: await encryptBytes(recKey, dekRaw),
      },
    };
    return { vault, dek, authHash, recoveryKey: toRecoveryString(recoveryBytes), recoveryAuthHash };
  }

  // The recovery credential for the server, derived from a recovery key the user
  // typed (the recovery counterpart of deriveAuthHash). Fixed hash, suite-independent.
  async function deriveRecoveryAuth(recoveryKey) {
    return toB64(await hkdf(fromRecoveryString(recoveryKey), 'cove/recovery-auth/v1', 32, RECOVERY_HASH));
  }

  // Forgot-passphrase recovery: unwrap the DEK via the recovery slot, then
  // re-wrap it under a NEW passphrase (new salt + authHash), keeping the vault's
  // existing suite. Data is untouched; the recovery slot is preserved.
  async function recoverAndRewrap(vault, recoveryKey, newPassphrase) {
    const hash = hashOf(vault);
    const recKey = await aesKey(await hkdf(fromRecoveryString(recoveryKey), 'cove/recovery/v1', 32, RECOVERY_HASH));
    let dekRaw;
    try { dekRaw = await decryptBytes(recKey, vault.slots.recovery); }
    catch (_e) { throw new Error('invalid recovery key'); }
    const newSalt = randomBytes(SALT_LEN);
    const { encKey, authHash } = await splitMaster(await deriveMasterBits(newPassphrase, newSalt, PBKDF2_ITERS, hash), hash);
    const next = {
      v: VERSION,
      kdf: { alg: algName(hash), iters: PBKDF2_ITERS, salt: toB64(newSalt), hash: hash },
      slots: Object.assign({}, vault.slots, { pass: await encryptBytes(encKey, dekRaw) }),
    };
    return { vault: next, authHash, dek: await aesKey(dekRaw) };
  }

  // Compute just the server login credential from a passphrase + the KDF params
  // a prelogin step handed back (now including the suite hash) — so the client can
  // log in before it has the vault descriptor. Matches the authHash unlock() derives.
  async function deriveAuthHash(passphrase, kdf) {
    const hash = suiteHash(kdf && kdf.hash);
    const master = await deriveMasterBits(passphrase, fromB64(kdf.salt), (kdf && kdf.iters) || PBKDF2_ITERS, hash);
    return (await splitMaster(master, hash)).authHash;
  }

  async function unlock(vault, passphrase) {
    const hash = hashOf(vault);
    const salt = fromB64(vault.kdf.salt);
    const master = await deriveMasterBits(passphrase, salt, vault.kdf.iters || PBKDF2_ITERS, hash);
    const { encKey, authHash } = await splitMaster(master, hash);
    let dekRaw;
    try { dekRaw = await decryptBytes(encKey, vault.slots.pass); }
    catch (_e) { throw new Error('incorrect passphrase'); } // GCM auth failure = wrong key
    return { dek: await aesKey(dekRaw), authHash };
  }

  async function unlockWithRecovery(vault, recoveryKey) {
    const recKey = await aesKey(await hkdf(fromRecoveryString(recoveryKey), 'cove/recovery/v1', 32, RECOVERY_HASH));
    let dekRaw;
    try { dekRaw = await decryptBytes(recKey, vault.slots.recovery); }
    catch (_e) { throw new Error('invalid recovery key'); }
    return { dek: await aesKey(dekRaw) };
  }

  // Re-wrap the SAME DEK under a new passphrase (data is never re-encrypted).
  // Needs the current DEK's raw bytes, so it takes the recovery key or re-derives
  // via unlock; here we accept the raw DEK recovered from an unlocked slot.
  async function changePassphrase(vault, currentPassphrase, newPassphrase) {
    const hash = hashOf(vault); // keep the vault's suite across the change
    // recover dekRaw via the current passphrase
    const salt = fromB64(vault.kdf.salt);
    const curMaster = await deriveMasterBits(currentPassphrase, salt, vault.kdf.iters || PBKDF2_ITERS, hash);
    const { encKey: curEnc } = await splitMaster(curMaster, hash);
    let dekRaw;
    try { dekRaw = await decryptBytes(curEnc, vault.slots.pass); }
    catch (_e) { throw new Error('current passphrase is incorrect'); }
    // new salt + new wrap + new authHash
    const newSalt = randomBytes(SALT_LEN);
    const newMaster = await deriveMasterBits(newPassphrase, newSalt, PBKDF2_ITERS, hash);
    const { encKey: newEnc, authHash } = await splitMaster(newMaster, hash);
    const next = {
      v: VERSION,
      kdf: { alg: algName(hash), iters: PBKDF2_ITERS, salt: toB64(newSalt), hash: hash },
      slots: Object.assign({}, vault.slots, { pass: await encryptBytes(newEnc, dekRaw) }),
    };
    return { vault: next, authHash };
  }

  // ---- device slot: passphrase-free offline unlock (phase D) ----
  // A device-held secret (e.g. a WebAuthn PRF output / Face ID, or a PIN) wraps
  // the DEK *and* the server login credential (authHash) into an opaque slot the
  // app stores locally on that one device. The raw key is never stored; only the
  // biometric/PIN can unwrap it. Creating a slot needs the passphrase (to read
  // the DEK), so enrollment re-verifies identity. Keeping authHash here lets a
  // biometric-only unlock still re-establish a server session to sync.
  async function createDeviceSlot(vault, passphrase, deviceSecretB64) {
    const hash = hashOf(vault);
    const salt = fromB64(vault.kdf.salt);
    const master = await deriveMasterBits(passphrase, salt, vault.kdf.iters || PBKDF2_ITERS, hash);
    const split = await splitMaster(master, hash);
    let dekRaw;
    try { dekRaw = await decryptBytes(split.encKey, vault.slots.pass); }
    catch (_e) { throw new Error('incorrect passphrase'); }
    const devKey = await aesKey(await hkdf(fromB64(deviceSecretB64), 'cove/device/v1', 32));
    const payload = utf8(JSON.stringify({ dek: toB64(dekRaw), authHash: split.authHash }));
    return await encryptBytes(devKey, payload); // {iv,ct} — store locally (never on the server)
  }
  async function openDeviceSlot(slot, deviceSecretB64) {
    const devKey = await aesKey(await hkdf(fromB64(deviceSecretB64), 'cove/device/v1', 32));
    let bytes;
    try { bytes = await decryptBytes(devKey, slot); }
    catch (_e) { throw new Error('device unlock failed'); }
    const obj = JSON.parse(new TextDecoder().decode(bytes));
    return { dek: await aesKey(fromB64(obj.dek)), authHash: obj.authHash };
  }
  // A device secret derived from a PIN. PINs are low-entropy, so we stretch with
  // the full PBKDF2 cost and store a per-slot salt (non-secret). The TTL + wipe-
  // after-N guards on the slot limit brute force; still weaker than biometric.
  function randomSaltB64(n) { return toB64(randomBytes(n || 16)); }
  async function deviceSecretFromPin(pin, saltB64) {
    return toB64(await deriveMasterBits(String(pin), fromB64(saltB64), PBKDF2_ITERS));
  }

  return {
    VERSION, PBKDF2_ITERS,
    createVault, unlock, unlockWithRecovery, changePassphrase, deriveAuthHash,
    deriveRecoveryAuth, recoverAndRewrap, createDeviceSlot, openDeviceSlot,
    randomSaltB64, deviceSecretFromPin, listSuites, DEFAULT_HASH,
    encryptJSON, decryptJSON, encryptBytes, decryptBytes,
    // low-level helpers exposed for tests / callers
    _toB64: toB64, _fromB64: fromB64, _toRecoveryString: toRecoveryString, _fromRecoveryString: fromRecoveryString,
  };
});
