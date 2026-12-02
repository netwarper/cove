'use strict';
/*
 * Zero-knowledge mode with E2E_STORAGE=drive-server — integration against a
 * MOCK Google (OAuth token endpoint + Drive REST / appDataFolder). Proves the
 * connect flow, that blobs are stored in (mock) Drive, that only ciphertext
 * reaches Drive, read-back + decrypt, per-account isolation, and the
 * not-connected guard. No real Google account needed.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const E2E = require('../public/js/e2e-crypto');
const { harness } = require('./helpers');

const t = harness('e2e-drive');
const SERVER = path.join(__dirname, '..', 'server.js');
const PLAINTEXT = 'DRIVE-SECRET-MARKER-7b2e';

function freePort() { return 33000 + Math.floor(Math.random() * 20000); }

// ---- mock Google (OAuth + Drive appDataFolder) ----
function startMockGoogle() {
  let n = 0;
  const accounts = new Map(); // refreshToken -> Map<fileId, {id,name,content}>
  const tokens = new Map();   // accessToken -> refreshToken
  let refreshCount = 0;
  function readBody(req) { return new Promise((r) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => r(Buffer.concat(c).toString('utf8'))); }); }
  function json(res, code, obj) { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); }
  function acct(req) { const a = (req.headers.authorization || '').replace(/^Bearer\s+/, ''); const rt = tokens.get(a); return rt ? accounts.get(rt) : null; }

  const srv = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://mock');
    const p = u.pathname;
    // OAuth token endpoint
    if (p === '/token' && req.method === 'POST') {
      const form = new URLSearchParams(await readBody(req));
      if (form.get('grant_type') === 'authorization_code') {
        const rt = 'rt-' + (++n); const at = 'at-' + (++n);
        accounts.set(rt, new Map()); tokens.set(at, rt);
        return json(res, 200, { access_token: at, refresh_token: rt, expires_in: 3600, token_type: 'Bearer' });
      }
      if (form.get('grant_type') === 'refresh_token') {
        const rt = form.get('refresh_token');
        if (!accounts.has(rt)) return json(res, 400, { error: 'invalid_grant' });
        refreshCount++;
        const at = 'at-' + (++n); tokens.set(at, rt);
        return json(res, 200, { access_token: at, expires_in: 3600, token_type: 'Bearer' });
      }
      return json(res, 400, { error: 'unsupported_grant_type' });
    }
    // Drive REST
    const files = acct(req);
    if (p.startsWith('/drive/v3/files') || p.startsWith('/upload/drive/v3/files')) {
      if (!files) return json(res, 401, { error: { message: 'bad token' } });
    }
    // list / find
    if (p === '/drive/v3/files' && req.method === 'GET') {
      const q = u.searchParams.get('q') || '';
      const nameMatch = /name='([^']*)'/.exec(q);
      let list = [...files.values()];
      if (nameMatch) list = list.filter((f) => f.name === nameMatch[1]);
      return json(res, 200, { files: list.map((f) => ({ id: f.id, name: f.name })) });
    }
    // download
    let md = /^\/drive\/v3\/files\/([^/?]+)$/.exec(p);
    if (md && req.method === 'GET' && u.searchParams.get('alt') === 'media') {
      const f = files.get(md[1]); if (!f) return json(res, 404, { error: { message: 'no' } });
      res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(f.content);
    }
    // delete
    if (md && req.method === 'DELETE') { files.delete(md[1]); res.writeHead(204); return res.end(); }
    // create (multipart)
    if (p === '/upload/drive/v3/files' && req.method === 'POST') {
      const body = await readBody(req);
      const b = /boundary=([^;]+)/.exec(req.headers['content-type'] || ''); const bnd = b ? b[1] : '';
      let name = 'unknown', content = '{}';
      for (const part of body.split('--' + bnd)) {
        const i = part.indexOf('\r\n\r\n'); if (i < 0) continue;
        const payload = part.slice(i + 4).replace(/\r\n$/, '');
        try { const j = JSON.parse(payload); if (j.name) name = j.name; else if (j.iv || j.ct || j.version !== undefined) content = payload; } catch (_e) { /* skip */ }
      }
      const id = 'f-' + (++n); files.set(id, { id, name, content });
      return json(res, 200, { id });
    }
    // update (media)
    let mu = /^\/upload\/drive\/v3\/files\/([^/?]+)$/.exec(p);
    if (mu && req.method === 'PATCH') {
      const body = await readBody(req); const f = files.get(mu[1]); if (f) f.content = body;
      return json(res, 200, { id: mu[1] });
    }
    json(res, 404, { error: { message: 'mock: no route ' + req.method + ' ' + p } });
  });
  return { srv, accounts, allContent: () => { let s = ''; for (const m of accounts.values()) for (const f of m.values()) s += f.content + '\n'; return s; }, refreshes: () => refreshCount };
}

