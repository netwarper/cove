'use strict';

/*
 * Multi-user registry — for server deployments where more than one person has
 * their own, separate vault.
 *
 * Each user gets a private subdirectory `<baseDir>/users/<id>/` holding their
 * own `vault.json` (a DEK wrapped by THEIR passphrase) and all their encrypted
 * notes. Because every vault has its own random DEK, users are cryptographically
 * isolated: while a session for one user is unlocked, only that user's DEK is in
 * memory, and no key can decrypt another user's files. The server can't read a
 * user's data without that user's live session.
 *
 * `users.json` (next to the per-user dirs) is a small, non-secret index:
 * username → opaque id, admin flag, timestamps, and any invite tokens. It never
 * holds passphrases, keys or note content — only the vaults do, and those are
 * encrypted at rest.
 *
 * The first user created is always the admin (bootstrap). Who may create more
 * users afterwards is the server's registration policy (closed / invite / open).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// 2–32 chars, starts with a letter or digit, then letters/digits/._-.
const USERNAME_RE = /^[a-z0-9][a-z0-9_.-]{1,31}$/;

function normUser(u) { return String(u || '').trim().toLowerCase(); }
function validUsername(u) { return USERNAME_RE.test(normUser(u)); }

function registryPath(baseDir) { return path.join(baseDir, 'users.json'); }
function usersRoot(baseDir) { return path.join(baseDir, 'users'); }
function userDir(baseDir, user) { return path.join(usersRoot(baseDir), user.id); }

function readRegistry(baseDir) {
  try {
    const r = JSON.parse(fs.readFileSync(registryPath(baseDir), 'utf8'));
    if (r && Array.isArray(r.users)) { if (!Array.isArray(r.invites)) r.invites = []; return r; }
  } catch (_e) { /* missing/broken → empty */ }
  return { users: [], invites: [] };
}

function writeRegistry(baseDir, reg) {
  fs.mkdirSync(baseDir, { recursive: true });
  const p = registryPath(baseDir);
  const tmp = p + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(reg, null, 2));
  fs.renameSync(tmp, p);
  return reg;
}

function countUsers(baseDir) { return readRegistry(baseDir).users.length; }

function findUser(baseDir, username) {
  const n = normUser(username);
  return readRegistry(baseDir).users.find((u) => u.username === n) || null;
}

// Public, non-sensitive view of the roster (for an admin UI).
function listUsers(baseDir) {
  return readRegistry(baseDir).users.map((u) => ({
    id: u.id, username: u.username, admin: !!u.admin, disabled: !!u.disabled, createdAt: u.createdAt,
  }));
}

/**
 * Register a user record and create their (empty) data directory. Does NOT
 * create the encrypted vault — the caller initializes crypto with the user's
 * passphrase into `userDir(baseDir, user)`. The first user is forced admin.
 */
function createUser(baseDir, username, opts) {
  opts = opts || {};
  const n = normUser(username);
  if (!validUsername(n)) throw Object.assign(new Error('username must be 2–32 characters: letters, digits, dot, dash or underscore'), { status: 400 });
  const reg = readRegistry(baseDir);
  if (reg.users.some((u) => u.username === n)) throw Object.assign(new Error('that username is already taken'), { status: 409 });
  const first = reg.users.length === 0;
  const user = {
    id: crypto.randomBytes(12).toString('hex'),
    username: n,
    admin: first || !!opts.admin,
    disabled: false,
    createdAt: new Date().toISOString(),
  };
  reg.users.push(user);
  writeRegistry(baseDir, reg);
  fs.mkdirSync(userDir(baseDir, user), { recursive: true });
  return user;
}

function setDisabled(baseDir, username, disabled) {
  const reg = readRegistry(baseDir);
  const u = reg.users.find((x) => x.username === normUser(username));
  if (!u) return null;
  u.disabled = !!disabled;
  writeRegistry(baseDir, reg);
  return { id: u.id, username: u.username, admin: !!u.admin, disabled: !!u.disabled, createdAt: u.createdAt };
}

/**
 * Remove a user from the registry. By default the encrypted data directory is
 * left on disk (still unreadable without the user's secret); pass {purge:true}
 * to delete it too. Refuses to remove the last remaining admin.
 */
function removeUser(baseDir, username, opts) {
  opts = opts || {};
  const reg = readRegistry(baseDir);
  const idx = reg.users.findIndex((x) => x.username === normUser(username));
  if (idx < 0) return false;
  const u = reg.users[idx];
  if (u.admin && reg.users.filter((x) => x.admin && !x.disabled).length <= 1) {
    throw Object.assign(new Error('cannot remove the only admin'), { status: 409 });
  }
  reg.users.splice(idx, 1);
  writeRegistry(baseDir, reg);
  if (opts.purge) { try { fs.rmSync(userDir(baseDir, u), { recursive: true, force: true }); } catch (_e) { /* best effort */ } }
  return true;
}

// ---- invite tokens (for REGISTRATION=invite) --------------------------
// High-entropy bearer tokens an admin mints so a specific new person can
// self-register once. Stored in the registry with an optional expiry.
function createInvite(baseDir, createdBy, ttlHours) {
  const reg = readRegistry(baseDir);
  const inv = {
    code: crypto.randomBytes(18).toString('base64url'),
    createdBy: createdBy || null,
    createdAt: new Date().toISOString(),
    expires: ttlHours ? Date.now() + Math.round(ttlHours * 3600 * 1000) : 0,
    usedBy: null,
  };
  reg.invites.push(inv);
  writeRegistry(baseDir, reg);
  return inv;
}

/** Is this invite code currently valid (exists, unused, unexpired)? */
function inviteValid(baseDir, code) {
  if (!code) return false;
  const inv = readRegistry(baseDir).invites.find((i) => i.code === String(code));
  return !!(inv && !inv.usedBy && (!inv.expires || inv.expires > Date.now()));
}

/** Mark an invite as consumed by a username. Returns true if it was burned. */
function markInviteUsed(baseDir, code, username) {
  const reg = readRegistry(baseDir);
  const inv = reg.invites.find((i) => i.code === String(code));
  if (!inv || inv.usedBy) return false;
  inv.usedBy = normUser(username);
  inv.usedAt = new Date().toISOString();
  writeRegistry(baseDir, reg);
  return true;
}

function listInvites(baseDir) {
  const now = Date.now();
  return readRegistry(baseDir).invites.map((i) => ({
    code: i.code, createdBy: i.createdBy, createdAt: i.createdAt,
    expires: i.expires, usedBy: i.usedBy || null,
    status: i.usedBy ? 'used' : (i.expires && i.expires <= now ? 'expired' : 'active'),
  }));
}

function revokeInvite(baseDir, code) {
  const reg = readRegistry(baseDir);
  const n = reg.invites.length;
  reg.invites = reg.invites.filter((i) => i.code !== String(code));
  if (reg.invites.length === n) return false;
  writeRegistry(baseDir, reg);
  return true;
}

module.exports = {
  USERNAME_RE, normUser, validUsername,
  registryPath, usersRoot, userDir,
  readRegistry, writeRegistry, countUsers,
  findUser, listUsers, createUser, setDisabled, removeUser,
  createInvite, inviteValid, markInviteUsed, listInvites, revokeInvite,
};
