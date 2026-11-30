'use strict';
/*
 * Multi-user server mode — integration tests. Boots the real server.js as a
 * child process (MULTIUSER=1) on a loopback port and drives it over HTTP to
 * verify registration policy, per-account vault isolation, admin gating, and
 * the refuse-to-start guard for insecure network exposure.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { harness } = require('./helpers');

const t = harness('multiuser');
const SERVER = path.join(__dirname, '..', 'server.js');

function freePort() { return 30000 + Math.floor(Math.random() * 20000); }

// Minimal cookie-aware HTTP client bound to one base URL.
function makeClient(port) {
  let cookie = null; let csrf = null;
  function req(method, pathname, body) {
    return new Promise((resolve, reject) => {
      const data = body != null ? Buffer.from(JSON.stringify(body)) : null;
      const headers = { 'Content-Type': 'application/json' };
      if (cookie) headers.Cookie = cookie;
      if (csrf && method !== 'GET') headers['x-csrf-token'] = csrf;
      if (data) headers['Content-Length'] = data.length;
      const r = http.request({ host: '127.0.0.1', port, method, path: pathname, headers }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const sc = res.headers['set-cookie'];
          if (sc) { const m = /mn_session=([^;]*)/.exec(sc[0]); if (m) cookie = 'mn_session=' + m[1]; }
          let json = null; try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (_e) {}
          if (json && json.csrf) csrf = json.csrf;
          resolve({ status: res.statusCode, json });
        });
      });
      r.on('error', reject);
      if (data) r.write(data);
      r.end();
    });
  }
  return { req, setCsrf: (v) => { csrf = v; }, clearCookie: () => { cookie = null; csrf = null; } };
}

function waitHealthy(port, tries) {
  return new Promise((resolve) => {
    let n = 0;
    const tick = () => {
      const r = http.get({ host: '127.0.0.1', port, path: '/api/health', timeout: 800 }, (res) => { res.resume(); resolve(true); });
      r.on('error', () => { if (++n >= (tries || 50)) return resolve(false); setTimeout(tick, 150); });
      r.on('timeout', () => { r.destroy(); if (++n >= (tries || 50)) return resolve(false); setTimeout(tick, 150); });
    };
    tick();
  });
}

function startServer(env) {
  const child = spawn(process.execPath, [SERVER], { env: Object.assign({}, process.env, env), stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  return { child, getOut: () => out };
}

(async () => {
  const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'mn-mu-'));
  const port = freePort();
  const srv = startServer({ DATA_DIR: DATA, PORT: String(port), HOST: '127.0.0.1', MULTIUSER: '1', REGISTRATION: 'invite', VIEWER_AUTOWRITE: '0' });
  const up = await waitHealthy(port);

  try {
    t.ok(up, 'multi-user server boots on loopback');
    if (!up) return;

    // health advertises multi-user and "not initialized" until the first account
    const alice = makeClient(port);
    let r = await alice.req('GET', '/api/health');
    t.eq(r.json.multiuser, true, 'health reports multi-user mode');
    t.eq(r.json.initialized, false, 'no accounts yet → not initialized');

    // first registration bootstraps the admin (no invite needed)
    r = await alice.req('POST', '/api/register', { username: 'alice', passphrase: 'correct horse battery' });
    t.eq(r.status, 200, 'first user registers without an invite');
    t.eq(r.json.admin, true, 'first user is the admin');
    t.ok(r.json.recoveryKey && r.json.recoveryKey.length > 0, 'registration returns a recovery key');

    // alice creates a workspace + note (her private vault)
    r = await alice.req('POST', '/api/workspaces', { name: 'Alice Secret Project' });
    t.eq(r.status, 200, 'admin can create a workspace');
    const aliceWs = r.json.id;
    await alice.req('POST', '/api/workspaces/' + aliceWs + '/notes/new', { title: 'Alice note' });

    // second user cannot self-register without an invite (REGISTRATION=invite)
    const bob = makeClient(port);
    r = await bob.req('POST', '/api/register', { username: 'bob', passphrase: 'bob passphrase x' });
    t.eq(r.status, 403, 'second user is refused without an invite');

    // admin mints an invite; bob registers with it
    r = await alice.req('POST', '/api/admin/invites', { ttlHours: 24 });
    t.eq(r.status, 200, 'admin mints an invite');
    const invite = r.json.invite.code;
    r = await bob.req('POST', '/api/register', { username: 'bob', passphrase: 'bob passphrase x', invite });
    t.eq(r.status, 200, 'invited user registers');
    t.eq(r.json.admin, false, 'second user is not an admin');

    // ISOLATION: bob sees his own (empty) workspace list, never alice's
    r = await bob.req('GET', '/api/workspaces');
    t.eq(r.status, 200, 'bob can list his workspaces');
    const bobSeesAlice = (r.json.workspaces || r.json || []).some((w) => w.id === aliceWs || /Alice/.test(w.name || ''));
    t.eq(bobSeesAlice, false, 'bob cannot see alice’s workspace (vault isolation)');

    // invite is single-use
    const carol = makeClient(port);
    r = await carol.req('POST', '/api/register', { username: 'carol', passphrase: 'carol passphrase', invite });
    t.eq(r.status, 403, 'a used invite cannot be reused');

    // admin gating: bob (non-admin) is refused admin routes
    r = await bob.req('GET', '/api/admin/users');
    t.eq(r.status, 403, 'non-admin is refused admin routes');

    // admin can list users
    r = await alice.req('GET', '/api/admin/users');
    t.eq(r.status, 200, 'admin lists users');
    t.eq(r.json.users.length, 2, 'roster shows both accounts');

    // wrong passphrase is rejected; username enumeration is avoided
    const probe = makeClient(port);
    r = await probe.req('POST', '/api/login', { username: 'alice', passphrase: 'wrong' });
    t.eq(r.status, 401, 'wrong passphrase is rejected');
    r = await probe.req('POST', '/api/login', { username: 'nope', passphrase: 'wrong' });
    t.eq(r.status, 401, 'unknown username also returns 401 (no enumeration)');

    // alice can log back in with username + passphrase and see her workspace
    const alice2 = makeClient(port);
    r = await alice2.req('POST', '/api/login', { username: 'alice', passphrase: 'correct horse battery' });
    t.eq(r.status, 200, 'alice logs in with username + passphrase');
    r = await alice2.req('GET', '/api/workspaces');
    const aliceSeesOwn = (r.json.workspaces || r.json || []).some((w) => w.id === aliceWs);
    t.eq(aliceSeesOwn, true, 'alice still sees her own workspace after re-login');

    // admin can't disable their own account
    r = await alice2.req('POST', '/api/admin/users/alice/disable', { disabled: true });
    t.eq(r.status, 409, 'admin cannot disable their own account');

    // disabling a user immediately revokes their live session
    r = await bob.req('GET', '/api/workspaces');
    t.eq(r.status, 200, 'bob’s session is valid before being disabled');
    r = await alice2.req('POST', '/api/admin/users/bob/disable', { disabled: true });
    t.eq(r.status, 200, 'admin disables bob');
    r = await bob.req('GET', '/api/workspaces');
    t.eq(r.status, 401, 'bob’s existing session is revoked the moment he is disabled');
    r = await bob.req('POST', '/api/login', { username: 'bob', passphrase: 'bob passphrase x' });
    t.eq(r.status, 401, 'a disabled user cannot log back in');

    // per-IP throttle: spraying many usernames from one IP trips a 429 even
    // though each (ip,username) bucket stays under its own limit
    let sawIpBlock = false;
    for (let i = 0; i < 26 && !sawIpBlock; i++) {
      const probe = makeClient(port);
      const rr = await probe.req('POST', '/api/login', { username: 'spray' + i, passphrase: 'nope' });
      if (rr.status === 429) sawIpBlock = true;
    }
    t.ok(sawIpBlock, 'username-spray from one IP is capped by the per-IP throttle');
  } finally {
    srv.child.kill('SIGKILL');
    fs.rmSync(DATA, { recursive: true, force: true });
  }

  // ---- insecure-exposure guard: refuses to bind non-loopback over plain HTTP ----
  await new Promise((resolve) => {
    const DATA2 = fs.mkdtempSync(path.join(os.tmpdir(), 'mn-mu2-'));
    const guard = startServer({ DATA_DIR: DATA2, PORT: String(freePort()), HOST: '0.0.0.0' });
    guard.child.on('exit', (code) => {
      t.eq(code, 1, 'refuses to start when exposed on the network without TLS');
      t.ok(/plain HTTP|unencrypted|TLS/i.test(guard.getOut()), 'explains why it refused');
      fs.rmSync(DATA2, { recursive: true, force: true });
      resolve();
    });
  });

  // ...but ALLOW_INSECURE lets the operator override the guard
  await new Promise((resolve) => {
    const DATA3 = fs.mkdtempSync(path.join(os.tmpdir(), 'mn-mu3-'));
    const p3 = freePort();
    const ins = startServer({ DATA_DIR: DATA3, PORT: String(p3), HOST: '0.0.0.0', ALLOW_INSECURE: '1', VIEWER_AUTOWRITE: '0' });
    waitHealthy(p3, 40).then((ok) => {
      t.ok(ok, 'ALLOW_INSECURE overrides the guard and the server starts');
      ins.child.kill('SIGKILL');
      fs.rmSync(DATA3, { recursive: true, force: true });
      resolve();
    });
  });

  return t.done();
})();
