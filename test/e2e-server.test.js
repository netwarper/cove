'use strict';
/*
 * Zero-knowledge mode (E2E=1) — integration. Boots the real server and drives
 * the whole flow using public/js/e2e-crypto as the "browser": register, store
 * encrypted blobs, log in from a fresh client and decrypt, isolation, wrong
 * passphrase, optimistic concurrency, CSRF, passphrase change — and proves the
 * server's on-disk files contain only ciphertext.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const E2E = require('../public/js/e2e-crypto');
const { harness } = require('./helpers');

const t = harness('e2e-server');
const SERVER = path.join(__dirname, '..', 'server.js');
const PLAINTEXT = 'TOP-SECRET-MARKER-9f3a'; // must never appear on the server's disk

function freePort() { return 31000 + Math.floor(Math.random() * 20000); }

function makeClient(port) {
  let cookie = null, csrf = null;
  function req(method, pathname, body, opts) {
    opts = opts || {};
    return new Promise((resolve, reject) => {
      const data = body != null ? Buffer.from(JSON.stringify(body)) : null;
      const headers = { 'Content-Type': 'application/json' };
      if (cookie) headers.Cookie = cookie;
      if (csrf && method !== 'GET' && !opts.noCsrf) headers['x-csrf-token'] = csrf;
      if (data) headers['Content-Length'] = data.length;
      const r = http.request({ host: '127.0.0.1', port, method, path: pathname, headers }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const sc = res.headers['set-cookie'];
          if (sc) { const mm = /mn_session=([^;]*)/.exec(sc[0]); if (mm) cookie = 'mn_session=' + mm[1]; }
          let json = null; try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (_e) {}
          if (json && json.csrf) csrf = json.csrf;
          resolve({ status: res.statusCode, json });
        });
      });
      r.on('error', reject); if (data) r.write(data); r.end();
    });
  }
  return { req };
}
function waitHealthy(port) {
  return new Promise((resolve) => {
    let n = 0;
    const tick = () => {
      const r = http.get({ host: '127.0.0.1', port, path: '/api/health', timeout: 800 }, (res) => { res.resume(); resolve(true); });
      r.on('error', () => { if (++n >= 50) return resolve(false); setTimeout(tick, 150); });
      r.on('timeout', () => { r.destroy(); if (++n >= 50) return resolve(false); setTimeout(tick, 150); });
    };
    tick();
  });
}
function walk(dir, acc) { for (const n of fs.readdirSync(dir)) { const p = path.join(dir, n); const st = fs.statSync(p); if (st.isDirectory()) walk(p, acc); else acc.push(p); } return acc; }

(async () => {
  const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'mn-e2e-'));
  const port = freePort();
  const child = spawn(process.execPath, [SERVER], { env: Object.assign({}, process.env, { DATA_DIR: DATA, PORT: String(port), HOST: '127.0.0.1', E2E: '1', REGISTRATION: 'invite', VIEWER_AUTOWRITE: '0' }), stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; child.stdout.on('data', (d) => { log += d; }); child.stderr.on('data', (d) => { log += d; });
  const up = await waitHealthy(port);

  try {
    t.ok(up, 'zero-knowledge server boots');
    if (!up) { console.log(log); return; }

    const PASS = 'alice correct horse battery';
    const alice = makeClient(port);

    let r = await alice.req('GET', '/api/health');
    t.eq(r.json.e2e, true, 'health reports zero-knowledge mode');

    // Browser-side: build the vault, register sending ONLY the descriptor + authHash.
    const made = await E2E.createVault(PASS);
    r = await alice.req('POST', '/api/e2e/register', { username: 'alice', vault: made.vault, authHash: made.authHash, recoveryAuthHash: made.recoveryAuthHash });
    t.eq(r.status, 200, 'first user registers');
    t.eq(r.json.admin, true, 'first user is admin');

    // Store encrypted blobs (client encrypts; server sees ciphertext only).
    const idxBlob = await E2E.encryptJSON(made.dek, { workspaces: ['w1'] });
    const noteBlob = await E2E.encryptJSON(made.dek, { title: 'Launch plan', body: PLAINTEXT });
    r = await alice.req('PUT', '/api/e2e/blob/index', idxBlob);
    t.eq(r.json.version, 1, 'first blob write is version 1');
    r = await alice.req('PUT', '/api/e2e/blob/note-1', noteBlob);
    t.eq(r.status, 200, 'note blob stored');

    r = await alice.req('GET', '/api/e2e/manifest');
    const ids = (r.json.blobs || []).map((b) => b.id).sort();
    t.eq(ids.join(','), 'index,note-1', 'manifest lists both blobs');

    // read back + decrypt locally
    r = await alice.req('GET', '/api/e2e/blob/note-1');
    const dec = await E2E.decryptJSON(made.dek, r.json);
    t.eq(dec.body, PLAINTEXT, 'the stored blob decrypts to the original plaintext (client-side)');

    // *** zero-knowledge proof: nothing plaintext on the server's disk ***
    const files = walk(DATA, []);
    const all = files.map((f) => fs.readFileSync(f, 'utf8')).join('\n');
    t.ok(all.indexOf(PLAINTEXT) < 0, 'the plaintext note body never appears in ANY server file');
    t.ok(all.indexOf('Launch plan') < 0, 'the plaintext title never appears on disk');
    t.ok(all.indexOf(made.authHash) < 0, 'authHash is not stored verbatim on disk');
    t.ok(files.some((f) => /zk-vault\.json$/.test(f)), 'the vault descriptor is stored');
    t.ok(files.some((f) => /blobs[/\\]note-1\.json$/.test(f)), 'the ciphertext blob is on disk');

    // CSRF: a write without the token is refused
    r = await alice.req('PUT', '/api/e2e/blob/index', idxBlob, { noCsrf: true });
    t.eq(r.status, 403, 'a blob write without a CSRF token is refused');

    // optimistic concurrency: stale ifVersion → 409
    r = await alice.req('PUT', '/api/e2e/blob/index', Object.assign({ ifVersion: 0 }, idxBlob));
    t.eq(r.status, 409, 'stale ifVersion is a 409');

    // invalid blob id → 400
    r = await alice.req('PUT', '/api/e2e/blob/' + encodeURIComponent('bad id!'), idxBlob);
    t.eq(r.status, 400, 'an invalid blob id is rejected');

    await alice.req('POST', '/api/logout');

    // Fresh device: prelogin → derive authHash → login → unlock → read
    const alice2 = makeClient(port);
    r = await alice2.req('POST', '/api/e2e/prelogin', { username: 'alice' });
    const authHash = await E2E.deriveAuthHash(PASS, r.json.kdf);
    r = await alice2.req('POST', '/api/e2e/login', { username: 'alice', authHash });
    t.eq(r.status, 200, 'fresh device logs in with username + derived authHash');
    const dek2 = (await E2E.unlock(r.json.vault, PASS)).dek;
    r = await alice2.req('GET', '/api/e2e/blob/note-1');
    t.eq((await E2E.decryptJSON(dek2, r.json)).body, PLAINTEXT, 'a fresh device decrypts the note after logging in');

    // wrong passphrase → wrong authHash → 401, and prelogin doesn't reveal existence
    const bad = makeClient(port);
    r = await bad.req('POST', '/api/e2e/prelogin', { username: 'alice' });
    const badAuth = await E2E.deriveAuthHash('the wrong passphrase', r.json.kdf);
    r = await bad.req('POST', '/api/e2e/login', { username: 'alice', authHash: badAuth });
    t.eq(r.status, 401, 'a wrong passphrase cannot log in');
    r = await bad.req('POST', '/api/e2e/prelogin', { username: 'ghost-user' });
    t.ok(r.json.kdf && r.json.kdf.salt, 'prelogin returns a (fake) salt for an unknown user — no enumeration');

    // invited second user is isolated from alice's blobs
    r = await alice2.req('POST', '/api/admin/invites', { ttlHours: 24 });
    const invite = r.json.invite.code;
    const bob = makeClient(port);
    const bobVault = await E2E.createVault('bob passphrase xyz');
    r = await bob.req('POST', '/api/e2e/register', { username: 'bob', vault: bobVault.vault, authHash: bobVault.authHash, invite });
    t.eq(r.status, 200, 'invited user registers');
    r = await bob.req('GET', '/api/e2e/manifest');
    t.eq((r.json.blobs || []).length, 0, 'bob starts with an empty, separate blob store');
    r = await bob.req('GET', '/api/e2e/blob/note-1');
    t.eq(r.status, 404, 'bob cannot read alice’s blob by id (vault isolation)');

    // passphrase change: re-wrap locally, push new descriptor; old pass fails, data intact
    const NEWPASS = 'alice brand new passphrase';
    const changed = await E2E.changePassphrase(made.vault, PASS, NEWPASS);
    r = await alice2.req('POST', '/api/e2e/passphrase', { vault: changed.vault, authHash: changed.authHash });
    t.eq(r.status, 200, 'passphrase change accepted');
    const fresh = makeClient(port);
    r = await fresh.req('POST', '/api/e2e/prelogin', { username: 'alice' });
    const oldAuth = await E2E.deriveAuthHash(PASS, r.json.kdf);
    r = await fresh.req('POST', '/api/e2e/login', { username: 'alice', authHash: oldAuth });
    t.eq(r.status, 401, 'the old passphrase no longer logs in after a change');
    r = await fresh.req('POST', '/api/e2e/prelogin', { username: 'alice' });
    const newAuth = await E2E.deriveAuthHash(NEWPASS, r.json.kdf);
    r = await fresh.req('POST', '/api/e2e/login', { username: 'alice', authHash: newAuth });
    t.eq(r.status, 200, 'the new passphrase logs in');
    const dek3 = (await E2E.unlock(r.json.vault, NEWPASS)).dek;
    r = await fresh.req('GET', '/api/e2e/blob/note-1');
    t.eq((await E2E.decryptJSON(dek3, r.json)).body, PLAINTEXT, 'data still decrypts after the passphrase change (DEK preserved)');

    // forgot-passphrase recovery: the descriptor is gated by the recovery key,
    // re-wraps under a brand-new passphrase, and the data survives.
    const rc = makeClient(port);
    r = await rc.req('POST', '/api/e2e/recover/begin', { username: 'alice', recoveryAuthHash: 'not-the-recovery-hash' });
    t.eq(r.status, 401, 'recovery is refused without the right recovery credential');
    r = await rc.req('POST', '/api/e2e/recover/begin', { username: 'alice', recoveryAuthHash: made.recoveryAuthHash });
    t.eq(r.status, 200, 'the recovery credential releases the vault descriptor');
    const RECPASS = 'alice recovered passphrase';
    const rewrapped = await E2E.recoverAndRewrap(r.json.vault, made.recoveryKey, RECPASS);
    r = await rc.req('POST', '/api/e2e/recover/commit', { username: 'alice', recoveryAuthHash: made.recoveryAuthHash, vault: rewrapped.vault, authHash: rewrapped.authHash });
    t.eq(r.status, 200, 'recovery commit succeeds and signs in');
    // the recovered passphrase now logs in from a clean client, and data decrypts
    const after = makeClient(port);
    r = await after.req('POST', '/api/e2e/prelogin', { username: 'alice' });
    r = await after.req('POST', '/api/e2e/login', { username: 'alice', authHash: await E2E.deriveAuthHash(RECPASS, r.json.kdf) });
    t.eq(r.status, 200, 'the recovered passphrase logs in');
    const dek4 = (await E2E.unlock(r.json.vault, RECPASS)).dek;
    r = await after.req('GET', '/api/e2e/blob/note-1');
    t.eq((await E2E.decryptJSON(dek4, r.json)).body, PLAINTEXT, 'notes decrypt after a passphrase recovery (DEK preserved)');
  } catch (ex) {
    t.ok(false, 'unexpected exception: ' + ex.stack + '\n--- server log ---\n' + log);
  } finally {
    child.kill('SIGKILL');
    fs.rmSync(DATA, { recursive: true, force: true });
  }
  return t.done();
})();
