'use strict';

/*
 * Google Drive REST + OAuth helpers, and a Drive-backed blob store for
 * zero-knowledge mode — all over plain HTTPS `fetch`, no Google SDK and no
 * filesystem mount. Blobs are stored as files in the user's hidden per-app
 * `appDataFolder` (scope `drive.appdata`), so Cove can touch only its own files
 * and everything it writes is ciphertext.
 *
 * Endpoint base URLs are overridable so tests can point at a mock Google.
 */

const { validId } = require('./blobstore');

const DEFAULTS = {
  authBase: 'https://accounts.google.com/o/oauth2/v2/auth',
  tokenBase: 'https://oauth2.googleapis.com/token',
  apiBase: 'https://www.googleapis.com/drive/v3',
  uploadBase: 'https://www.googleapis.com/upload/drive/v3',
  scope: 'https://www.googleapis.com/auth/drive.appdata',
};
function cfg(o) { return Object.assign({}, DEFAULTS, o || {}); }
function authHeader(token) { return { Authorization: 'Bearer ' + token }; }

async function jsonFetch(url, opts) {
  const res = await fetch(url, opts);
  const text = await res.text();
  let body = null; try { body = text ? JSON.parse(text) : null; } catch (_e) { body = text; }
  if (!res.ok) {
    const msg = (body && (body.error_description || (body.error && (body.error.message || body.error)))) || ('HTTP ' + res.status);
    throw Object.assign(new Error('Google Drive: ' + msg), { status: res.status, body });
  }
  return body;
}

// ---- OAuth 2.0 (Authorization Code; PKCE for public clients, secret for confidential) ----
function authorizeUrl(o) {
  const c = cfg(o);
  const p = new URLSearchParams({
    client_id: o.clientId, redirect_uri: o.redirectUri, response_type: 'code',
    scope: c.scope, access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true',
  });
  if (o.state) p.set('state', o.state);
  if (o.codeChallenge) { p.set('code_challenge', o.codeChallenge); p.set('code_challenge_method', 'S256'); }
  return c.authBase + '?' + p.toString();
}
async function exchangeCode(o, code, codeVerifier) {
  const c = cfg(o);
  const body = new URLSearchParams({ client_id: o.clientId, code, grant_type: 'authorization_code', redirect_uri: o.redirectUri });
  if (o.clientSecret) body.set('client_secret', o.clientSecret);
  if (codeVerifier) body.set('code_verifier', codeVerifier);
  return jsonFetch(c.tokenBase, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString() });
}
async function refreshAccessToken(o, refreshToken) {
  const c = cfg(o);
  const body = new URLSearchParams({ client_id: o.clientId, refresh_token: refreshToken, grant_type: 'refresh_token' });
  if (o.clientSecret) body.set('client_secret', o.clientSecret);
  return jsonFetch(c.tokenBase, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString() });
}

