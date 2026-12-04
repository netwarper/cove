'use strict';
/*
 * Cove zero-knowledge — Phase A offline layer: a local cache of the ciphertext
 * blobs, so the client can READ with no network. Backend-agnostic: it wraps any
 * store that implements the blobstore contract (get/put/del/manifest), which is
 * the same contract the server routes, lib/drive.js and e2e-drive-client.js all
 * speak — so it behaves identically across disk / drive-server / drive-hybrid.
 *
 * What it caches is opaque { iv, ct, version } ciphertext — exactly what the
 * server/Drive hold — so the cache is safe at rest with no key involved. The
 * vault descriptor (also non-secret: a KDF descriptor + the DEK wrapped per
 * slot) is cached too, so the app can unlock offline from the passphrase without
 * the server. The DEK itself is NEVER cached here (that's Phase D's device slot).
 *
 * UMD so the caching logic is unit-testable under Node with an in-memory KV and
 * a fake backend; the IndexedDB driver is browser-only.
 */
(function (root, factory) {
  var mod = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = mod;
  if (typeof window !== 'undefined') window.CoveE2ECache = mod;
})(typeof self !== 'undefined' ? self : this, function () {
  var BP = 'b:';     // blob-id key prefix in the KV
  var VKEY = '__vault__';

  // ---- key-value drivers ----
  // In-memory KV (tests, and a graceful fallback when IndexedDB is unavailable
  // — e.g. a private window — so the app still runs, just without persistence).
  function memKV() {
    var m = new Map();
    return {
      get: function (k) { return Promise.resolve(m.has(k) ? m.get(k) : undefined); },
      set: function (k, v) { m.set(k, v); return Promise.resolve(); },
      del: function (k) { m.delete(k); return Promise.resolve(); },
      keys: function () { return Promise.resolve(Array.from(m.keys())); },
      clear: function () { m.clear(); return Promise.resolve(); },
    };
  }

  // IndexedDB-backed KV (browser). One object store, arbitrary string keys.
  function idbKV(dbName) {
    var dbp = null;
    function open() {
      if (dbp) return dbp;
      dbp = new Promise(function (res, rej) {
        var r = indexedDB.open(dbName || 'cove-e2e-cache', 1);
        r.onupgradeneeded = function () { if (!r.result.objectStoreNames.contains('kv')) r.result.createObjectStore('kv'); };
        r.onsuccess = function () { res(r.result); };
        r.onerror = function () { rej(r.error); };
      });
      return dbp;
    }
    function tx(mode, run) {
      return open().then(function (db) {
        return new Promise(function (res, rej) {
          var t = db.transaction('kv', mode);
          var req = run(t.objectStore('kv'));
          t.oncomplete = function () { res(req ? req.result : undefined); };
          t.onerror = function () { rej(t.error); };
          t.onabort = function () { rej(t.error); };
        });
      });
    }
    return {
      get: function (k) { return tx('readonly', function (s) { return s.get(k); }); },
      set: function (k, v) { return tx('readwrite', function (s) { s.put(v, k); return null; }); },
      del: function (k) { return tx('readwrite', function (s) { s.delete(k); return null; }); },
      keys: function () { return tx('readonly', function (s) { return s.getAllKeys(); }); },
      clear: function () { return tx('readwrite', function (s) { s.clear(); return null; }); },
    };
  }

  // Prefer IndexedDB; fall back to memory if it throws or isn't there.
  function openKV(dbName) {
    try { if (typeof indexedDB !== 'undefined' && indexedDB) return idbKV(dbName); } catch (_e) { /* */ }
    return memKV();
  }

  // ---- the caching store ----
  // opts: { backend, kv, online?():bool }. Returns a blobstore-contract store
  // (get/put/del/manifest) plus warm(). Reads prefer the live backend when
  // online and fall back to the cache; every successful read is written through.
  function makeCachingStore(opts) {
    var backend = opts.backend;
    var kv = opts.kv;
    var online = opts.online || function () { return true; };
    function bkey(id) { return BP + id; }
    function cacheSet(id, b) { return kv.set(bkey(id), { iv: b.iv, ct: b.ct, version: b.version || 0 }); }

    var store = {
      async get(id) {
        if (online()) {
          try {
            var b = await backend.get(id);
            if (b) { await cacheSet(id, b); return b; }
            await kv.del(bkey(id)); // gone upstream → drop the stale cache copy
            return null;
          } catch (_e) { /* network fell over → serve from cache */ }
        }
        var c = await kv.get(bkey(id));
        return c || null;
      },
      // Phase A keeps writes online (Phase B adds the offline outbox). The write
      // goes to the backend; on success the cache is updated to the new version.
      async put(id, blob, ifVersion) {
        var r = await backend.put(id, blob, ifVersion); // throws (e.g. 409) → cache untouched
        var ver = r && (r.version != null ? r.version : undefined);
        if (ver != null) await cacheSet(id, { iv: blob.iv, ct: blob.ct, version: ver });
        return r;
      },
      async del(id) {
        var r = await backend.del(id);
        await kv.del(bkey(id));
        return r;
      },
      async manifest() {
        if (online()) { try { return await backend.manifest(); } catch (_e) { /* fall through */ } }
        var ks = await kv.keys();
        var out = [];
        for (var i = 0; i < ks.length; i++) {
          var k = String(ks[i]);
          if (k.indexOf(BP) !== 0) continue;
          var b = await kv.get(k);
          out.push({ id: k.slice(BP.length), version: (b && b.version) || 0 });
        }
        return out;
      },
      // Pull every blob the backend lists into the cache (online), and prune
      // local copies that no longer exist upstream. Returns { cached, pruned }.
      async warm() {
        if (!online()) return { cached: 0, pruned: 0 };
        var m = await backend.manifest();
        var want = {}; var cached = 0;
        for (var i = 0; i < m.length; i++) {
          var id = m[i].id; want[id] = true;
          var have = await kv.get(bkey(id));
          if (!have || have.version !== m[i].version) {
            var b = await backend.get(id);
            if (b) { await cacheSet(id, b); cached++; }
          }
        }
        var pruned = 0; var ks = await kv.keys();
        for (var j = 0; j < ks.length; j++) {
          var k = String(ks[j]);
          if (k.indexOf(BP) === 0 && !want[k.slice(BP.length)]) { await kv.del(k); pruned++; }
        }
        return { cached: cached, pruned: pruned };
      },
    };
    return store;
  }

  // ---- vault descriptor caching (non-secret; enables offline unlock) ----
  function saveVault(kv, vault) { return kv.set(VKEY, vault); }
  function loadVault(kv) { return kv.get(VKEY).then(function (v) { return v || null; }); }

  return { memKV: memKV, idbKV: idbKV, openKV: openKV, makeCachingStore: makeCachingStore, saveVault: saveVault, loadVault: loadVault };
});