function makeClient(port) {
  let cookie = null, csrf = null;
  function req(method, pathname, body) {
    return new Promise((resolve, reject) => {
      const data = body != null ? Buffer.from(JSON.stringify(body)) : null;
      const headers = { 'Content-Type': 'application/json' };
      if (cookie) headers.Cookie = cookie;
      if (csrf && method !== 'GET') headers['x-csrf-token'] = csrf;
      if (data) headers['Content-Length'] = data.length;
      const r = http.request({ host: '127.0.0.1', port, method, path: pathname, headers }, (res) => {
        const ch = []; res.on('data', (d) => ch.push(d));
        res.on('end', () => { const sc = res.headers['set-cookie']; if (sc) { const mm = /mn_session=([^;]*)/.exec(sc[0]); if (mm) cookie = 'mn_session=' + mm[1]; } let j = null; try { j = JSON.parse(Buffer.concat(ch).toString('utf8')); } catch (_e) {} if (j && j.csrf) csrf = j.csrf; resolve({ status: res.statusCode, json: j, location: res.headers.location }); });
      });
      r.on('error', reject); if (data) r.write(data); r.end();
    });
  }
  return { req };
}
function get(port, pathname) { return new Promise((resolve, reject) => { const r = http.request({ host: '127.0.0.1', port, method: 'GET', path: pathname }, (res) => { res.resume(); res.on('end', () => resolve({ status: res.statusCode, location: res.headers.location })); }); r.on('error', reject); r.end(); }); }
function waitHealthy(port) { return new Promise((resolve) => { let n = 0; const tick = () => { const r = http.get({ host: '127.0.0.1', port, path: '/api/health', timeout: 800 }, (res) => { res.resume(); resolve(true); }); r.on('error', () => { if (++n >= 60) return resolve(false); setTimeout(tick, 150); }); r.on('timeout', () => { r.destroy(); if (++n >= 60) return resolve(false); setTimeout(tick, 150); }); }; tick(); }); }

