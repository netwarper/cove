'use strict';

/*
 * Cove — zero-dependency HTTP server (Node core only).
 *
 * Portability: everything here uses the Node standard library, so the whole
 * project can be copied to any machine with Node >= 18 and started with
 * `node server.js` — no `npm install`, no build step.
 *
 * Configuration (all optional, via environment variables):
 *   PORT          listening port                 (default 3000)
 *   HOST          bind address                   (default 127.0.0.1 — localhost)
 *   DATA_DIR      data directory                 (default ./data)  <- point at a
 *                 Google Drive / Box / Dropbox sync folder to work off the cloud.
 *   MAX_BODY      max request body bytes         (default 33554432 = 32 MB)
 *   SESSION_TTL   session lifetime in minutes    (default 240)
 *   COOKIE_SECURE auto | always | never          (default auto — Secure over TLS)
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const c = require('./lib/crypto');
const store = require('./lib/store');
const config = require('./lib/config');
const users = require('./lib/users');
const backup = require('./lib/backup');
const viewer = require('./lib/viewer');
const transcribe = require('./lib/transcribe');
const summarize = require('./lib/summarize');
const slack = require('./lib/slack');
const update = require('./lib/update');
const zkvault = require('./lib/zkvault');
const blobstore = require('./lib/blobstore');
const drive = require('./lib/drive');
const { Store } = store;

// Where data lives. An explicit DATA_DIR env var always wins; otherwise a
// gitignored `datadir.path` pointer file (settable from the web UI) is used;
// otherwise the bundled ./data. The env override is exposed to the UI so it can
// explain why the path field is read-only when one is set.
const DATA_DIR_ENV = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : null;
const DATA_DIR = DATA_DIR_ENV || config.readDataDirPointer(__dirname) || path.join(__dirname, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

// A `--port <n>` flag overrides the port for this run (highest precedence).
const CLI_PORT = (() => {
  const a = process.argv.slice(2); const i = a.indexOf('--port');
  return i >= 0 ? config.validPort(a[i + 1]) : null;
})();
// Durable, non-drifting host/port/domain resolved from env + instance.json.
const CFG = config.resolve(DATA_DIR, process.env, { port: CLI_PORT });
const PORT = CFG.port;
const HOST = CFG.host;
const MAX_BODY = parseInt(process.env.MAX_BODY, 10) || 32 * 1024 * 1024;
const SESSION_TTL = (parseInt(process.env.SESSION_TTL, 10) || 240) * 60 * 1000;
const COOKIE_SECURE = (process.env.COOKIE_SECURE || 'auto').toLowerCase();
// ---- server / network hardening ----------------------------------------
// Built-in TLS: point TLS_CERT + TLS_KEY at a PEM certificate (chain) and its
// private key to serve HTTPS directly — no reverse proxy needed. Otherwise Cove
// serves HTTP and expects a TLS-terminating proxy (Caddy/nginx) in front.
const TLS_CERT = process.env.TLS_CERT ? path.resolve(process.env.TLS_CERT) : null;
const TLS_KEY = process.env.TLS_KEY ? path.resolve(process.env.TLS_KEY) : null;
const TLS_ENABLED = !!(TLS_CERT && TLS_KEY);
// Trust X-Forwarded-* only when a proxy you control sets them. Off by default,
// so a direct client can't spoof the scheme (to flip Secure cookies) or its IP
// (to dodge the login rate limit).
const TRUST_PROXY = /^(1|true|on|yes)$/i.test(process.env.TRUST_PROXY || '');
// Binding to a non-loopback address over plaintext would send passphrases and
// notes in the clear. Refuse that unless TLS covers it (direct or via a trusted
// proxy) or the operator explicitly opts in.
const ALLOW_INSECURE = /^(1|true|on|yes)$/i.test(process.env.ALLOW_INSECURE || '');
// Send HSTS once we believe traffic is TLS-protected (direct TLS, or a proxy
// setup that marks cookies Secure). Harmless over plain HTTP (browsers ignore).
const HSTS = (TLS_ENABLED || COOKIE_SECURE === 'always') ? 'max-age=31536000; includeSubDomains' : null;
// Multi-user server mode: each person has their own username + private vault
// under DATA_DIR/users/<id>/. Off by default (one local vault at DATA_DIR).
const MULTIUSER = /^(1|true|on|yes)$/i.test(process.env.MULTIUSER || '');
// Who may create accounts once the first (admin) user exists: 'closed' (admins
// mint invites / nobody self-registers), 'invite' (valid invite required), or
// 'open' (anyone can register). Only meaningful when MULTIUSER is on.
const REGISTRATION = (() => { const r = (process.env.REGISTRATION || 'closed').toLowerCase(); return ['closed', 'invite', 'open'].includes(r) ? r : 'closed'; })();
// Zero-knowledge (end-to-end) mode: the server never derives keys or decrypts.
// It stores the client's vault descriptor + a login verifier, and opaque
// ciphertext blobs. Distinct, opt-in mode; the server-side-crypto modes above
// stay the default. E2E_STORAGE selects the blob backend (disk now; Drive next).
const E2E = /^(1|true|on|yes)$/i.test(process.env.E2E || '');
const E2E_STORAGE = (process.env.E2E_STORAGE || 'disk').toLowerCase();
// Google Drive OAuth config for E2E_STORAGE=drive-server (see
// docs/google-drive-setup.md). Blobs are stored as ciphertext files in the
// user's own Drive appDataFolder; the server never gets a key.
const DRIVE_CLIENT_ID = process.env.DRIVE_CLIENT_ID || '';
const DRIVE_CLIENT_SECRET = process.env.DRIVE_CLIENT_SECRET || '';
const DRIVE_REDIRECT_URI = process.env.DRIVE_REDIRECT_URI || '';
function driveOpts() {
  const o = { clientId: DRIVE_CLIENT_ID, clientSecret: DRIVE_CLIENT_SECRET, redirectUri: DRIVE_REDIRECT_URI };
  // base-URL overrides (self-host / tests); default to Google when unset.
  if (process.env.DRIVE_AUTH_BASE) o.authBase = process.env.DRIVE_AUTH_BASE;
  if (process.env.DRIVE_TOKEN_BASE) o.tokenBase = process.env.DRIVE_TOKEN_BASE;
  if (process.env.DRIVE_API_BASE) o.apiBase = process.env.DRIVE_API_BASE;
  if (process.env.DRIVE_UPLOAD_BASE) o.uploadBase = process.env.DRIVE_UPLOAD_BASE;
  return o;
}
// In drive-hybrid the browser fetches Drive directly, so the page's CSP must
// allow connecting to the Drive API host (Google by default, or the configured
// bases for self-host/tests). Other modes keep connect-src locked to 'self'.
const CSP_CONNECT = (function () {
  if (!(E2E && E2E_STORAGE === 'drive-hybrid')) return "'self'";
  function originOf(u) { try { return new URL(u).origin; } catch (_e) { return null; } }
  const hosts = new Set(["'self'"]);
  const api = process.env.DRIVE_API_BASE ? originOf(process.env.DRIVE_API_BASE) : 'https://www.googleapis.com';
  const up = process.env.DRIVE_UPLOAD_BASE ? originOf(process.env.DRIVE_UPLOAD_BASE) : 'https://www.googleapis.com';
  if (api) hosts.add(api); if (up) hosts.add(up);
  return Array.from(hosts).join(' ');
})();
const driveTokenCache = new Map();   // refreshToken -> { token, exp }
const pendingDriveOAuth = new Map();  // state -> { dir, exp } (connect flow, survives cookie-less redirect)
// A loopback bind is reachable only from this machine; anything else (0.0.0.0,
// ::, a LAN/public IP) exposes Cove on the network.
function isLoopbackHost(h) {
  h = String(h || '').trim().toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h.startsWith('127.');
}
const AUTO_BACKUP_DIR = process.env.AUTO_BACKUP_DIR ? path.resolve(process.env.AUTO_BACKUP_DIR) : null;
const AUTO_BACKUP_HOURS = parseFloat(process.env.AUTO_BACKUP_HOURS) || 24;
const AUTO_BACKUP_KEEP = parseInt(process.env.AUTO_BACKUP_KEEP, 10) || 7;
// Keep a fresh read-only offline viewer (meeting-notes-viewer.html) in the data
// dir so a synced copy (Google Drive/Box/Dropbox) is openable on any device
// without the server. On by default; set VIEWER_AUTOWRITE=0 to disable.
const VIEWER_AUTOWRITE = !/^(0|false|off|no)$/i.test(process.env.VIEWER_AUTOWRITE || '');
const PUBLIC_DIR = path.join(__dirname, 'public');
const VAULT_PATH = path.join(DATA_DIR, 'vault.json');
let APP_VERSION = '0.0.0';
try { APP_VERSION = require('./package.json').version; } catch (_e) { /* ignore */ }

// ---- session state (in-memory only; keys never touch disk) -------------
const sessions = new Map(); // token -> { key, csrf, expires }
const loginAttempts = new Map(); // (ip | ip+username) -> { count, until }
const ipAttempts = new Map();    // multi-user only: ip -> { count, until } (caps username-spray)

// ---- live-sync: broadcast note-file changes to connected clients -------
// Each SSE client is tagged with the vault directory its session unlocked, so a
// file change is only announced to clients that own that vault. In multi-user
// mode this keeps one user's edits (and note ids) from reaching another user.
const sseClients = new Set(); // { res, dir }
let sseDebounce = null;
let ssePending = []; // { noteId, abs }  (abs null = a change we couldn't attribute)
function isInsideDir(dir, abs) {
  if (!abs) return true; // unattributed change → notify everyone
  const base = path.resolve(dir);
  const p = path.resolve(abs);
  return p === base || p.startsWith(base + path.sep);
}
function broadcast(noteId, abs) {
  ssePending.push({ noteId: noteId || null, abs: abs || null });
  clearTimeout(sseDebounce);
  sseDebounce = setTimeout(() => {
    const batch = ssePending; ssePending = [];
    for (const client of sseClients) {
      let send = false; let noteId = null;
      for (const ch of batch) { if (isInsideDir(client.dir, ch.abs)) { send = true; noteId = ch.noteId; } }
      if (!send) continue;
      const payload = `event: change\ndata: ${JSON.stringify({ noteId })}\n\n`;
      try { client.res.write(payload); } catch (_e) { sseClients.delete(client); }
    }
  }, 250);
}
function startWatcher() {
  try {
    fs.watch(DATA_DIR, { recursive: true }, (_event, filename) => {
      if (!filename) return broadcast(null, null);
      const name = String(filename).replace(/\\/g, '/');
      if (name.includes('/notes/') && name.endsWith('.json.enc')) {
        broadcast(path.basename(name).replace('.json.enc', ''), path.join(DATA_DIR, filename));
      }
    });
  } catch (_e) {
    // recursive watch may be unsupported on some platforms — live-sync simply
    // stays off; the optimistic-concurrency guard still prevents lost writes.
  }
}

