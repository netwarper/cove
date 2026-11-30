'use strict';
/* Multi-user registry (lib/users) tests. */
const fs = require('fs');
const os = require('os');
const path = require('path');
const users = require('../lib/users');
const { harness } = require('./helpers');

const t = harness('users');
const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'mn-users-'));

try {
  // username validation
  t.eq(users.validUsername('alice'), true, 'simple name is valid');
  t.eq(users.validUsername('a.b_c-1'), true, 'dots/dashes/underscores allowed');
  t.eq(users.validUsername('A'), false, 'single char too short');
  t.eq(users.validUsername('.hidden'), false, 'must start alphanumeric');
  t.eq(users.validUsername('has space'), false, 'spaces rejected');
  t.eq(users.validUsername('x'.repeat(33)), false, 'over 32 chars rejected');
  t.eq(users.normUser('  Alice  '), 'alice', 'normalizes case + trims');

  // empty registry
  t.eq(users.countUsers(BASE), 0, 'fresh base has no users');
  t.eq(users.findUser(BASE, 'alice'), null, 'unknown user not found');

  // first user is admin (bootstrap)
  const alice = users.createUser(BASE, 'Alice');
  t.eq(alice.username, 'alice', 'username stored lowercased');
  t.eq(alice.admin, true, 'first user is admin');
  t.ok(/^[0-9a-f]{24}$/.test(alice.id), 'opaque hex id assigned');
  t.eq(fs.existsSync(users.userDir(BASE, alice)), true, 'per-user data dir created');
  t.ok(alice.id !== users.normUser('alice'), 'id is not derived from the username');

  // second user is NOT admin by default
  const bob = users.createUser(BASE, 'bob');
  t.eq(bob.admin, false, 'later users are not admin by default');
  t.ok(users.userDir(BASE, alice) !== users.userDir(BASE, bob), 'users get distinct directories');

  // duplicates + invalid rejected
  t.ok((() => { try { users.createUser(BASE, 'ALICE'); return false; } catch (e) { return e.status === 409; } })(), 'duplicate username (any case) refused');
  t.ok((() => { try { users.createUser(BASE, 'no good'); return false; } catch (e) { return e.status === 400; } })(), 'invalid username refused');

  // lookup + roster
  t.eq(users.findUser(BASE, 'Bob').id, bob.id, 'case-insensitive lookup');
  const roster = users.listUsers(BASE);
  t.eq(roster.length, 2, 'roster lists both users');
  t.ok(roster.every((u) => !('key' in u) && !('vault' in u)), 'roster carries no secrets');

  // disable
  const d = users.setDisabled(BASE, 'bob', true);
  t.eq(d.disabled, true, 'user can be disabled');
  t.eq(users.findUser(BASE, 'bob').disabled, true, 'disabled flag persists');

  // cannot remove the only admin
  t.ok((() => { try { users.removeUser(BASE, 'alice'); return false; } catch (e) { return e.status === 409; } })(), 'refuses to remove the only admin');

  // promote bob to admin, then alice is removable; data dir kept unless purged
  (function promote() { const reg = users.readRegistry(BASE); reg.users.find((u) => u.username === 'bob').admin = true; reg.users.find((u) => u.username === 'bob').disabled = false; users.writeRegistry(BASE, reg); })();
  const aliceDir = users.userDir(BASE, alice);
  fs.writeFileSync(path.join(aliceDir, 'vault.json'), '{}');
  t.eq(users.removeUser(BASE, 'alice'), true, 'removes a user when another admin exists');
  t.eq(users.findUser(BASE, 'alice'), null, 'removed user is gone from the registry');
  t.eq(fs.existsSync(aliceDir), true, 'encrypted dir is kept by default (no purge)');
  // re-add + purge
  const al2 = users.createUser(BASE, 'alice2');
  const al2Dir = users.userDir(BASE, al2);
  t.eq(users.removeUser(BASE, 'alice2', { purge: true }), true, 'purge removal returns true');
  t.eq(fs.existsSync(al2Dir), false, 'purge deletes the data dir');

  // invites
  const inv = users.createInvite(BASE, 'bob', 24);
  t.ok(inv.code && inv.code.length >= 20, 'invite has a high-entropy code');
  t.eq(users.inviteValid(BASE, inv.code), true, 'fresh invite is valid');
  t.eq(users.inviteValid(BASE, 'nope'), false, 'unknown code is invalid');
  t.eq(users.markInviteUsed(BASE, inv.code, 'carol'), true, 'invite can be consumed');
  t.eq(users.inviteValid(BASE, inv.code), false, 'a used invite is no longer valid');
  t.eq(users.markInviteUsed(BASE, inv.code, 'dave'), false, 'a used invite cannot be reused');
  // expired invite
  const exp = users.createInvite(BASE, 'bob', 24);
  (function expire() { const reg = users.readRegistry(BASE); reg.invites.find((i) => i.code === exp.code).expires = Date.now() - 1000; users.writeRegistry(BASE, reg); })();
  t.eq(users.inviteValid(BASE, exp.code), false, 'expired invite is invalid');
  t.eq(users.listInvites(BASE).find((i) => i.code === exp.code).status, 'expired', 'listInvites reports expired status');
  t.eq(users.revokeInvite(BASE, exp.code), true, 'invite can be revoked');
} catch (ex) {
  t.ok(false, 'unexpected exception: ' + ex.stack);
} finally {
  fs.rmSync(BASE, { recursive: true, force: true });
  t.done();
}