(async () => {
  const mock = startMockGoogle();
  await new Promise((r) => mock.srv.listen(0, '127.0.0.1', r));
  const mp = mock.srv.address().port;
  const mockBase = 'http://127.0.0.1:' + mp;

  const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'mn-drv-'));
  const port = freePort();
  const env = Object.assign({}, process.env, {
    DATA_DIR: DATA, PORT: String(port), HOST: '127.0.0.1', E2E: '1', E2E_STORAGE: 'drive-server',
    REGISTRATION: 'open', VIEWER_AUTOWRITE: '0',
    DRIVE_CLIENT_ID: 'test-client', DRIVE_CLIENT_SECRET: 'test-secret',
    DRIVE_REDIRECT_URI: 'http://127.0.0.1:' + port + '/api/drive/callback',
    DRIVE_TOKEN_BASE: mockBase + '/token', DRIVE_API_BASE: mockBase + '/drive/v3', DRIVE_UPLOAD_BASE: mockBase + '/upload/drive/v3',
  });
  const child = spawn(process.execPath, [SERVER], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; child.stdout.on('data', (d) => { log += d; }); child.stderr.on('data', (d) => { log += d; });
  const up = await waitHealthy(port);

  async function connectDrive(client) {
    const a = await client.req('GET', '/api/drive/authorize');
    const state = new URL(a.json.url).searchParams.get('state');
    const cb = await get(port, '/api/drive/callback?code=fakecode&state=' + encodeURIComponent(state)); // cookie-less, like Google's redirect
    return cb;
  }

  try {
    t.ok(up, 'drive-server zero-knowledge server boots'); if (!up) { console.log(log); return; }

    const PASS = 'alice drive passphrase';
    const alice = makeClient(port);
    const made = await E2E.createVault(PASS);
    let r = await alice.req('POST', '/api/e2e/register', { username: 'alice', vault: made.vault, authHash: made.authHash });
    t.eq(r.status, 200, 'alice registers');

    // before connecting Drive, blob writes are refused
    const blob = await E2E.encryptJSON(made.dek, { body: PLAINTEXT });
    r = await alice.req('PUT', '/api/e2e/blob/index', blob);
    t.eq(r.status, 409, 'blob write refused until Google Drive is connected');
    r = await alice.req('GET', '/api/drive/status');
    t.eq(r.json.connected, false, 'status: not connected yet');

    // connect Drive (authorize → cookie-less callback with the state)
    const cb = await connectDrive(alice);
    t.eq(cb.status, 302, 'the OAuth callback stores the token and redirects');
    r = await alice.req('GET', '/api/drive/status');
    t.eq(r.json.connected, true, 'status: connected after the callback');
    // the token broker hands out a short-lived Drive access token (drive-hybrid
    // uses this from the browser; the endpoint works in any drive mode)
    r = await alice.req('GET', '/api/drive/token');
    t.ok(r.status === 200 && r.json.access_token, 'broker returns a Drive access token after connect');

    // the refresh token is stored encrypted on disk, not in the clear
    const tokFile = fs.readFileSync(path.join(DATA, 'users', fs.readdirSync(path.join(DATA, 'users'))[0], 'drive-token.enc'), 'utf8');
    t.ok(tokFile.indexOf('rt-') < 0, 'the Drive refresh token is encrypted at rest');

    // store + read back via Drive
    r = await alice.req('PUT', '/api/e2e/blob/index', blob);
    t.eq(r.json.version, 1, 'blob stored in Drive (version 1)');
    r = await alice.req('GET', '/api/e2e/blob/index');
    t.eq((await E2E.decryptJSON(made.dek, r.json)).body, PLAINTEXT, 'blob reads back from Drive and decrypts');

    // *** only ciphertext reached Drive ***
    t.ok(mock.allContent().indexOf(PLAINTEXT) < 0, 'the plaintext never appears in the (mock) Drive storage');
    t.ok(mock.allContent().indexOf('"ct"') >= 0, 'what Drive holds is the ciphertext blob');
    t.ok(mock.refreshes() > 0, 'the server used the refresh token to get a Drive access token');

    // manifest + update + optimistic concurrency + delete, all through Drive
    r = await alice.req('GET', '/api/e2e/manifest');
    t.eq((r.json.blobs || []).map((b) => b.id).join(','), 'index', 'manifest lists the Drive blob');
    const blob2 = await E2E.encryptJSON(made.dek, { body: PLAINTEXT + '-v2' });
    r = await alice.req('PUT', '/api/e2e/blob/index', Object.assign({ ifVersion: 1 }, blob2));
    t.eq(r.json.version, 2, 'update with correct ifVersion → v2');
    r = await alice.req('PUT', '/api/e2e/blob/index', Object.assign({ ifVersion: 1 }, blob2));
    t.eq(r.status, 409, 'stale ifVersion is a 409 (through Drive)');
    r = await alice.req('DELETE', '/api/e2e/blob/index');
    t.eq(r.json.ok, true, 'blob deleted from Drive');
    r = await alice.req('GET', '/api/e2e/blob/index');
    t.eq(r.status, 404, 'deleted blob is gone');

    // second account gets its own Drive account → isolation
    const bob = makeClient(port);
    const bobVault = await E2E.createVault('bob drive passphrase');
    await bob.req('POST', '/api/e2e/register', { username: 'bob', vault: bobVault.vault, authHash: bobVault.authHash });
    await connectDrive(bob);
    await bob.req('PUT', '/api/e2e/blob/bobnote', await E2E.encryptJSON(bobVault.dek, { body: 'bob-only' }));
    r = await bob.req('GET', '/api/e2e/manifest');
    t.eq((r.json.blobs || []).map((b) => b.id).join(','), 'bobnote', 'bob sees only his own blob (separate Drive account)');
  } catch (ex) {
    t.ok(false, 'unexpected exception: ' + ex.stack + '\n--- server log ---\n' + log);
  } finally {
    child.kill('SIGKILL'); mock.srv.close(); fs.rmSync(DATA, { recursive: true, force: true });
  }
  return t.done();
})();
