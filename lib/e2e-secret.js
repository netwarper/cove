'use strict';

/*
 * The per-instance secret for a zero-knowledge (E2E) server, and the
 * encrypted-at-rest storage of each user's Google Drive refresh token.
 *
 * Shared by server.js and the offline tools (e.g. scripts/move-e2e-blobs.js) so
 * a token the server wrote is decrypted by exactly the same code a tool reads it
 * with. The secret lives at <DATA_DIR>/e2e-secret (32 random bytes, created on
 * first use). It protects the refresh token and the prelogin salt — it is NOT a
 * vault key and never touches a note: zero-knowledge blobs stay ciphertext the
 * server can't read regardless.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const cache = new Map(); // resolved dataDir -> Buffer(32)

/** The instance secret for `dataDir`, read from disk or created (0600) on first use. */
function loadSecret(dataDir) {
  const key = path.resolve(dataDir);
  const hit = cache.get(key);
  if (hit) return hit;
  const p = path.join(dataDir, 'e2e-secret');
  let secret;
  try {
    secret = fs.readFileSync(p);
  } catch (_e) {
    secret = crypto.randomBytes(32);
    try { fs.mkdirSync(dataDir, { recursive: true }); fs.writeFileSync(p, secret, { mode: 0o600 }); } catch (_e2) { /* best effort */ }
  }
  cache.set(key, secret);
  return secret;
}

/** Encrypt + store a user's Drive refresh token at <dir>/drive-token.enc. */
function saveRefreshToken(dataDir, dir, rt) {
  const iv = crypto.randomBytes(12);
  const cph = crypto.createCipheriv('aes-256-gcm', loadSecret(dataDir), iv);
  const ct = Buffer.concat([cph.update(String(rt), 'utf8'), cph.final()]);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'drive-token.enc'), Buffer.concat([iv, cph.getAuthTag(), ct]).toString('base64'), { mode: 0o600 });
}

/** Read + decrypt a user's Drive refresh token, or null if absent/unreadable. */
function readRefreshToken(dataDir, dir) {
  try {
    const raw = Buffer.from(fs.readFileSync(path.join(dir, 'drive-token.enc'), 'utf8'), 'base64');
    const dec = crypto.createDecipheriv('aes-256-gcm', loadSecret(dataDir), raw.subarray(0, 12));
    dec.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([dec.update(raw.subarray(28)), dec.final()]).toString('utf8');
  } catch (_e) { return null; }
}

// Test-only: forget the cached secret (so a test can point at a fresh dir).
function _resetCache() { cache.clear(); }

module.exports = { loadSecret, saveRefreshToken, readRefreshToken, _resetCache };