// Write the standalone offline viewer into the data dir (keyless: all note/task
// text, no inline images — those need the session key and come from the in-app
// export). Best effort; never throws into a request.
function writeViewerSafe() {
  if (!VIEWER_AUTOWRITE) return;
  try { if (fs.existsSync(VAULT_PATH)) viewer.writeViewer(DATA_DIR, viewer.collectData(DATA_DIR)); } catch (_e) { /* best effort */ }
}
// Coalesce bursts of edits into a single rebuild shortly after the last change,
// so the synced copy on your other devices stays current without rewriting a
// large file on every keystroke-save.
let _viewerTimer = null;
function scheduleViewerRefresh() {
  if (!VIEWER_AUTOWRITE || MULTIUSER) return; // no single global vault to render in multi-user mode
  clearTimeout(_viewerTimer);
  _viewerTimer = setTimeout(writeViewerSafe, 45000);
  if (_viewerTimer.unref) _viewerTimer.unref();
}

// Allowed session-lifetime window: 5 minutes to 30 days (in ms), or null.
function validTtlMinutes(m) {
  m = parseInt(m, 10);
  return (Number.isInteger(m) && m >= 5 && m <= 43200) ? m * 60000 : null;
}
// Effective session TTL: a per-vault setting (encrypted index) overrides the
// SESSION_TTL env default. Read once at session creation using the unlocked key.
function sessionTtlMs(dir, key) {
  try { return validTtlMinutes(new Store(dir, key).getSettings().sessionTtlMinutes) || SESSION_TTL; }
  catch (_e) { return SESSION_TTL; }
}
// A session binds an unlocked DEK to the vault directory it opened. In local
// mode that's DATA_DIR; in multi-user mode it's the user's private dir, so every
// authenticated request is scoped to (and can only decrypt) that user's data.
function newSession(key, ttlMs, ctx) {
  ctx = ctx || {};
  const ttl = ttlMs || SESSION_TTL;
  const token = c.randomToken();
  sessions.set(token, {
    key, csrf: c.randomToken(), expires: Date.now() + ttl, ttl,
    dir: ctx.dir || DATA_DIR, userId: ctx.userId || null, username: ctx.username || null, admin: !!ctx.admin,
  });
  return token;
}
// Resolve which vault a pre-auth request targets, and the user behind it. Local
// mode → the single global vault at DATA_DIR. Multi-user → the named user's
// private dir, or null when there's no such enabled user.
function authTarget(username) {
  if (!MULTIUSER) return { dir: DATA_DIR, user: null };
  const u = users.findUser(DATA_DIR, username);
  if (!u || u.disabled) return null;
  return { dir: users.userDir(DATA_DIR, u), user: u };
}
function sessionCtx(target) {
  const u = target.user;
  return u ? { dir: target.dir, userId: u.id, username: u.username, admin: !!u.admin } : { dir: target.dir };
}
// Per-identity login throttle key: the (direct) client IP, plus the username in
// multi-user mode so one account's failed attempts can't lock out everyone.
function rateKey(req, username) { return MULTIUSER ? clientIp(req) + '|' + users.normUser(username) : clientIp(req); }
// Unlock throttle. Per-(ip,username): 5 tries → 30s. In multi-user mode a second
// per-IP bucket (20 tries → 60s) caps an attacker spraying many usernames from
// one address, which the per-(ip,username) bucket alone wouldn't catch.
function loginBlocked(req, username) {
  const now = Date.now();
  const a = loginAttempts.get(rateKey(req, username));
  if (a && a.until > now) return true;
  if (MULTIUSER) { const ipa = ipAttempts.get(clientIp(req)); if (ipa && ipa.until > now) return true; }
  return false;
}
function loginFail(req, username) {
  const now = Date.now();
  const k = rateKey(req, username);
  const a = loginAttempts.get(k) || { count: 0, until: 0 };
  a.count += 1; if (a.count >= 5) { a.until = now + 30 * 1000; a.count = 0; }
  loginAttempts.set(k, a);
  if (MULTIUSER) {
    const ip = clientIp(req);
    const ipa = ipAttempts.get(ip) || { count: 0, until: 0 };
    ipa.count += 1; if (ipa.count >= 20) { ipa.until = now + 60 * 1000; ipa.count = 0; }
    ipAttempts.set(ip, ipa);
  }
}
function loginOk(req, username) {
  loginAttempts.delete(rateKey(req, username));
  if (MULTIUSER) ipAttempts.delete(clientIp(req));
}
// Immediately invalidate every live session for a user (e.g. when an admin
// disables or removes the account) — sessions are in-memory and otherwise live
// until their TTL.
function revokeUserSessions(userId) {
  if (!userId) return 0;
  let n = 0;
  for (const [token, s] of sessions) { if (s.userId === userId) { sessions.delete(token); n++; } }
  return n;
}
function getSession(token) {
  const s = sessions.get(token);
  if (!s) return null;
  if (s.expires < Date.now()) { sessions.delete(token); return null; }
  s.expires = Date.now() + (s.ttl || SESSION_TTL); // sliding window
  return s;
}

// ---- vault helpers -----------------------------------------------------
// Vault I/O is directory-scoped so a per-user vault (multi-user mode) and the
// single global vault (local mode) share one code path.
function vaultPathIn(dir) { return path.join(dir, 'vault.json'); }
function vaultExistsIn(dir) { return fs.existsSync(vaultPathIn(dir)); }
function readVaultIn(dir) { return JSON.parse(fs.readFileSync(vaultPathIn(dir), 'utf8')).vault; }
function writeVaultIn(dir, v) {
  const p = vaultPathIn(dir);
  const tmp = p + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ vault: v }, null, 2));
  fs.renameSync(tmp, p);
}
// Back-compat shims for the single global vault at DATA_DIR.
function vaultExists() { return vaultExistsIn(DATA_DIR); }
function readVault() { return readVaultIn(DATA_DIR); }
function writeVault(v) { return writeVaultIn(DATA_DIR, v); }

// ---- helpers -----------------------------------------------------------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.png': 'image/png',
  '.webmanifest': 'application/manifest+json', '.woff2': 'font/woff2',
  '.wasm': 'application/wasm', '.gz': 'application/gzip',
};

function send(res, status, body, headers = {}) {
  const base = {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy':
      "default-src 'self'; connect-src " + CSP_CONNECT + "; img-src 'self' data: blob:; media-src 'self' data: blob:; " +
      "style-src 'self' 'unsafe-inline'; script-src 'self' 'wasm-unsafe-eval'; " +
      "worker-src 'self' blob:; object-src 'none'; " +
      "base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  };
  if (HSTS) base['Strict-Transport-Security'] = HSTS;
  res.writeHead(status, Object.assign(base, headers));
  res.end(body);
}
function sendJSON(res, status, obj, headers = {}) {
  send(res, status, JSON.stringify(obj), Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, headers));
}
function parseCookies(req) {
  const out = {};
  const h = req.headers.cookie;
  if (!h) return out;
  for (const part of h.split(';')) {
    const i = part.indexOf('=');
    if (i > -1) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let aborted = false;
    const chunks = [];
    req.on('data', (ch) => {
      if (aborted) return;
      size += ch.length;
      if (size > MAX_BODY) { aborted = true; reject(Object.assign(new Error('payload too large'), { status: 413 })); return; }
      chunks.push(ch);
    });
    req.on('end', () => {
      if (aborted) return;
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (_e) { reject(Object.assign(new Error('invalid JSON body'), { status: 400 })); }
    });
    req.on('error', (e) => { if (!aborted) reject(e); });
  });
}
function safeId(id) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(String(id || ''))) {
    throw Object.assign(new Error('invalid id'), { status: 400 });
  }
  return id;
}
// Raw request body (for the token-gated inbox endpoint, which accepts JSON,
// form-encoded, or plain text — Slack/relays vary).
function readRawBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (ch) => { size += ch.length; if (size > 65536) { reject(Object.assign(new Error('payload too large'), { status: 413 })); return; } chunks.push(ch); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
function safeEqual(a, b) {
  const x = Buffer.from(String(a || '')); const y = Buffer.from(String(b || ''));
  if (x.length !== y.length || x.length === 0) return false;
  try { return crypto.timingSafeEqual(x, y); } catch (_e) { return false; }
}
function parseInboundText(raw) {
  raw = String(raw || '').trim();
  if (!raw) return '';
  try { const j = JSON.parse(raw); if (j && typeof j.text === 'string') return j.text; if (typeof j === 'string') return j; } catch (_e) { /* not json */ }
  const m = /(?:^|&)text=([^&]*)/.exec(raw); // form-encoded, e.g. a Slack slash command
  if (m) return decodeURIComponent(m[1].replace(/\+/g, '%20'));
  return raw; // plain text
}
function inboundToken(req, raw) {
  const h = req.headers['x-inbox-token'] || (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (h) return h;
  try { const j = JSON.parse(raw); if (j && j.token) return String(j.token); } catch (_e) { /* ignore */ }
  const m = /(?:^|&)token=([^&]*)/.exec(String(raw || '')); return m ? decodeURIComponent(m[1]) : '';
}
function clientIp(req) {
  if (TRUST_PROXY) {
    const xff = req.headers['x-forwarded-for'];
    if (xff) return String(xff).split(',')[0].trim(); // left-most hop = original client
  }
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}
function todayStr() { const d = new Date(); const p = (n) => String(n).padStart(2, '0'); return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()); }

function isSecureReq(req) {
  if (COOKIE_SECURE === 'always') return true;
  if (COOKIE_SECURE === 'never') return false;
  if (req.socket && req.socket.encrypted) return true; // native TLS
  if (TRUST_PROXY && req.headers['x-forwarded-proto'] === 'https') return true; // behind a trusted TLS proxy
  return false;
}
function sessionCookie(token, req) {
  const secure = isSecureReq(req) ? '; Secure' : '';
  const s = sessions.get(token);
  const ttl = (s && s.ttl) || SESSION_TTL;
  return `mn_session=${token}; HttpOnly; Path=/; SameSite=Strict${secure}; Max-Age=${Math.floor(ttl / 1000)}`;
}

// ---- static files ------------------------------------------------------
function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? '/index.html' : pathname;
  const filePath = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!filePath.startsWith(PUBLIC_DIR)) return send(res, 403, 'forbidden');
  fs.readFile(filePath, (err, data) => {
    if (err) return send(res, 404, 'Not found');
    const ext = path.extname(filePath).toLowerCase();
    // `no-cache` = the browser may keep a copy but MUST revalidate before using
    // it; with the ETag below that revalidation is a cheap 304 when unchanged.
    // This stops a shell file (e.g. editor.js) from being pinned to a stale copy
    // in the HTTP cache independently of the others after a pull.
    const etag = '"' + crypto.createHash('sha1').update(data).digest('hex').slice(0, 16) + '"';
    const headers = { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache', 'ETag': etag };
    if (req.headers['if-none-match'] === etag) return res.writeHead(304, headers).end();
    send(res, 200, data, headers);
  });
}

