'use strict';
/*
 * Cove zero-knowledge — WebAuthn PRF helper for biometric offline unlock
 * (phase D). A platform authenticator (Face ID / Touch ID / Windows Hello)
 * reproduces a high-entropy secret via the WebAuthn PRF extension; that secret
 * never leaves the secure element and wraps the DEK into a device slot
 * (e2e-crypto createDeviceSlot). This module only *obtains* the secret; it holds
 * no keys. Browser-only and fully feature-detected — callers fall back to the
 * passphrase whenever supported() is false or any step throws.
 */
(function (root, factory) {
  var mod = factory();
  if (typeof window !== 'undefined') window.CoveE2EWebAuthn = mod;
  if (typeof module !== 'undefined' && module.exports) module.exports = mod;
})(typeof self !== 'undefined' ? self : this, function () {
  // A fixed, app-wide PRF evaluation input — the same salt must be used at
  // enrollment and unlock so the authenticator returns the same secret.
  var PRF_SALT = new Uint8Array([0x63, 0x6f, 0x76, 0x65, 0x2f, 0x70, 0x72, 0x66, 0x2f, 0x76, 0x31, 0x20, 0x64, 0x65, 0x76, 0x69, 0x63, 0x65, 0x2d, 0x75, 0x6e, 0x6c, 0x6f, 0x63, 0x6b, 0x2d, 0x73, 0x61, 0x6c, 0x74, 0x21, 0x21]);

  function supported() {
    try { return typeof window !== 'undefined' && !!window.PublicKeyCredential && !!(navigator.credentials && navigator.credentials.create); }
    catch (_e) { return false; }
  }
  function rpId() { try { return location.hostname || 'localhost'; } catch (_e) { return 'localhost'; } }
  function rand(n) { var u = new Uint8Array(n); crypto.getRandomValues(u); return u; }
  function u8(buf) { return buf instanceof Uint8Array ? buf : new Uint8Array(buf); }
  function toB64(bytes) { var s = ''; var b = u8(bytes); for (var i = 0; i < b.length; i++) s += String.fromCharCode(b[i]); return btoa(s); }
  function b64u(bytes) { return toB64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
  function fromB64u(s) { s = String(s).replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; var bin = atob(s); var out = new Uint8Array(bin.length); for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return out; }
  function prfFirst(cred) { try { var r = cred.getClientExtensionResults(); return r && r.prf && r.prf.results && r.prf.results.first ? u8(r.prf.results.first) : null; } catch (_e) { return null; } }

  // Enroll a platform credential and return { credentialId (b64url), prfSecret (b64) }.
  async function enroll(username) {
    if (!supported()) throw new Error('This device or browser does not support biometric unlock.');
    var cred = await navigator.credentials.create({
      publicKey: {
        challenge: rand(32),
        rp: { name: 'Cove', id: rpId() },
        user: { id: rand(16), name: String(username || 'user'), displayName: String(username || 'user') },
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
        authenticatorSelection: { authenticatorAttachment: 'platform', residentKey: 'preferred', userVerification: 'required' },
        extensions: { prf: { eval: { first: PRF_SALT } } },
        timeout: 60000,
      },
    });
    if (!cred) throw new Error('Enrollment was cancelled.');
    var credentialId = b64u(u8(cred.rawId));
    var prf = prfFirst(cred);
    if (prf) return { credentialId: credentialId, prfSecret: toB64(prf) };
    // Some platforms only surface PRF on an assertion, not at creation.
    return { credentialId: credentialId, prfSecret: await assert(credentialId) };
  }

  async function assert(credentialIdB64u) {
    var a = await navigator.credentials.get({
      publicKey: {
        challenge: rand(32), rpId: rpId(), userVerification: 'required', timeout: 60000,
        allowCredentials: [{ type: 'public-key', id: fromB64u(credentialIdB64u) }],
        extensions: { prf: { eval: { first: PRF_SALT } } },
      },
    });
    var prf = a && prfFirst(a);
    if (!prf) throw new Error('This device supports passkeys but not the PRF extension required for biometric unlock.');
    return toB64(prf);
  }

  // Unlock: return { prfSecret } for the enrolled credential.
  async function authenticate(credentialIdB64u) {
    if (!supported()) throw new Error('This device or browser does not support biometric unlock.');
    return { prfSecret: await assert(credentialIdB64u) };
  }

  return { supported: supported, enroll: enroll, authenticate: authenticate };
});
