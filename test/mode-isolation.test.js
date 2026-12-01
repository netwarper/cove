'use strict';
/*
 * Guarantee that zero-knowledge (E2E) mode is strictly opt-in and changes
 * nothing for existing installs: a default server exposes the normal flow and
 * NO /api/e2e surface; an E2E server exposes /api/e2e and disables the legacy
 * setup. (The full default behavior is covered by functional/security/etc.;
 * this pins the boundary.)
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { harness } = require('./helpers');

const t = harness('mode-isolation');
const SERVER = path.join(__dirname, '..', 'server.js');
function freePort() { return 36000 + Math.floor(Math.random() * 20000); }
function post(port, p, body) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body || {}));
    const r = http.request({ host: '127.0.0.1', port, method: 'POST', path: p, headers: { 'Content-Type': 'application/json', 'Content-Length': data.length } }, (res) => { const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => { let j = null; try { j = JSON.parse(Buffer.concat(c).toString()); } catch (_e) {} resolve({ status: res.statusCode, json: j }); }); });
    r.on('error', reject); r.write(data); r.end();
  });
}
function getJSON(port, p) { return new Promise((resolve, reject) => { const r = http.get({ host: '127.0.0.1', port, path: p, timeout: 800 }, (res) => { const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => { let j = null; try { j = JSON.parse(Buffer.concat(c).toString()); } catch (_e) {} resolve({ status: res.statusCode, json: j }); }); }); r.on('error', reject); r.on('timeout', () => { r.destroy(); reject(new Error('timeout')); }); }); }
function waitHealthy(port) { return new Promise((resolve) => { let n = 0; const tick = () => { const r = http.get({ host: '127.0.0.1', port, path: '/api/health', timeout: 800 }, (res) => { res.resume(); resolve(true); }); r.on('error', () => { if (++n >= 50) return resolve(false); setTimeout(tick, 150); }); r.on('timeout', () => { r.destroy(); if (++n >= 50) return resolve(false); setTimeout(tick, 150); }); }; tick(); }); }
function boot(env) { const c = spawn(process.execPath, [SERVER], { env: Object.assign({}, process.env, env), stdio: ['ignore', 'ignore', 'ignore'] }); return c; }

(async () => {
  // --- default (server-side crypto) server: normal flow, no E2E surface ---
  const d1 = fs.mkdtempSync(path.join(os.tmpdir(), 'mn-def-'));
  const p1 = freePort();
  const s1 = boot({ DATA_DIR: d1, PORT: String(p1), HOST: '127.0.0.1', VIEWER_AUTOWRITE: '0' });
  const up1 = await waitHealthy(p1);
  try {
    t.ok(up1, 'default server boots');
    const h = await getJSON(p1, '/api/health');
    t.ok(!h.json.e2e, 'default health does NOT report e2e');
    t.ok(!h.json.multiuser, 'default health is not multi-user');
    const reg = await post(p1, '/api/e2e/register', { username: 'x', vault: {}, authHash: 'y' });
    t.ok(reg.status !== 200 && !(reg.json && reg.json.ok), 'default server does NOT run E2E registration (no e2e route)');
    t.eq(reg.status, 401, 'an /api/e2e call on a default server is just an unknown auth-gated route (401)');
    const setup = await post(p1, '/api/setup', { passphrase: 'correct horse battery' });
    t.eq(setup.status, 200, 'default server’s normal first-run setup still works');
  } finally { s1.kill('SIGKILL'); fs.rmSync(d1, { recursive: true, force: true }); }

  // --- E2E server: e2e surface present, legacy setup disabled ---
  const d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'mn-e2e-'));
  const p2 = freePort();
  const s2 = boot({ DATA_DIR: d2, PORT: String(p2), HOST: '127.0.0.1', E2E: '1', REGISTRATION: 'open', VIEWER_AUTOWRITE: '0' });
  const up2 = await waitHealthy(p2);
  try {
    t.ok(up2, 'E2E server boots');
    const h = await getJSON(p2, '/api/health');
    t.eq(h.json.e2e, true, 'E2E health reports e2e:true');
    const setup = await post(p2, '/api/setup', { passphrase: 'correct horse battery' });
    t.ok(setup.status !== 200 && !(setup.json && setup.json.ok), 'E2E server does NOT run the legacy first-run setup');
    t.eq(setup.status, 401, 'the legacy /api/setup is not routed in E2E mode (auth-gated 401)');
    const legacyLogin = await post(p2, '/api/login', { passphrase: 'x' });
    t.eq(legacyLogin.status, 401, 'E2E server does not serve the legacy /api/login (unauthorized, not a vault unlock)');
    // and the E2E app shell is served at /
    const shell = await new Promise((resolve) => { http.get({ host: '127.0.0.1', port: p2, path: '/' }, (res) => { const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => resolve(Buffer.concat(c).toString())); }); });
    t.ok(/Cove — private/.test(shell), 'E2E mode serves the zero-knowledge client shell at /');
  } finally { s2.kill('SIGKILL'); fs.rmSync(d2, { recursive: true, force: true }); }

  return t.done();
})();