// ---- request router ----------------------------------------------------
const requestHandler = async (req, res) => {
  // WHATWG URL API (url.parse is deprecated — DEP0169). The base is a dummy;
  // only pathname + query are used.
  let reqUrl;
  try { reqUrl = new URL(req.url, 'http://localhost'); }
  catch (_e) { return send(res, 400, 'bad request'); }
  const pathname = reqUrl.pathname;
  const query = Object.fromEntries(reqUrl.searchParams);

  try {
    // In zero-knowledge mode the app shell is the self-contained E2E client.
    if (E2E && (pathname === '/' || pathname === '/index.html')) return serveStatic(req, res, '/e2e.html');
    if (!pathname.startsWith('/api/')) return serveStatic(req, res, pathname);

    // Zero-knowledge mode handles its own API surface and never falls through to
    // the server-side-crypto routes below (no Store, no key).
    if (E2E) return await handleE2E(req, res, pathname, query);

    // ---- unauthenticated endpoints ----
    if (pathname === '/api/health' && req.method === 'GET') {
      // `app` + `name` let another launch detect that THIS application (and
      // which instance) is already serving this port, for a graceful start.
      const initialized = MULTIUSER ? users.countUsers(DATA_DIR) > 0 : vaultExists();
      return sendJSON(res, 200, { ok: true, app: 'meeting-notes', name: CFG.name, version: APP_VERSION, initialized, multiuser: MULTIUSER });
    }

    if (pathname === '/api/status' && req.method === 'GET') {
      const cookies = parseCookies(req);
      const s = getSession(cookies.mn_session);
      // In multi-user mode "initialized" means at least one account exists (so a
      // fresh server shows first-user registration); the per-user vault/bio only
      // exist once a session has unlocked one, so bio is resolved from the
      // session's own vault dir. In local mode it's the single global vault.
      const initialized = MULTIUSER ? users.countUsers(DATA_DIR) > 0 : vaultExists();
      let bio = { enrolled: false, credentials: [] };
      const bioDir = s ? s.dir : (MULTIUSER ? null : DATA_DIR);
      if (bioDir && vaultExistsIn(bioDir)) { try { const v = readVaultIn(bioDir); bio = { enrolled: (v.bio || []).length > 0, credentials: c.listBioSlots(v) }; } catch (_e) { /* ignore */ } }
      return sendJSON(res, 200, {
        initialized, authenticated: !!s, csrf: s ? s.csrf : null,
        bio,
        multiuser: MULTIUSER,
        registration: MULTIUSER ? REGISTRATION : null,
        user: s ? { username: s.username, admin: !!s.admin } : null,
        instance: { name: CFG.name, url: CFG.url, domain: CFG.domain, version: APP_VERSION, dataDir: MULTIUSER ? null : DATA_DIR, dataDirEnv: !!DATA_DIR_ENV, sessionTtlDefaultMin: Math.round(SESSION_TTL / 60000), multiuser: MULTIUSER },
      });
    }

    // Biometric unlock (WebAuthn PRF): the client proves a biometric check by
    // supplying the PRF secret only its authenticator can reproduce; the server
    // unwraps the DEK from the matching bio slot and starts a session. Rate-
    // limited like the passphrase login.
    if (pathname === '/api/webauthn/unlock' && req.method === 'POST') {
      const body = await readBody(req);
      if (loginBlocked(req, body.username)) return sendJSON(res, 429, { error: 'too many attempts, try again shortly' });
      if (!MULTIUSER && !vaultExists()) return sendJSON(res, 400, { error: 'not initialized' });
      const target = authTarget(body.username);
      const dek = (target && vaultExistsIn(target.dir))
        ? c.openBioSlot(readVaultIn(target.dir), String(body.credentialId || ''), String(body.prfSecret || '')) : null;
      if (!dek) {
        loginFail(req, body.username);
        return sendJSON(res, 401, { error: 'biometric unlock failed' });
      }
      loginOk(req, body.username);
      new Store(target.dir, dek).ensureInitialized();
      const token = newSession(dek, sessionTtlMs(target.dir, dek), sessionCtx(target));
      return sendJSON(res, 200, { ok: true, csrf: sessions.get(token).csrf }, { 'Set-Cookie': sessionCookie(token, req) });
    }

    // First-run setup of the single local vault (local mode only).
    if (pathname === '/api/setup' && req.method === 'POST') {
      if (MULTIUSER) return sendJSON(res, 400, { error: 'this is a multi-user server — register an account instead' });
      if (vaultExists()) return sendJSON(res, 409, { error: 'already initialized' });
      const body = await readBody(req);
      const pass = String(body.passphrase || '');
      if (pass.length < 8) return sendJSON(res, 400, { error: 'passphrase must be at least 8 characters' });
      const { vault, dek, recoveryKey } = c.createVault(pass);
      writeVault(vault);
      new Store(DATA_DIR, dek).ensureInitialized();
      const token = newSession(dek, sessionTtlMs(DATA_DIR, dek));
      return sendJSON(res, 200, { ok: true, recoveryKey, csrf: sessions.get(token).csrf }, { 'Set-Cookie': sessionCookie(token, req) });
    }

    // Create a new account + its own private vault (multi-user mode only).
    if (pathname === '/api/register' && req.method === 'POST') {
      if (!MULTIUSER) return sendJSON(res, 400, { error: 'registration is only available on a multi-user server' });
      const body = await readBody(req);
      const first = users.countUsers(DATA_DIR) === 0; // very first account bootstraps the admin
      const invite = String(body.invite || '').trim();
      if (!first) {
        if (REGISTRATION === 'closed') return sendJSON(res, 403, { error: 'registration is closed — ask an admin for an invite link' });
        if (REGISTRATION === 'invite' && !users.inviteValid(DATA_DIR, invite)) return sendJSON(res, 403, { error: 'a valid invite is required to register' });
      }
      const username = String(body.username || '');
      if (!users.validUsername(username)) return sendJSON(res, 400, { error: 'username must be 2–32 characters: letters, digits, dot, dash or underscore' });
      const pass = String(body.passphrase || '');
      if (pass.length < 8) return sendJSON(res, 400, { error: 'passphrase must be at least 8 characters' });
      let user;
      try { user = users.createUser(DATA_DIR, username); }
      catch (e) { return sendJSON(res, e.status || 400, { error: e.message }); }
      const dir = users.userDir(DATA_DIR, user);
      const { vault, dek, recoveryKey } = c.createVault(pass);
      writeVaultIn(dir, vault);
      new Store(dir, dek).ensureInitialized();
      if (!first && REGISTRATION === 'invite') users.markInviteUsed(DATA_DIR, invite, user.username);
      const token = newSession(dek, sessionTtlMs(dir, dek), sessionCtx({ dir, user }));
      return sendJSON(res, 200, { ok: true, recoveryKey, admin: user.admin, csrf: sessions.get(token).csrf }, { 'Set-Cookie': sessionCookie(token, req) });
    }

    if (pathname === '/api/login' && req.method === 'POST') {
      const body = await readBody(req);
      if (loginBlocked(req, body.username)) return sendJSON(res, 429, { error: 'too many attempts, try again shortly' });
      if (!MULTIUSER && !vaultExists()) return sendJSON(res, 400, { error: 'not initialized' });
      const target = authTarget(body.username);
      const pass = String(body.passphrase || '');
      let dek = null;
      let migratedRecoveryKey = null;
      if (target && vaultExistsIn(target.dir)) {
        const vault = readVaultIn(target.dir);
        if (vault.version === 1) {
          const mig = store.migrateVaultV1(target.dir, vault, pass);
          if (mig) { writeVaultIn(target.dir, mig.vault); dek = mig.dek; migratedRecoveryKey = mig.recoveryKey; }
        } else {
          dek = c.unlockVault(vault, pass);
        }
      }
      if (!dek) {
        loginFail(req, body.username);
        return sendJSON(res, 401, { error: MULTIUSER ? 'incorrect username or passphrase' : 'incorrect passphrase' });
      }
      loginOk(req, body.username);
      new Store(target.dir, dek).ensureInitialized();
      const token = newSession(dek, sessionTtlMs(target.dir, dek), sessionCtx(target));
      return sendJSON(res, 200, { ok: true, migratedRecoveryKey, csrf: sessions.get(token).csrf }, { 'Set-Cookie': sessionCookie(token, req) });
    }

    if (pathname === '/api/recover' && req.method === 'POST') {
      const body = await readBody(req);
      if (loginBlocked(req, body.username)) return sendJSON(res, 429, { error: 'too many attempts, try again shortly' });
      if (!MULTIUSER && !vaultExists()) return sendJSON(res, 400, { error: 'not initialized' });
      const target = authTarget(body.username);
      const dek = (target && vaultExistsIn(target.dir))
        ? c.unlockWithRecovery(readVaultIn(target.dir), String(body.recoveryKey || '')) : null;
      if (!dek) { loginFail(req, body.username); return sendJSON(res, 401, { error: 'invalid recovery key' }); }
      const newPass = String(body.newPassphrase || '');
      if (newPass.length < 8) return sendJSON(res, 400, { error: 'new passphrase must be at least 8 characters' });
      loginOk(req, body.username);
      const vault = readVaultIn(target.dir);
      writeVaultIn(target.dir, c.rewrapPassphrase(vault, dek, newPass));
      const token = newSession(dek, sessionTtlMs(target.dir, dek), sessionCtx(target));
      return sendJSON(res, 200, { ok: true, csrf: sessions.get(token).csrf }, { 'Set-Cookie': sessionCookie(token, req) });
    }

    if (pathname === '/api/restore' && req.method === 'POST') {
      if (MULTIUSER) return sendJSON(res, 400, { error: 'restore-into-empty-vault is disabled on a multi-user server; restore from inside an account via import instead' });
      if (vaultExists()) return sendJSON(res, 409, { error: 'refusing to restore over an initialized vault' });
      const body = await readBody(req);
      const out = store.restoreBundle(DATA_DIR, body.bundle);
      return sendJSON(res, 200, out);
    }

    // Token-gated inbox drop (external → to-do queue). Requires the INBOX_TOKEN
    // env var; writes a plaintext queue file into DATA_DIR/inbox that the
    // authenticated client drains into an encrypted to-do. Cannot read or write
    // any encrypted data (no DEK), so a leaked token only lets someone add a
    // to-do, never read your notes.
    if (pathname === '/api/inbox' && req.method === 'POST') {
      if (MULTIUSER) return sendJSON(res, 404, { error: 'the shared inbox endpoint is disabled on a multi-user server' });
      if (!process.env.INBOX_TOKEN) return sendJSON(res, 404, { error: 'inbox HTTP endpoint is disabled (set INBOX_TOKEN to enable)' });
      const raw = await readRawBody(req);
      if (!safeEqual(inboundToken(req, raw), process.env.INBOX_TOKEN)) return sendJSON(res, 401, { error: 'bad inbox token' });
      const text = parseInboundText(raw);
      if (!text) return sendJSON(res, 400, { error: 'no text' });
      const dir = path.join(DATA_DIR, 'inbox');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, Date.now() + '-' + crypto.randomBytes(4).toString('hex') + '.json');
      fs.writeFileSync(file, JSON.stringify({ text: String(text).slice(0, 2000), via: 'http', ts: new Date().toISOString() }));
      return sendJSON(res, 200, { ok: true });
    }

    // ---- everything below requires an unlocked session ----
    const cookies = parseCookies(req);
    const session = getSession(cookies.mn_session);
    if (!session) return sendJSON(res, 401, { error: 'unauthorized' });

    // CSRF protection for state-changing requests
    if (req.method === 'POST' || req.method === 'PUT' || req.method === 'DELETE') {
      if (req.headers['x-csrf-token'] !== session.csrf) return sendJSON(res, 403, { error: 'bad or missing CSRF token' });
    }

    // Server-Sent Events: notify the client when note files change on disk
    // (e.g. another device wrote to a synced data directory).
    if (pathname === '/api/events' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache',
        Connection: 'keep-alive', 'X-Content-Type-Options': 'nosniff',
      });
      res.write('retry: 3000\n\n');
      const client = { res, dir: session.dir };
      sseClients.add(client);
      const ka = setInterval(() => { try { res.write(': ka\n\n'); } catch (_e) {} }, 25000);
      req.on('close', () => { clearInterval(ka); sseClients.delete(client); });
      return undefined;
    }

    // Scoped to THIS session's vault: in local mode DATA_DIR, in multi-user mode
    // the signed-in user's private dir. The DEK only decrypts that vault's data.
    const s = new Store(session.dir, session.key);

    if (pathname === '/api/logout' && req.method === 'POST') {
      sessions.delete(cookies.mn_session);
      return sendJSON(res, 200, { ok: true }, { 'Set-Cookie': 'mn_session=; HttpOnly; Path=/; Max-Age=0; SameSite=Strict' });
    }

    // ---- admin (multi-user): manage accounts + invite links ----
    // Every admin route requires multi-user mode AND an admin session.
    if (pathname.startsWith('/api/admin/')) {
      if (!MULTIUSER || !session.admin) return sendJSON(res, 403, { error: 'admin only' });
      const aseg = pathname.split('/').filter(Boolean); // ['api','admin',...]
      if (pathname === '/api/admin/users' && req.method === 'GET') return sendJSON(res, 200, { users: users.listUsers(DATA_DIR), registration: REGISTRATION });
      if (aseg[2] === 'users' && aseg[3] && aseg[4] === 'disable' && req.method === 'POST') {
        const uname = decodeURIComponent(aseg[3]);
        if (uname === session.username) return sendJSON(res, 409, { error: 'you can’t disable your own account' });
        const disable = (await readBody(req)).disabled !== false;
        const existing = users.findUser(DATA_DIR, uname);
        const r = users.setDisabled(DATA_DIR, uname, disable);
        if (r && disable && existing) revokeUserSessions(existing.id); // kick them out now
        return sendJSON(res, r ? 200 : 404, r ? { ok: true, user: r } : { error: 'no such user' });
      }
      if (aseg[2] === 'users' && aseg[3] && req.method === 'DELETE') {
        const uname = decodeURIComponent(aseg[3]);
        if (uname === session.username) return sendJSON(res, 409, { error: 'you can’t remove your own account while signed in' });
        const existing = users.findUser(DATA_DIR, uname);
        try {
          const ok = users.removeUser(DATA_DIR, uname, { purge: query.purge === '1' });
          if (ok && existing) revokeUserSessions(existing.id);
          return sendJSON(res, ok ? 200 : 404, ok ? { ok: true } : { error: 'no such user' });
        } catch (e) { return sendJSON(res, e.status || 500, { error: e.message }); }
      }
      if (pathname === '/api/admin/invites' && req.method === 'GET') return sendJSON(res, 200, { invites: users.listInvites(DATA_DIR) });
      if (pathname === '/api/admin/invites' && req.method === 'POST') {
        const inv = users.createInvite(DATA_DIR, session.username, parseFloat((await readBody(req)).ttlHours) || 0);
        return sendJSON(res, 200, { ok: true, invite: inv });
      }
      if (aseg[2] === 'invites' && aseg[3] && req.method === 'DELETE') {
        const ok = users.revokeInvite(DATA_DIR, decodeURIComponent(aseg[3]));
        return sendJSON(res, ok ? 200 : 404, ok ? { ok: true } : { error: 'no such invite' });
      }
      return sendJSON(res, 404, { error: 'unknown admin route' });
    }

    // Where the encrypted data lives, and how it was chosen. Lets the UI show
    // the active path and explain when it is pinned by a DATA_DIR env var. The
    // physical layout is server-managed in multi-user mode, so it's not exposed.
    if (pathname === '/api/datadir' && req.method === 'GET') {
      if (MULTIUSER) return sendJSON(res, 200, { multiuser: true, source: 'multiuser' });
      const pointer = config.readDataDirPointer(__dirname);
      const source = DATA_DIR_ENV ? 'env' : (pointer ? 'pointer' : 'default');
      return sendJSON(res, 200, {
        path: DATA_DIR,
        source,
        envOverride: !!DATA_DIR_ENV,
        appDir: __dirname,
        pointerFile: config.dataDirPointerPath(__dirname),
        cloud: config.cloudProvider(DATA_DIR),
      });
    }

    // ---- self-update: fast-forward the local checkout from GitHub ----
    // Updating the server code is an operator action; in multi-user mode only an
    // admin may do it (a regular user must not restart everyone's server).
    if (pathname.startsWith('/api/update') && MULTIUSER && !session.admin) {
      return sendJSON(res, 403, { error: 'only an admin can update the server' });
    }
    // Read-only check (does a `git fetch`, reports how far behind origin we are).
    if (pathname === '/api/update/check' && req.method === 'GET') {
      return sendJSON(res, 200, await update.status(__dirname, true));
    }
    // Apply: fast-forward only; refuses on a dirty or diverged tree.
    if (pathname === '/api/update' && req.method === 'POST') {
      const r = await update.apply(__dirname);
      return sendJSON(res, r.ok ? 200 : 409, r);
    }
    // Best-effort restart via the cross-platform launcher (stop + start). We do
    // NOT force-exit: the launcher signals us through our instance lock, so if it
    // can't find us it simply no-ops and we keep running the old code.
    if (pathname === '/api/update/restart' && req.method === 'POST') {
      try { update.restartViaLauncher(__dirname, process.env); }
      catch (e) { return sendJSON(res, 500, { error: 'could not launch the restart helper: ' + e.message }); }
      return sendJSON(res, 200, { ok: true, restarting: true });
    }

    // Change where data lives. This only records the new location (in the
    // gitignored pointer file) and requires a restart to take effect — moving
    // an open vault live would risk corrupting locks, watchers and in-flight
    // writes. The existing data is left in place; the user copies/moves it.
    if (pathname === '/api/datadir' && req.method === 'PUT') {
      if (MULTIUSER) return sendJSON(res, 403, { error: 'the data location is managed by the server administrator in multi-user mode' });
      if (DATA_DIR_ENV) return sendJSON(res, 409, { error: 'data directory is pinned by the DATA_DIR environment variable; unset it to change the location from here' });
      const body = await readBody(req);
      const wanted = String(body.path || '').trim();
      if (!wanted) return sendJSON(res, 400, { error: 'a directory path is required' });
      if (!path.isAbsolute(wanted)) return sendJSON(res, 400, { error: 'please provide an absolute path' });
      const target = path.resolve(wanted);
      try {
        fs.mkdirSync(target, { recursive: true });
        fs.accessSync(target, fs.constants.W_OK);
      } catch (_e) {
        return sendJSON(res, 400, { error: 'that path is not writable (check it exists and you have permission)' });
      }
      const unchanged = target === path.resolve(DATA_DIR);
      config.writeDataDirPointer(__dirname, target);
      return sendJSON(res, 200, { ok: true, path: target, restartRequired: !unchanged, unchanged });
    }

    if (pathname === '/api/passphrase' && req.method === 'POST') {
      const body = await readBody(req);
      const vault = readVaultIn(session.dir);
      if (!c.unlockVault(vault, String(body.oldPassphrase || ''))) return sendJSON(res, 401, { error: 'current passphrase is incorrect' });
      const np = String(body.newPassphrase || '');
      if (np.length < 8) return sendJSON(res, 400, { error: 'new passphrase must be at least 8 characters' });
      writeVaultIn(session.dir, c.rewrapPassphrase(vault, session.key, np));
      return sendJSON(res, 200, { ok: true });
    }

    if (pathname === '/api/recovery/regenerate' && req.method === 'POST') {
      const rot = c.rotateRecovery(readVaultIn(session.dir), session.key);
      writeVaultIn(session.dir, rot.vault);
      return sendJSON(res, 200, { ok: true, recoveryKey: rot.recoveryKey });
    }

    // Enroll a biometric slot for this device (wraps the current session's DEK
    // with the authenticator's PRF secret). Requires an unlocked session.
    if (pathname === '/api/webauthn/enroll' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body.credentialId || !body.prfSecret) return sendJSON(res, 400, { error: 'missing credential or PRF secret' });
      const vault = c.addBioSlot(readVaultIn(session.dir), session.key, {
        credentialId: String(body.credentialId), prfSecret: String(body.prfSecret),
        prfSalt: String(body.prfSalt || ''), label: String(body.label || 'This device'),
      });
      writeVaultIn(session.dir, vault);
      return sendJSON(res, 200, { ok: true, credentials: c.listBioSlots(vault) });
    }

    if (pathname === '/api/webauthn/remove' && req.method === 'POST') {
      const body = await readBody(req);
      const vault = c.removeBioSlot(readVaultIn(session.dir), String(body.id || ''));
      writeVaultIn(session.dir, vault);
      return sendJSON(res, 200, { ok: true, credentials: c.listBioSlots(vault) });
    }

    if (pathname === '/api/backup' && req.method === 'GET') {
      const bundle = store.exportBundle(session.dir);
      return send(res, 200, JSON.stringify(bundle), {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="meeting-notes-backup-${Date.now()}.json"`,
      });
    }

    if (pathname === '/api/viewer' && req.method === 'GET') {
      const data = new Store(session.dir, session.key).buildViewerData();
      const html = viewer.renderHTML(data);
      try { viewer.writeViewer(session.dir, data); } catch (_e) { /* also drop a copy to sync */ }
      return send(res, 200, html, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Disposition': `attachment; filename="${viewer.OUTPUT_NAME}"`,
      });
    }

    const result = await route(s, req, res, pathname, query, session);
    if (result !== undefined) sendJSON(res, 200, result);
    // A successful data change → refresh the synced offline viewer (debounced).
    if (req.method !== 'GET' && req.method !== 'HEAD') scheduleViewerRefresh();
  } catch (err) {
    const status = err.status || 500;
    if (status === 500) console.error('server error:', err.message);
    const extra = (status === 409 && err.current) ? { current: err.current } : {};
    sendJSON(res, status, Object.assign({ error: err.message || 'internal error' }, extra));
  }
};

// Serve HTTPS directly when a cert+key are configured, else plain HTTP (expects
// a TLS-terminating proxy in front if exposed to a network).
let server;
if (TLS_ENABLED) {
  try {
    server = require('https').createServer({ cert: fs.readFileSync(TLS_CERT), key: fs.readFileSync(TLS_KEY) }, requestHandler);
  } catch (e) {
    console.error('\n  TLS is misconfigured: ' + e.message);
    console.error('  Check TLS_CERT and TLS_KEY point at a readable PEM certificate and private key.\n');
    process.exit(1);
  }
} else {
  server = http.createServer(requestHandler);
}

// ---- API routes (authenticated) ---------------------------------------
// ---- zero-knowledge (E2E) mode -----------------------------------------
// A stable per-instance secret, so prelogin can return an indistinguishable
// fake KDF salt for unknown usernames (no account enumeration).
let E2E_SECRET = null;
function e2eSecret() {
  if (E2E_SECRET) return E2E_SECRET;
  const p = path.join(DATA_DIR, 'e2e-secret');
  try { E2E_SECRET = fs.readFileSync(p); } catch (_e) {
    E2E_SECRET = crypto.randomBytes(32);
    try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(p, E2E_SECRET, { mode: 0o600 }); } catch (_e2) { /* best effort */ }
  }
  return E2E_SECRET;
}
function fakeKdf(username) {
  const mac = crypto.createHmac('sha256', e2eSecret()).update('prelogin:' + users.normUser(username)).digest();
  return { alg: 'PBKDF2-SHA256', iters: 600000, salt: mac.slice(0, 16).toString('base64') };
}
function e2eTarget(username) {
  const u = users.findUser(DATA_DIR, username);
  if (!u || u.disabled) return null;
  return { user: u, dir: users.userDir(DATA_DIR, u) };
}
// A user's Google Drive refresh token, encrypted at rest with the instance
// secret (so a copied data dir doesn't hand it over as plaintext — note the
// secret also lives on disk, so this is defense-in-depth, not a vault). The
// token still only reaches ciphertext blobs; it can't decrypt any note.
function saveUserRefreshToken(dir, rt) {
  const iv = crypto.randomBytes(12);
  const cph = crypto.createCipheriv('aes-256-gcm', e2eSecret(), iv);
  const ct = Buffer.concat([cph.update(String(rt), 'utf8'), cph.final()]);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'drive-token.enc'), Buffer.concat([iv, cph.getAuthTag(), ct]).toString('base64'), { mode: 0o600 });
}
function readUserRefreshToken(dir) {
  try {
    const raw = Buffer.from(fs.readFileSync(path.join(dir, 'drive-token.enc'), 'utf8'), 'base64');
    const dec = crypto.createDecipheriv('aes-256-gcm', e2eSecret(), raw.subarray(0, 12));
    dec.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([dec.update(raw.subarray(28)), dec.final()]).toString('utf8');
  } catch (_e) { return null; }
}
function blobCtx(session) {
  return { driveOpts: driveOpts(), getRefreshToken: () => readUserRefreshToken(session.dir), tokenCache: driveTokenCache };
}

// Handles the entire /api surface in zero-knowledge mode. Never constructs a
// Store, never holds a key — it stores the client's vault descriptor + verifier
// and opaque ciphertext blobs.
async function handleE2E(req, res, pathname, query) {
  const m = req.method;
  const seg = pathname.split('/').filter(Boolean); // ['api','e2e',...] | ['api','admin',...]

  if (pathname === '/api/health' && m === 'GET') {
    return sendJSON(res, 200, { ok: true, app: 'meeting-notes', name: CFG.name, version: APP_VERSION, e2e: true, initialized: users.countUsers(DATA_DIR) > 0 });
  }
  if (pathname === '/api/status' && m === 'GET') {
    const s = getSession(parseCookies(req).mn_session);
    return sendJSON(res, 200, {
      e2e: true, multiuser: true, registration: REGISTRATION,
      initialized: users.countUsers(DATA_DIR) > 0,
      authenticated: !!s, csrf: s ? s.csrf : null,
      user: s ? { username: s.username, admin: !!s.admin } : null,
      storage: E2E_STORAGE,
      // In drive-hybrid the browser talks to Drive directly; tell it where
      // (base URLs come from env for self-host/tests; empty → Google defaults).
      drive: E2E_STORAGE === 'drive-hybrid' ? { apiBase: process.env.DRIVE_API_BASE || null, uploadBase: process.env.DRIVE_UPLOAD_BASE || null } : null,
      instance: { name: CFG.name, url: CFG.url, version: APP_VERSION, e2e: true },
    });
  }

  // prelogin: hand back the KDF params so the client can derive authHash. Returns
  // a stable fake salt for unknown users so existence can't be probed.
  if (pathname === '/api/e2e/prelogin' && m === 'POST') {
    const body = await readBody(req);
    const target = e2eTarget(body.username);
    const kdf = (target && zkvault.kdf(target.dir)) || fakeKdf(body.username);
    return sendJSON(res, 200, { kdf: { iters: kdf.iters, salt: kdf.salt } });
  }

  // register: create the account + store the client-produced vault descriptor.
  if (pathname === '/api/e2e/register' && m === 'POST') {
    const body = await readBody(req);
    const first = users.countUsers(DATA_DIR) === 0;
    const invite = String(body.invite || '').trim();
    if (!first) {
      if (REGISTRATION === 'closed') return sendJSON(res, 403, { error: 'registration is closed — ask an admin for an invite link' });
      if (REGISTRATION === 'invite' && !users.inviteValid(DATA_DIR, invite)) return sendJSON(res, 403, { error: 'a valid invite is required to register' });
    }
    if (!users.validUsername(body.username)) return sendJSON(res, 400, { error: 'username must be 2–32 characters: letters, digits, dot, dash or underscore' });
    if (!body.vault || !body.vault.kdf || !body.vault.slots || !body.authHash) return sendJSON(res, 400, { error: 'missing vault descriptor or authHash' });
    let user;
    try { user = users.createUser(DATA_DIR, body.username); }
    catch (e) { return sendJSON(res, e.status || 400, { error: e.message }); }
    const dir = users.userDir(DATA_DIR, user);
    zkvault.create(dir, body.vault, String(body.authHash), body.recoveryAuthHash ? String(body.recoveryAuthHash) : null);
    if (!first && REGISTRATION === 'invite') users.markInviteUsed(DATA_DIR, invite, user.username);
    const token = newSession(null, SESSION_TTL, { dir, userId: user.id, username: user.username, admin: user.admin });
    return sendJSON(res, 200, { ok: true, admin: user.admin, csrf: sessions.get(token).csrf }, { 'Set-Cookie': sessionCookie(token, req) });
  }

  // login: verify authHash, hand back the vault descriptor to unlock locally.
  if (pathname === '/api/e2e/login' && m === 'POST') {
    const body = await readBody(req);
    if (loginBlocked(req, body.username)) return sendJSON(res, 429, { error: 'too many attempts, try again shortly' });
    const target = e2eTarget(body.username);
    const ok = target && zkvault.verify(target.dir, String(body.authHash || ''));
    if (!ok) { loginFail(req, body.username); return sendJSON(res, 401, { error: 'incorrect username or passphrase' }); }
    loginOk(req, body.username);
    const token = newSession(null, SESSION_TTL, { dir: target.dir, userId: target.user.id, username: target.user.username, admin: target.user.admin });
    return sendJSON(res, 200, { ok: true, vault: zkvault.getVault(target.dir), csrf: sessions.get(token).csrf }, { 'Set-Cookie': sessionCookie(token, req) });
  }

  // Forgot-passphrase recovery (two steps, both gated by the recovery-key
  // credential so the descriptor is never released to an anonymous caller):
  //  begin  → prove the recovery key, receive the vault descriptor to re-wrap;
  //  commit → store the re-wrapped descriptor under the new passphrase + sign in.
  if (pathname === '/api/e2e/recover/begin' && m === 'POST') {
    const body = await readBody(req);
    if (loginBlocked(req, body.username)) return sendJSON(res, 429, { error: 'too many attempts, try again shortly' });
    const target = e2eTarget(body.username);
    if (!target || !zkvault.verifyRecovery(target.dir, String(body.recoveryAuthHash || ''))) { loginFail(req, body.username); return sendJSON(res, 401, { error: 'invalid recovery key' }); }
    return sendJSON(res, 200, { vault: zkvault.getVault(target.dir) });
  }
  if (pathname === '/api/e2e/recover/commit' && m === 'POST') {
    const body = await readBody(req);
    if (loginBlocked(req, body.username)) return sendJSON(res, 429, { error: 'too many attempts, try again shortly' });
    const target = e2eTarget(body.username);
    if (!target || !zkvault.verifyRecovery(target.dir, String(body.recoveryAuthHash || ''))) { loginFail(req, body.username); return sendJSON(res, 401, { error: 'invalid recovery key' }); }
    if (!body.vault || !body.vault.kdf || !body.authHash) return sendJSON(res, 400, { error: 'missing re-wrapped vault descriptor or authHash' });
    loginOk(req, body.username);
    zkvault.setPassphrase(target.dir, body.vault, String(body.authHash)); // keeps the recovery verifier
    const token = newSession(null, SESSION_TTL, { dir: target.dir, userId: target.user.id, username: target.user.username, admin: target.user.admin });
    return sendJSON(res, 200, { ok: true, vault: zkvault.getVault(target.dir), csrf: sessions.get(token).csrf }, { 'Set-Cookie': sessionCookie(token, req) });
  }

  // Google Drive OAuth callback (drive-server). Unauthenticated on purpose: it's
  // a top-level redirect back from Google, and SameSite=Strict wouldn't send the
  // session cookie — so the user is identified by the unguessable `state` set at
  // /api/drive/authorize, not by a cookie.
  if (pathname === '/api/drive/callback' && m === 'GET') {
    const st = pendingDriveOAuth.get(String(query.state || ''));
    pendingDriveOAuth.delete(String(query.state || ''));
    if (!st || st.exp < Date.now() || !query.code) return send(res, 400, 'Drive authorization is invalid or expired — start the connect again.');
    let tok;
    try { tok = await drive.exchangeCode(driveOpts(), String(query.code)); }
    catch (e) { return send(res, 502, 'Drive token exchange failed: ' + e.message); }
    if (!tok || !tok.refresh_token) return send(res, 502, 'Google returned no refresh token. Publish the consent screen to production (access_type=offline + prompt=consent) and try again.');
    saveUserRefreshToken(st.dir, tok.refresh_token);
    return send(res, 302, '', { Location: '/' });
  }

  // ---- everything below requires an unlocked session ----
  const cookies = parseCookies(req);
  const session = getSession(cookies.mn_session);
  if (!session) return sendJSON(res, 401, { error: 'unauthorized' });
  if ((m === 'POST' || m === 'PUT' || m === 'DELETE') && req.headers['x-csrf-token'] !== session.csrf) {
    return sendJSON(res, 403, { error: 'bad or missing CSRF token' });
  }

  if (pathname === '/api/logout' && m === 'POST') {
    sessions.delete(cookies.mn_session);
    return sendJSON(res, 200, { ok: true }, { 'Set-Cookie': 'mn_session=; HttpOnly; Path=/; Max-Age=0; SameSite=Strict' });
  }

  if (pathname === '/api/e2e/vault' && m === 'GET') {
    return sendJSON(res, 200, { vault: zkvault.getVault(session.dir) });
  }

  // passphrase change: the client re-wrapped the same DEK under a new passphrase.
  if (pathname === '/api/e2e/passphrase' && m === 'POST') {
    const body = await readBody(req);
    if (!body.vault || !body.vault.kdf || !body.authHash) return sendJSON(res, 400, { error: 'missing new vault descriptor or authHash' });
    zkvault.setPassphrase(session.dir, body.vault, String(body.authHash));
    return sendJSON(res, 200, { ok: true });
  }

  // ---- Google Drive connect (drive-server stores server-side; drive-hybrid
  //      lets the browser store directly using tokens the server brokers) ----
  const driveMode = E2E_STORAGE === 'drive-server' || E2E_STORAGE === 'drive-hybrid';
  if (pathname === '/api/drive/status' && m === 'GET') {
    return sendJSON(res, 200, { storage: E2E_STORAGE, connected: driveMode ? !!readUserRefreshToken(session.dir) : null });
  }
  // Hand the browser a short-lived Drive access token (drive-hybrid): the server
  // keeps the refresh token; the browser does blob I/O straight to Drive.
  if (pathname === '/api/drive/token' && m === 'GET') {
    if (!driveMode) return sendJSON(res, 400, { error: 'not applicable for this storage mode' });
    const rt = readUserRefreshToken(session.dir);
    if (!rt) return sendJSON(res, 409, { error: 'Google Drive is not connected for this account' });
    try { const tok = await drive.refreshAccessToken(driveOpts(), rt); return sendJSON(res, 200, { access_token: tok.access_token, expires_in: tok.expires_in || 3000 }); }
    catch (e) { return sendJSON(res, 502, { error: 'could not obtain a Drive access token: ' + e.message }); }
  }
  if (pathname === '/api/drive/authorize' && m === 'GET') {
    if (!driveMode) return sendJSON(res, 400, { error: 'Drive connect is only used with a Google Drive storage mode' });
    const state = crypto.randomBytes(18).toString('base64url');
    pendingDriveOAuth.set(state, { dir: session.dir, exp: Date.now() + 10 * 60 * 1000 });
    return sendJSON(res, 200, { url: drive.authorizeUrl(Object.assign(driveOpts(), { state })) });
  }

  // ---- opaque ciphertext blobs (storage backend chosen by E2E_STORAGE) ----
  if (seg[1] === 'e2e' && (seg[2] === 'manifest' || seg[2] === 'blob')) {
    let store;
    try { store = blobstore.blobStoreFor(E2E_STORAGE, session.dir, blobCtx(session)); }
    catch (e) { return sendJSON(res, 500, { error: e.message }); }
    try {
      if (seg[2] === 'manifest' && m === 'GET') return sendJSON(res, 200, { blobs: await store.manifest() });
      if (seg[2] === 'blob' && seg[3]) {
        const id = decodeURIComponent(seg[3]);
        if (m === 'GET') { const b = await store.get(id); return b ? sendJSON(res, 200, b) : sendJSON(res, 404, { error: 'not found' }); }
        if (m === 'PUT') { const body = await readBody(req); return sendJSON(res, 200, await store.put(id, { iv: body.iv, ct: body.ct }, body.ifVersion)); }
        if (m === 'DELETE') { return sendJSON(res, 200, { ok: await store.delete(id) }); }
      }
    } catch (e) {
      if (e.status === 409 && e.current !== undefined) return sendJSON(res, 409, { error: 'version conflict', current: e.current });
      return sendJSON(res, e.status || 400, { error: e.message });
    }
  }

  // ---- admin (reuses the multi-user registry) ----
  if (pathname.startsWith('/api/admin/')) {
    if (!session.admin) return sendJSON(res, 403, { error: 'admin only' });
    if (pathname === '/api/admin/users' && m === 'GET') return sendJSON(res, 200, { users: users.listUsers(DATA_DIR), registration: REGISTRATION });
    if (seg[2] === 'users' && seg[3] && seg[4] === 'disable' && m === 'POST') {
      const uname = decodeURIComponent(seg[3]);
      if (uname === session.username) return sendJSON(res, 409, { error: 'you can’t disable your own account' });
      const disable = (await readBody(req)).disabled !== false;
      const existing = users.findUser(DATA_DIR, uname);
      const r = users.setDisabled(DATA_DIR, uname, disable);
      if (r && disable && existing) revokeUserSessions(existing.id);
      return sendJSON(res, r ? 200 : 404, r ? { ok: true, user: r } : { error: 'no such user' });
    }
    if (seg[2] === 'users' && seg[3] && m === 'DELETE') {
      const uname = decodeURIComponent(seg[3]);
      if (uname === session.username) return sendJSON(res, 409, { error: 'you can’t remove your own account while signed in' });
      const existing = users.findUser(DATA_DIR, uname);
      try { const ok = users.removeUser(DATA_DIR, uname, { purge: query.purge === '1' }); if (ok && existing) revokeUserSessions(existing.id); return sendJSON(res, ok ? 200 : 404, ok ? { ok: true } : { error: 'no such user' }); }
      catch (e) { return sendJSON(res, e.status || 500, { error: e.message }); }
    }
    if (pathname === '/api/admin/invites' && m === 'GET') return sendJSON(res, 200, { invites: users.listInvites(DATA_DIR) });
    if (pathname === '/api/admin/invites' && m === 'POST') return sendJSON(res, 200, { ok: true, invite: users.createInvite(DATA_DIR, session.username, parseFloat((await readBody(req)).ttlHours) || 0) });
    if (seg[2] === 'invites' && seg[3] && m === 'DELETE') { const ok = users.revokeInvite(DATA_DIR, decodeURIComponent(seg[3])); return sendJSON(res, ok ? 200 : 404, ok ? { ok: true } : { error: 'no such invite' }); }
    return sendJSON(res, 404, { error: 'unknown admin route' });
  }

  return sendJSON(res, 404, { error: 'not found' });
}

async function route(s, req, res, pathname, query, session) {
  const m = req.method;
  const seg = pathname.split('/').filter(Boolean); // ['api', ...]

  if (pathname === '/api/settings' && m === 'GET') return s.getSettings();
  if (pathname === '/api/settings' && m === 'PUT') {
    const saved = s.saveSettings(await readBody(req));
    // Apply a changed session lifetime to the live session right away.
    if (session && saved && saved.sessionTtlMinutes != null) {
      const ttl = validTtlMinutes(saved.sessionTtlMinutes);
      if (ttl) { session.ttl = ttl; session.expires = Date.now() + ttl; }
    }
    return saved;
  }

  // templates
  if (pathname === '/api/templates' && m === 'GET') return s.listTemplates();
  if (pathname === '/api/templates' && m === 'POST') return s.createTemplate(await readBody(req));
  if (seg[1] === 'templates' && seg[2]) {
    const id = safeId(seg[2]);
    if (m === 'PUT') return s.updateTemplate(id, await readBody(req));
    if (m === 'DELETE') return s.deleteTemplate(id);
  }

  // workspaces
  if (pathname === '/api/workspaces' && m === 'GET') return s.listWorkspaces();
  if (pathname === '/api/workspaces' && m === 'POST') return s.createWorkspace((await readBody(req)).name);
  if (seg[1] === 'workspaces' && seg[2]) {
    const wsId = safeId(seg[2]);
    if (seg.length === 3 && m === 'PUT') {
      const body = await readBody(req);
      if (body.defaultTemplateId !== undefined) return s.setWorkspaceTemplate(wsId, body.defaultTemplateId);
      return s.renameWorkspace(wsId, body.name);
    }
    if (seg.length === 3 && m === 'DELETE') return s.deleteWorkspace(wsId);
    if (seg[3] === 'notes' && m === 'GET') return s.listNotes(wsId, { sort: query.sort, dir: query.dir });
    if (seg[3] === 'current' && m === 'GET') return s.currentNote(wsId);
    if (seg[3] === 'notes' && seg[4] === 'new' && m === 'POST') return s.createNote(wsId, await readBody(req));
    if (seg[3] === 'reminders' && seg.length === 4 && m === 'GET') return s.listReminders(wsId);
    if (seg[3] === 'reminders' && seg.length === 4 && m === 'POST') return s.addReminder(wsId, await readBody(req));
    if (seg[3] === 'reminders' && seg[4] && seg[5] === 'snooze' && m === 'POST') return s.snoozeReminder(wsId, safeId(seg[4]), (await readBody(req)).until);
    if (seg[3] === 'reminders' && seg[4] && m === 'PUT') return s.updateReminder(wsId, safeId(seg[4]), await readBody(req));
    if (seg[3] === 'reminders' && seg[4] && m === 'DELETE') return s.deleteReminder(wsId, safeId(seg[4]));
    if (seg[3] === 'tasks' && seg.length === 4 && m === 'GET') return s.listTasks(wsId);
    if (seg[3] === 'tasks' && seg.length === 4 && m === 'POST') return s.addTask(wsId, await readBody(req));
    if (seg[3] === 'import' && m === 'POST') return s.importNote(wsId, await readBody(req));
    if (seg[3] === 'export' && m === 'GET') {
      const out = s.exportWorkspaceZip(wsId, query.format);
      send(res, 200, out.body, { 'Content-Type': out.mime, 'Content-Disposition': `attachment; filename="${out.filename}.zip"` });
      return undefined;
    }
  }

  // notes
  if (pathname === '/api/notes/batch' && m === 'POST') {
    const body = await readBody(req);
    return s.batchNotes(String(body.action || ''), body.ids, { workspaceId: body.workspaceId ? safeId(body.workspaceId) : null, tags: body.tags });
  }
  if (seg[1] === 'notes' && seg[2] && seg[2] !== 'batch') {
    const noteId = safeId(seg[2]);
    if (seg.length === 3 && m === 'GET') return s.getNote(noteId);
    if (seg.length === 3 && m === 'PUT') return s.saveNote(noteId, await readBody(req));
    if (seg.length === 3 && m === 'DELETE') return s.deleteNote(noteId);
    if (seg[3] === 'favorite' && m === 'POST') return s.setFavorite(noteId, (await readBody(req)).favorite);
    if (seg[3] === 'move' && m === 'POST') return s.moveNote(noteId, safeId((await readBody(req)).workspaceId));
    if (seg[3] === 'copy' && m === 'POST') return s.copyNote(noteId, (await readBody(req)).workspaceId || null);
    if (seg[3] === 'fork' && m === 'POST') return s.forkNote(noteId, await readBody(req));
    if (seg[3] === 'backlinks' && m === 'GET') return s.backlinks(noteId);
    if (seg[3] === 'versions' && seg.length === 4 && m === 'GET') return s.listVersions(noteId);
    if (seg[3] === 'versions' && seg[4] && seg[5] === 'restore' && m === 'POST') return s.restoreVersion(noteId, parseInt(seg[4], 10));
    if (seg[3] === 'versions' && seg[4] && m === 'GET') return s.getVersion(noteId, parseInt(seg[4], 10));
    if (seg[3] === 'export' && m === 'GET') {
      const out = s.exportNote(noteId, query.format);
      send(res, 200, out.body, { 'Content-Type': out.mime, 'Content-Disposition': `attachment; filename="note-${noteId}.${out.ext}"` });
      return undefined;
    }
    if (seg[3] === 'todos' && seg[4] && m === 'PUT') return s.toggleTodo(noteId, safeId(seg[4]), (await readBody(req)).done);
    if (seg[3] === 'attachments' && seg.length === 4 && m === 'POST') return s.addAttachment(noteId, await readBody(req));
    if (seg[3] === 'attachments' && seg[4] && seg[5] === 'ocr' && m === 'POST') return s.setAttachmentOcr(noteId, safeId(seg[4]), (await readBody(req)).text);
    if (seg[3] === 'attachments' && seg[4] && m === 'GET') {
      const { meta, data } = s.getAttachment(noteId, safeId(seg[4]));
      send(res, 200, data, { 'Content-Type': meta.mime, 'Content-Disposition': `inline; filename="${meta.name.replace(/[^\w.\- ]/g, '_')}"` });
      return undefined;
    }
    if (seg[3] === 'attachments' && seg[4] && seg[5] === 'ocr' && m === 'POST') return s.setAttachmentOcr(noteId, safeId(seg[4]), (await readBody(req)).text);
    if (seg[3] === 'attachments' && seg[4] && m === 'DELETE') return s.deleteAttachment(noteId, safeId(seg[4]));
  }

  // tasks (unified to-do + reminder)
  if (pathname === '/api/tasks' && m === 'GET') return s.globalTasks();
  if (pathname === '/api/tasks/completed' && m === 'GET') return s.completedTasks({ from: query.from, to: query.to });
  if (pathname === '/api/tasks/due' && m === 'POST') return s.dueTaskNotifications();
  if (seg[1] === 'tasks' && seg[2]) {
    const taskId = safeId(seg[2]);
    if (seg.length === 3 && m === 'PUT') return s.updateTask(taskId, await readBody(req));
    if (seg.length === 3 && m === 'DELETE') return s.deleteTask(taskId);
    if (seg[3] === 'complete' && m === 'POST') return s.completeTask(taskId, { noteId: (await readBody(req)).noteId });
    if (seg[3] === 'skip' && m === 'POST') return s.skipTask(taskId);
    if (seg[3] === 'reschedule' && m === 'POST') return s.rescheduleTask(taskId, (await readBody(req)).due);
    if (seg[3] === 'move' && m === 'POST') return s.moveTask(taskId, safeId((await readBody(req)).workspaceId));
    if (seg[3] === 'share' && m === 'POST') {
      const ids = (await readBody(req)).workspaceIds;
      return s.shareTask(taskId, Array.isArray(ids) ? ids.map(safeId) : []);
    }
  }

  // trash
  if (pathname === '/api/trash' && m === 'GET') return s.listTrash();
  if (seg[1] === 'trash' && seg[2] && seg[3] === 'restore' && m === 'POST') return s.restoreNote(safeId(seg[2]));
  if (seg[1] === 'trash' && seg[2] && m === 'DELETE') return s.purgeNote(safeId(seg[2]));

  // favorites, todos, reminders processing, search, integrity
  if (pathname === '/api/favorites' && m === 'GET') return s.listFavorites();
  if (pathname === '/api/todos' && m === 'GET') return s.globalTodos();
  if (pathname === '/api/reminders/process' && m === 'POST') return s.processReminders();
  if (pathname === '/api/inbox/process' && m === 'POST') return s.processInbox();
  if (pathname === '/api/slack/agenda' && m === 'POST') {
    const url = (s.getSettings().slackWebhook || process.env.SLACK_WEBHOOK_URL || '').trim();
    if (!url) throw Object.assign(new Error('no Slack webhook configured (Settings → Slack)'), { status: 400 });
    await slack.postWebhook(url, slack.formatAgenda(s.globalTasks(), todayStr()));
    return { ok: true, posted: true };
  }
  if (pathname === '/api/search' && m === 'GET') return s.search(query.q);
  if (pathname === '/api/tags' && m === 'GET') return s.allTags();
  // LLM knowledge export: a workspace or a tag as Markdown, either one
  // comprehensive file or a ZIP of one file per note.
  if (pathname === '/api/export/llm' && m === 'GET') {
    const scope = query.scope === 'tag' ? 'tag' : 'workspace';
    const mode = query.mode === 'perNote' ? 'perNote' : 'single';
    const out = s.exportLLM({ scope, mode, wsId: query.id ? safeId(query.id) : null, tag: query.tag });
    send(res, 200, out.body, {
      'Content-Type': out.mime + '; charset=utf-8',
      'Content-Disposition': `attachment; filename="${out.filename}.${out.ext}"`,
    });
    return undefined;
  }
  if (pathname === '/api/verify' && m === 'GET') return s.verifyIntegrity();
  if (pathname === '/api/conflicts' && m === 'GET') return s.listConflicts();
  if (pathname === '/api/backup/verify' && m === 'POST') return s.verifyBundle((await readBody(req)).bundle);
  if (pathname === '/api/stats' && m === 'GET') return s.stats();
  if (pathname === '/api/transcribe' && m === 'POST') {
    const body = await readBody(req);
    const cfg = (s.getSettings().transcription) || {};
    const out = await transcribe.transcribe(cfg, { audio: Buffer.from(body.audioB64 || '', 'base64'), mime: body.mime, filename: body.filename });
    return { text: out.text };
  }
  if (pathname === '/api/summarize' && m === 'POST') {
    const body = await readBody(req);
    const cfg = (s.getSettings().summary) || {};
    return summarize.summarize(cfg, { text: String(body.text || ''), title: String(body.title || '') });
  }

  throw Object.assign(new Error('not found'), { status: 404 });
}

// ---- CLI: durable-domain setup & config inspection --------------------
function runCli(argv) {
  const args = argv.slice(2);
  const has = (f) => args.includes(f);
  const val = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : null; };

  if (has('--help') || has('-h')) {
    console.log(`Cove ${APP_VERSION}
Usage: node server.js [options]

  (no options)            Start the server (durable host/port from instance.json + env)
  --port <n>              Run on port <n> for this launch (overrides env/instance).
  --set-port <n>          Pin port <n> durably for THIS data directory, then exit.
  --set-domain <name>     Assign a durable local domain (bare name -> <name>.localhost)
                          and a stable port for THIS data directory, then exit.
                          Combine with --port <n> to pin an explicit port.
  --print-config          Print the resolved host/port/domain for this data directory.
  --verify                Decrypt-check every file and report any corruption.
                          Reads the passphrase from MN_PASSPHRASE, or from stdin.
  --build-viewer          Write a standalone, read-only offline viewer HTML into
                          the data directory (opens on a phone, no server needed).
                          With MN_PASSPHRASE set it also embeds inline images.
  --help                  Show this help.

Environment: DATA_DIR, PORT, HOST, DOMAIN, MAX_BODY, SESSION_TTL, COOKIE_SECURE.
  Server hosting: TLS_CERT, TLS_KEY (built-in HTTPS), TRUST_PROXY, ALLOW_INSECURE,
  MULTIUSER, REGISTRATION (closed|invite|open). See docs/server-hosting.md.
`);
    return true;
  }

  if (has('--print-config')) {
    console.log(JSON.stringify(CFG, null, 2));
    return true;
  }

  if (has('--set-port')) {
    const port = config.validPort(val('--set-port'));
    if (!port) { console.error('Provide a port 1–65535, e.g. --set-port 8080'); process.exitCode = 1; return true; }
    const existing = config.readInstance(DATA_DIR) || {};
    config.writeInstance(DATA_DIR, Object.assign({ name: 'Cove', host: '127.0.0.1', createdAt: new Date().toISOString() }, existing, { port }));
    console.log(`\n  Port pinned to ${port} for this data directory (saved in instance.json).`);
    console.log(`  Every "node server.js" here now uses it. Override once with --port or PORT=.\n`);
    return true;
  }

  if (has('--verify')) {
    if (!vaultExists()) { console.error('Not initialized — no vault in ' + DATA_DIR); process.exitCode = 1; return true; }
    let pass = process.env.MN_PASSPHRASE;
    if (!pass) { try { pass = fs.readFileSync(0, 'utf8').split('\n')[0].trim(); } catch (_e) { pass = ''; } }
    const dek = c.unlockVault(readVault(), String(pass || ''));
    if (!dek) { console.error('Could not unlock: set MN_PASSPHRASE or pipe the passphrase to --verify.'); process.exitCode = 1; return true; }
    const report = new Store(DATA_DIR, dek).verifyIntegrity();
    console.log(`Checked ${report.checked} encrypted files — ${report.ok ? 'all OK ✓' : report.corrupt.length + ' corrupt:'}`);
    for (const c2 of report.corrupt) console.log(`  ✗ ${c2.path}: ${c2.error}`);
    if (!report.ok) process.exitCode = 2;
    return true;
  }

  if (has('--build-viewer')) {
    if (!vaultExists()) { console.error('Not initialized — no vault in ' + DATA_DIR); process.exitCode = 1; return true; }
    let data = null;
    let pass = process.env.MN_PASSPHRASE;
    if (!pass) { try { pass = fs.readFileSync(0, 'utf8').split('\n')[0].trim(); } catch (_e) { pass = ''; } }
    if (pass) {
      const dek = c.unlockVault(readVault(), String(pass));
      if (dek) data = new Store(DATA_DIR, dek).buildViewerData();
    }
    if (!data) { data = viewer.collectData(DATA_DIR); console.log('(no/invalid passphrase — building without inline images)'); }
    const out = viewer.writeViewer(DATA_DIR, data);
    console.log('Offline viewer written: ' + out);
    return true;
  }

  if (has('--set-domain')) {
    const domain = config.normalizeDomain(val('--set-domain'));
    if (!domain) { console.error('Provide a name, e.g. --set-domain notes'); process.exitCode = 1; return true; }
    const existing = config.readInstance(DATA_DIR) || {};
    // Keep an already-pinned port; otherwise default to 3000 (add --port to pick
    // another). Naming an instance no longer silently assigns a high derived port.
    const port = parseInt(val('--port'), 10) || existing.port || config.DEFAULT_PORT;
    config.writeInstance(DATA_DIR, {
      name: existing.name || 'Cove',
      domain, host: existing.host || '127.0.0.1', port,
      createdAt: existing.createdAt || new Date().toISOString(),
    });
    console.log(`\n  Durable domain set for this data directory:\n`);
    console.log(`    URL:   http://${domain}:${port}`);
    console.log(`    Port:  ${port}  (fixed — will not change between restarts)\n`);
    if (domain.endsWith('.localhost')) {
      console.log(`  ${domain} resolves to 127.0.0.1 automatically in modern browsers —`);
      console.log(`  no hosts-file changes needed. Just run "node server.js" and open the URL.\n`);
    } else {
      console.log(`  Add this line to your hosts file so the domain resolves locally:`);
      console.log(`    127.0.0.1   ${domain}`);
      console.log(`  (/etc/hosts on macOS/Linux, C:\\Windows\\System32\\drivers\\etc\\hosts on Windows)\n`);
    }
    return true;
  }
  return false;
}

function startServer() {
  // Refuse to run two instances against the SAME data directory.
  const activeLock = config.readActiveLock(DATA_DIR);
  if (activeLock) {
    console.error(`\n  This data directory is already in use by a running instance`);
    console.error(`  (pid ${activeLock.pid}, http://${CFG.displayHost}:${activeLock.port}).`);
    console.error(`  Open that URL, or start a separate instance with its own DATA_DIR.\n`);
    process.exit(0);
  }

  server.on('error', (err) => {
    if (err.code !== 'EADDRINUSE') { console.error('server error:', err.message); process.exit(1); }
    // Port taken — figure out gracefully whether it's us or another app.
    const opts = { host: '127.0.0.1', port: PORT, path: '/api/health', timeout: 1500 };
    const probe = http.get(opts, (r) => {
      let body = '';
      r.on('data', (d) => (body += d));
      r.on('end', () => {
        let info = null; try { info = JSON.parse(body); } catch (_e) {}
        if (info && info.app === 'meeting-notes') {
          console.error(`\n  Cove ("${info.name}") is already running at ${CFG.url}.`);
          console.error(`  Open it in your browser, or give this instance its own durable domain:`);
          console.error(`    node server.js --set-domain <another-name>\n`);
          process.exit(0); // graceful: it's already up
        } else {
          reportPortBusy();
        }
      });
    });
    probe.on('error', reportPortBusy);
    probe.on('timeout', () => { probe.destroy(); reportPortBusy(); });
  });

  function reportPortBusy() {
    console.error(`\n  Port ${PORT} is already in use by another application.`);
    console.error(`  Run on a different port:      node server.js --port 8080`);
    console.error(`  …or pin one durably:          node server.js --set-port 8080\n`);
    process.exit(1);
  }

  // Safety gate: never expose Cove on a network over plaintext. Binding to a
  // non-loopback address sends the passphrase (and everything else) over the
  // wire, so require TLS — served directly, or terminated by a trusted proxy —
  // unless the operator has explicitly accepted the risk.
  const exposed = !isLoopbackHost(HOST);
  const tlsCovered = TLS_ENABLED || TRUST_PROXY || COOKIE_SECURE === 'always';
  if (exposed && !tlsCovered && !ALLOW_INSECURE) {
    console.error(`\n  Refusing to start: binding to ${HOST}:${PORT} exposes Cove on the network over plain HTTP.`);
    console.error('  Your passphrase and notes would travel unencrypted. Pick one:');
    console.error('    • Serve TLS directly:          TLS_CERT=/path/fullchain.pem TLS_KEY=/path/privkey.pem');
    console.error('    • Terminate TLS at a proxy:    TRUST_PROXY=1 COOKIE_SECURE=always  (behind Caddy/nginx)');
    console.error('    • Override (NOT recommended):  ALLOW_INSECURE=1');
    console.error('  See docs/server-hosting.md.\n');
    process.exit(1);
  }

  // Validate the zero-knowledge storage backend before accepting traffic.
  if (E2E) {
    if (!['disk', 'drive-server', 'drive-hybrid'].includes(E2E_STORAGE)) {
      console.error(`\n  Cannot start in zero-knowledge mode: E2E_STORAGE='${E2E_STORAGE}' is not supported.`);
      console.error('  Use E2E_STORAGE=disk, drive-server, or drive-hybrid. (drive-browser needs no server and is not a server mode.)\n');
      process.exit(1);
    }
    if ((E2E_STORAGE === 'drive-server' || E2E_STORAGE === 'drive-hybrid') && !(DRIVE_CLIENT_ID && DRIVE_CLIENT_SECRET && DRIVE_REDIRECT_URI)) {
      console.error('\n  E2E_STORAGE=drive-server needs DRIVE_CLIENT_ID, DRIVE_CLIENT_SECRET and DRIVE_REDIRECT_URI.');
      console.error('  See docs/google-drive-setup.md.\n');
      process.exit(1);
    }
  }

  server.listen(PORT, HOST, () => {
    config.writeLock(DATA_DIR, PORT);
    startWatcher();
    startAutoBackup();
    if (VIEWER_AUTOWRITE) setTimeout(writeViewerSafe, 3000).unref(); // drop a fresh offline copy shortly after boot
    const scheme = TLS_ENABLED ? 'https' : 'http';
    const shownUrl = TLS_ENABLED ? CFG.url.replace(/^http:/, 'https:') : CFG.url;
    console.log(`\n  Cove ${APP_VERSION} running at  ${shownUrl}`);
    if (CFG.domain) console.log(`  (also reachable at        ${scheme}://${HOST}:${PORT})`);
    console.log(`  Data directory:           ${DATA_DIR}`);
    console.log(`  Mode:                     ${E2E ? `zero-knowledge (E2E) · storage: ${E2E_STORAGE} · registration: ${REGISTRATION}` : (MULTIUSER ? `multi-user (per-account vaults) · registration: ${REGISTRATION}` : 'single local vault')}`);
    console.log(`  Transport:                ${TLS_ENABLED ? 'built-in TLS' : (TRUST_PROXY ? 'HTTP behind a trusted TLS proxy' : 'HTTP (loopback only)')}`);
    if (exposed && !tlsCovered) console.log('  ⚠ exposed on the network WITHOUT TLS (ALLOW_INSECURE) — do not use for real data.');
    if (AUTO_BACKUP_DIR) console.log(`  Auto-backup:              every ${AUTO_BACKUP_HOURS}h → ${AUTO_BACKUP_DIR} (keep ${AUTO_BACKUP_KEEP})`);
    if (VIEWER_AUTOWRITE && !MULTIUSER) console.log(`  Offline viewer:           ${path.join(DATA_DIR, viewer.OUTPUT_NAME)} (open on any device; unlock with your passphrase)`);
    console.log(`  (encrypted at rest — set DATA_DIR to a Drive/Box/Dropbox folder to sync)\n`);
  });

  function startAutoBackup() {
    if (!AUTO_BACKUP_DIR) return;
    const run = () => {
      try {
        const r = backup.runAutoBackup(DATA_DIR, AUTO_BACKUP_DIR, AUTO_BACKUP_KEEP);
        console.log(`auto-backup written: ${path.basename(r.file)}${r.removed.length ? ` (pruned ${r.removed.length})` : ''}`);
      } catch (e) { console.error('auto-backup failed:', e.message); }
    };
    setTimeout(run, 5000).unref(); // first backup shortly after startup
    setInterval(run, AUTO_BACKUP_HOURS * 3600 * 1000).unref();
  }

  // Graceful shutdown: stop accepting new connections and let in-flight requests
  // finish, then exit. A short timeout force-exits if long-lived connections
  // (e.g. the live-sync SSE stream) keep the socket open.
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    writeViewerSafe(); // leave a fresh synced copy behind on stop/restart
    config.clearLock(DATA_DIR);
    try { server.close(() => process.exit(0)); } catch (_e) { process.exit(0); }
    setTimeout(() => process.exit(0), 4000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('exit', () => config.clearLock(DATA_DIR));
}

if (require.main === module) {
  if (!runCli(process.argv)) startServer();
}

module.exports = { server, DATA_DIR, CFG };
