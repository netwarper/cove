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
  var OBKEY = '__outbox__'; // durable queue of offline writes (phase B)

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
    var attBudget = opts.attachmentBudget != null ? opts.attachmentBudget : (25 * 1024 * 1024); // cap attachment ciphertext cached offline
    function bkey(id) { return BP + id; }
    function cacheSet(id, b) { return kv.set(bkey(id), { iv: b.iv, ct: b.ct, version: b.version || 0 }); }
    // ---- outbox (offline writes, phase B) ----
    function obGet() { return kv.get(OBKEY).then(function (a) { return Array.isArray(a) ? a : []; }); }
    function obSet(a) { return kv.set(OBKEY, a); }
    function nextSeq(a) { var m = 0; for (var i = 0; i < a.length; i++) if (a[i].seq > m) m = a[i].seq; return m + 1; }
    // Write locally + queue a put. Coalesces repeated edits of the same blob so
    // the queue holds one pending put per id (keeping the first baseVersion, so
    // conflict detection still compares against the last version we synced).
    async function enqueuePut(id, blob, ifVersion) {
      var cur = await kv.get(bkey(id)); var curV = cur ? (cur.version || 0) : 0;
      await cacheSet(id, { iv: blob.iv, ct: blob.ct, version: curV }); // reflect locally; real version assigned on sync
      var ob = await obGet(); var found = false;
      for (var i = 0; i < ob.length; i++) { if (ob[i].op === 'put' && ob[i].id === id) { ob[i].blob = { iv: blob.iv, ct: blob.ct }; ob[i].ts = Date.now(); found = true; break; } }
      if (!found) ob.push({ seq: nextSeq(ob), op: 'put', id: id, blob: { iv: blob.iv, ct: blob.ct }, baseVersion: (ifVersion != null ? ifVersion : curV), ts: Date.now() });
      await obSet(ob);
      return { id: id, version: curV, queued: true };
    }
    async function enqueueDel(id) {
      var cur = await kv.get(bkey(id)); var curV = cur ? (cur.version || 0) : 0;
      await kv.del(bkey(id));
      var ob = (await obGet()).filter(function (e) { return e.id !== id; }); // supersede any pending put
      ob.push({ seq: nextSeq(ob), op: 'del', id: id, baseVersion: curV, ts: Date.now() });
      await obSet(ob);
      return { id: id, queued: true };
    }

    var store = {
      async get(id) {
        if (online()) {
          try {
            var b = await backend.get(id);
            if (b) { await cacheSet(id, b); return b; }
            // Backend has no such blob. If we have a pending offline put for it
            // (e.g. a note created offline, not yet synced), the cache copy is
            // authoritative — keep it. Otherwise it's gone upstream; evict.
            var ob = await obGet();
            if (ob.some(function (e) { return e.id === id && e.op === 'put'; })) { var p = await kv.get(bkey(id)); return p || null; }
            await kv.del(bkey(id));
            return null;
          } catch (_e) { /* network fell over → serve from cache */ }
        }
        var c = await kv.get(bkey(id));
        return c || null;
      },
      // Online: write through to the backend. Offline (or a network failure):
      // write to the cache and queue the op in the outbox for later sync.
      async put(id, blob, ifVersion) {
        if (online()) {
          try {
            var r = await backend.put(id, blob, ifVersion);
            await cacheSet(id, { iv: blob.iv, ct: blob.ct, version: r.version });
            return r;
          } catch (e) {
            if (e && e.status) throw e; // real HTTP error (incl. 409) → caller decides
            // else a network failure despite online() → fall through to enqueue
          }
        }
        return enqueuePut(id, blob, ifVersion);
      },
      async del(id) {
        if (online()) {
          try { var r = await backend.del(id); await kv.del(bkey(id)); return r; }
          catch (e) { if (e && e.status) throw e; }
        }
        return enqueueDel(id);
      },
      pending: function () { return obGet(); },
      dequeue: function (seq) { return obGet().then(function (ob) { return obSet(ob.filter(function (e) { return e.seq !== seq; })); }); },
      queued: function () { return obGet().then(function (ob) { return ob.length; }); },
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
        // Never overwrite or prune a blob that has a pending offline edit — that
        // edit (or a brand-new offline note not yet on the server) would be lost.
        var ob = await obGet(); var pendingId = {}; ob.forEach(function (e) { pendingId[e.id] = true; });
        var m = await backend.manifest();
        var want = {}; var cached = 0; var attBytes = 0; var skipped = 0;
        for (var i = 0; i < m.length; i++) {
          var id = m[i].id; want[id] = true;
          if (pendingId[id]) continue;
          var isAtt = id.indexOf('att-') === 0;
          var have = await kv.get(bkey(id));
          if (!have || have.version !== m[i].version) {
            var b = await backend.get(id);
            if (b) {
              // Attachments are budgeted so a big vault can't blow the device
              // quota; essential blobs (index/notes/tasks) are always cached.
              if (isAtt) { var sz = (b.ct ? b.ct.length : 0); if (attBytes + sz > attBudget) { skipped++; continue; } attBytes += sz; }
              await cacheSet(id, b); cached++;
            }
          } else if (isAtt) { attBytes += (have.ct ? have.ct.length : 0); }
        }
        var pruned = 0; var ks = await kv.keys();
        for (var j = 0; j < ks.length; j++) {
          var k = String(ks[j]);
          if (k.indexOf(BP) !== 0) continue;
          var bid = k.slice(BP.length);
          if (!want[bid] && !pendingId[bid]) { await kv.del(k); pruned++; }
        }
        return { cached: cached, pruned: pruned, skipped: skipped };
      },
    };
    return store;
  }

  // ---- vault descriptor caching (non-secret; enables offline unlock) ----
  function saveVault(kv, vault) { return kv.set(VKEY, vault); }
  function loadVault(kv) { return kv.get(VKEY).then(function (v) { return v || null; }); }

  // ---- device slot (phase D/E): the biometric/PIN-wrapped unlock slot, stored
  // ONLY on this device (never on the server). rec = { credentialId, slot:{iv,ct} }.
  // Hardened with a TTL (re-auth with the passphrase after a while) and a
  // wipe-after-N-failed-unlocks guard.
  var DKEY = '__device__';
  var DEVICE_TTL_MS = 14 * 24 * 60 * 60 * 1000; // 14 days
  var DEVICE_MAX_FAILS = 5;
  function saveDeviceSlot(kv, rec) { return kv.set(DKEY, Object.assign({ createdAt: Date.now(), fails: 0 }, rec)); }
  function loadDeviceSlot(kv, maxAgeMs) {
    return kv.get(DKEY).then(function (v) {
      if (!v) return null;
      if (v.createdAt && (Date.now() - v.createdAt) > (maxAgeMs || DEVICE_TTL_MS)) { kv.del(DKEY); return null; } // expired → passphrase
      return v;
    });
  }
  function clearDeviceSlot(kv) { return kv.del(DKEY); }
  // A failed biometric/PIN unlock: count it; wipe the slot after too many
  // (then the passphrase is required). Returns { wiped, remaining }.
  async function recordDeviceFailure(kv, maxFails) {
    var v = await kv.get(DKEY); if (!v) return { wiped: true, remaining: 0 };
    v.fails = (v.fails || 0) + 1;
    var cap = maxFails || DEVICE_MAX_FAILS;
    if (v.fails >= cap) { await kv.del(DKEY); return { wiped: true, remaining: 0 }; }
    await kv.set(DKEY, v); return { wiped: false, remaining: cap - v.fails };
  }
  async function recordDeviceSuccess(kv) { var v = await kv.get(DKEY); if (v && v.fails) { v.fails = 0; await kv.set(DKEY, v); } }

  return {
    memKV: memKV, idbKV: idbKV, openKV: openKV, makeCachingStore: makeCachingStore,
    saveVault: saveVault, loadVault: loadVault,
    saveDeviceSlot: saveDeviceSlot, loadDeviceSlot: loadDeviceSlot, clearDeviceSlot: clearDeviceSlot,
    recordDeviceFailure: recordDeviceFailure, recordDeviceSuccess: recordDeviceSuccess,
  };
});