// ---- appDataFolder file ops ----
async function listFiles(token, o) {
  const c = cfg(o);
  const p = new URLSearchParams({ spaces: 'appDataFolder', fields: 'files(id,name)', pageSize: '1000' });
  const r = await jsonFetch(c.apiBase + '/files?' + p.toString(), { headers: authHeader(token) });
  return (r && r.files) || [];
}
async function findFile(token, name, o) {
  const c = cfg(o);
  const p = new URLSearchParams({ spaces: 'appDataFolder', q: "name='" + String(name).replace(/'/g, "\\'") + "'", fields: 'files(id,name)' });
  const r = await jsonFetch(c.apiBase + '/files?' + p.toString(), { headers: authHeader(token) });
  return (r && r.files && r.files[0]) || null;
}
async function download(token, id, o) {
  const c = cfg(o);
  const res = await fetch(c.apiBase + '/files/' + id + '?alt=media', { headers: authHeader(token) });
  if (res.status === 404) return null;
  if (!res.ok) throw Object.assign(new Error('Google Drive: download HTTP ' + res.status), { status: res.status });
  return res.text();
}
async function createFile(token, name, content, o) {
  const c = cfg(o);
  const boundary = 'cove' + Math.random().toString(36).slice(2);
  const meta = { name, parents: ['appDataFolder'] };
  const body = '--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + JSON.stringify(meta)
    + '\r\n--' + boundary + '\r\nContent-Type: application/json\r\n\r\n' + content + '\r\n--' + boundary + '--';
  return jsonFetch(c.uploadBase + '/files?uploadType=multipart&fields=id', {
    method: 'POST', headers: Object.assign(authHeader(token), { 'Content-Type': 'multipart/related; boundary=' + boundary }), body,
  });
}
async function updateFile(token, id, content, o) {
  const c = cfg(o);
  return jsonFetch(c.uploadBase + '/files/' + id + '?uploadType=media&fields=id', {
    method: 'PATCH', headers: Object.assign(authHeader(token), { 'Content-Type': 'application/json' }), body: content,
  });
}
async function deleteFile(token, id, o) {
  const c = cfg(o);
  const res = await fetch(c.apiBase + '/files/' + id, { method: 'DELETE', headers: authHeader(token) });
  if (!res.ok && res.status !== 404) throw Object.assign(new Error('Google Drive: delete HTTP ' + res.status), { status: res.status });
  return true;
}

// ---- Drive-backed blob store (implements the lib/blobstore contract, async) ----
// `ctx` = { driveOpts, getRefreshToken(): string|null, tokenCache: Map }.
const BLOB_PREFIX = 'cove-blob-';
class DriveBlobStore {
  constructor(ctx) { this.opts = ctx.driveOpts; this.getRefreshToken = ctx.getRefreshToken; this.cache = ctx.tokenCache || new Map(); }
  _name(id) { return BLOB_PREFIX + id + '.json'; }
  async _token() {
    const rt = this.getRefreshToken();
    if (!rt) throw Object.assign(new Error('Google Drive is not connected for this account'), { status: 409 });
    const hit = this.cache.get(rt);
    if (hit && hit.exp > Date.now() + 15000) return hit.token;
    const r = await refreshAccessToken(this.opts, rt);
    if (!r || !r.access_token) throw Object.assign(new Error('could not obtain a Drive access token'), { status: 502 });
    this.cache.set(rt, { token: r.access_token, exp: Date.now() + ((r.expires_in || 3000) * 1000) });
    return r.access_token;
  }
  async get(id) {
    if (!validId(id)) return null;
    const t = await this._token();
    const f = await findFile(t, this._name(id), this.opts);
    if (!f) return null;
    const body = await download(t, f.id, this.opts);
    try { return JSON.parse(body); } catch (_e) { return null; }
  }
  async put(id, blob, ifVersion) {
    if (!validId(id)) throw Object.assign(new Error('invalid blob id'), { status: 400 });
    if (!blob || typeof blob.iv !== 'string' || typeof blob.ct !== 'string') throw Object.assign(new Error('a blob needs { iv, ct }'), { status: 400 });
    const t = await this._token();
    const f = await findFile(t, this._name(id), this.opts);
    const cur = f ? await this.get(id) : null;
    const curV = cur ? (cur.version || 0) : 0;
    if (ifVersion !== undefined && ifVersion !== null && Number(ifVersion) !== curV) throw Object.assign(new Error('version conflict'), { status: 409, current: curV });
    const content = JSON.stringify({ iv: blob.iv, ct: blob.ct, version: curV + 1, updatedAt: Date.now() });
    if (f) await updateFile(t, f.id, content, this.opts); else await createFile(t, this._name(id), content, this.opts);
    return { id, version: curV + 1 };
  }
  async delete(id) {
    if (!validId(id)) return false;
    const t = await this._token();
    const f = await findFile(t, this._name(id), this.opts);
    if (!f) return false;
    await deleteFile(t, f.id, this.opts);
    return true;
  }
  async manifest() {
    const t = await this._token();
    const files = await listFiles(t, this.opts);
    const out = [];
    for (const f of files) {
      if (!f.name || f.name.indexOf(BLOB_PREFIX) !== 0 || !f.name.endsWith('.json')) continue;
      const id = f.name.slice(BLOB_PREFIX.length, -5);
      let v = 0; try { const b = await download(t, f.id, this.opts); v = (JSON.parse(b).version) || 0; } catch (_e) { /* skip */ }
      out.push({ id, version: v });
    }
    return out;
  }
}

module.exports = {
  DEFAULTS, authorizeUrl, exchangeCode, refreshAccessToken,
  listFiles, findFile, download, createFile, updateFile, deleteFile,
  DriveBlobStore, BLOB_PREFIX,
};
