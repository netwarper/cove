'use strict';
/*
 * Browser-side Google Drive blob store for E2E_STORAGE=drive-hybrid. The browser
 * talks to the Drive REST API directly (appDataFolder) using a short-lived
 * access token the server brokers (GET /api/drive/token) — so the ciphertext
 * blobs go straight from this device to the user's own Drive and the server is
 * out of the data path. Mirrors lib/drive.js DriveBlobStore (same blob format
 * and optimistic concurrency); UMD so it's unit-testable under Node.
 */
(function (root, factory) {
  var mod = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = mod;
  if (typeof window !== 'undefined') window.CoveE2EDrive = mod;
})(typeof self !== 'undefined' ? self : this, function () {
  var API = 'https://www.googleapis.com/drive/v3';
  var UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
  var PREFIX = 'cove-blob-';
  function validId(id) { return /^[A-Za-z0-9_-]{1,64}$/.test(String(id || '')); }

  // opts: { getToken(): Promise<string>, apiBase?, uploadBase? }
  function makeDriveStore(opts) {
    var getToken = opts.getToken, api = opts.apiBase || API, up = opts.uploadBase || UPLOAD;
    async function hdr() { return { Authorization: 'Bearer ' + (await getToken()) }; }
    async function jf(url, o) {
      var r = await fetch(url, o); var text = await r.text();
      var body = null; try { body = text ? JSON.parse(text) : null; } catch (_e) { body = text; }
      if (!r.ok) throw Object.assign(new Error('Google Drive: HTTP ' + r.status), { status: r.status, body: body });
      return body;
    }
    function fname(id) { return PREFIX + id + '.json'; }
    async function find(id) {
      var q = new URLSearchParams({ spaces: 'appDataFolder', q: "name='" + fname(id) + "'", fields: 'files(id,name)' });
      var r = await jf(api + '/files?' + q.toString(), { headers: await hdr() });
      return (r && r.files && r.files[0]) || null;
    }
    var store = {
      async get(id) {
        if (!validId(id)) return null;
        var f = await find(id); if (!f) return null;
        var res = await fetch(api + '/files/' + f.id + '?alt=media', { headers: await hdr() });
        if (res.status === 404) return null;
        if (!res.ok) throw Object.assign(new Error('Google Drive: download HTTP ' + res.status), { status: res.status });
        try { return JSON.parse(await res.text()); } catch (_e) { return null; }
      },
      async put(id, blob, ifVersion) {
        if (!validId(id)) throw Object.assign(new Error('invalid blob id'), { status: 400 });
        var f = await find(id);
        var cur = f ? await store.get(id) : null;
        var curV = cur ? (cur.version || 0) : 0;
        if (ifVersion !== undefined && ifVersion !== null && Number(ifVersion) !== curV) throw Object.assign(new Error('version conflict'), { status: 409, current: curV });
        var content = JSON.stringify({ iv: blob.iv, ct: blob.ct, version: curV + 1, updatedAt: Date.now() });
        if (f) {
          await jf(up + '/files/' + f.id + '?uploadType=media&fields=id', { method: 'PATCH', headers: Object.assign(await hdr(), { 'Content-Type': 'application/json' }), body: content });
        } else {
          var bnd = 'cove' + Math.random().toString(36).slice(2);
          var meta = JSON.stringify({ name: fname(id), parents: ['appDataFolder'] });
          var multipart = '--' + bnd + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + meta + '\r\n--' + bnd + '\r\nContent-Type: application/json\r\n\r\n' + content + '\r\n--' + bnd + '--';
          await jf(up + '/files?uploadType=multipart&fields=id', { method: 'POST', headers: Object.assign(await hdr(), { 'Content-Type': 'multipart/related; boundary=' + bnd }), body: multipart });
        }
        return { id: id, version: curV + 1 };
      },
      async del(id) {
        if (!validId(id)) return false;
        var f = await find(id); if (!f) return false;
        var res = await fetch(api + '/files/' + f.id, { method: 'DELETE', headers: await hdr() });
        return res.ok || res.status === 404;
      },
      async manifest() {
        var q = new URLSearchParams({ spaces: 'appDataFolder', fields: 'files(id,name)', pageSize: '1000' });
        var r = await jf(api + '/files?' + q.toString(), { headers: await hdr() });
        var out = [];
        (r.files || []).forEach(function (f) { if (f.name && f.name.indexOf(PREFIX) === 0 && f.name.endsWith('.json')) out.push({ id: f.name.slice(PREFIX.length, -5) }); });
        return out;
      },
    };
    return store;
  }
  return { makeDriveStore: makeDriveStore };
});
