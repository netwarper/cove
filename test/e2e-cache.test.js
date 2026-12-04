'use strict';
/* public/js/e2e-cache.js — the Phase A offline blob cache. Logic is exercised
 * under Node with an in-memory KV and a fake backend that implements the same
 * blobstore contract (get/put/del/manifest) + a toggleable online flag. */
const C = require('../public/js/e2e-cache');
const { harness } = require('./helpers');

const t = harness('e2e-cache');

// A fake backend matching the blobstore contract, with a network on/off switch.
function fakeBackend() {
  const m = new Map(); // id -> { iv, ct, version }
  const api = {
    up: true,
    _throwIfDown() { if (!api.up) throw Object.assign(new Error('offline'), { offline: true }); },
    async get(id) { api._throwIfDown(); return m.has(id) ? Object.assign({}, m.get(id)) : null; },
    async put(id, blob, ifVersion) {
      api._throwIfDown();
      const cur = m.get(id); const curV = cur ? cur.version : 0;
      if (ifVersion !== undefined && ifVersion !== null && Number(ifVersion) !== curV) throw Object.assign(new Error('conflict'), { status: 409, current: curV });
      const next = { iv: blob.iv, ct: blob.ct, version: curV + 1 }; m.set(id, next); return { id, version: next.version };
    },
    async del(id) { api._throwIfDown(); return m.delete(id); },
    async manifest() { api._throwIfDown(); return [...m.entries()].map(([id, b]) => ({ id, version: b.version })); },
    // test helpers (bypass the "network")
    _seed(id, blob) { const curV = (m.get(id) || {}).version || 0; m.set(id, { iv: blob.iv, ct: blob.ct, version: curV + 1 }); },
    _raw(id) { return m.get(id); },
  };
  return api;
}

(async () => {
  try {
    // --- warm() pulls everything into the cache, then offline reads serve it ---
    let be = fakeBackend();
    be._seed('index', { iv: 'i', ct: 'I' });
    be._seed('note-1', { iv: 'a', ct: 'A' });
    be._seed('tasks', { iv: 't', ct: 'T' });
    let kv = C.memKV();
    let online = true;
    const store = C.makeCachingStore({ backend: be, kv, online: () => online });

    let w = await store.warm();
    t.eq(w.cached, 3, 'warm cached all three blobs');
    t.eq((await kv.keys()).filter((k) => k.startsWith('b:')).length, 3, 'three blobs now in the KV');

    // go offline: reads come from the cache
    online = false;
    t.eq((await store.get('note-1')).ct, 'A', 'offline read served from cache');
    const man = (await store.manifest()).map((x) => x.id).sort();
    t.eq(man.join(','), 'index,note-1,tasks', 'offline manifest comes from the cache');
    t.eq(await store.get('missing'), null, 'offline read of an uncached blob is null');

    // --- write-through: an online read refreshes the cache ---
    online = true;
    be._seed('note-1', { iv: 'a2', ct: 'A2' }); // upstream now v2
    t.eq((await store.get('note-1')).ct, 'A2', 'online get returns the fresh blob');
    online = false;
    t.eq((await store.get('note-1')).ct, 'A2', 'cache was written through to the new version');

    // --- online get falls back to cache when the network throws ---
    online = true; be.up = false;
    t.eq((await store.get('index')).ct, 'I', 'network failure falls back to the cached copy');
    t.eq((await store.manifest()).length, 3, 'manifest falls back to cache on network failure');
    be.up = true;

    // --- a blob deleted upstream is evicted from the cache on next online get ---
    await be.del('tasks');
    t.eq(await store.get('tasks'), null, 'deleted-upstream blob reads null online');
    online = false;
    t.eq(await store.get('tasks'), null, 'and is gone from the cache too');
    online = true;

    // --- put() goes to the backend and refreshes the cache to the new version ---
    const r = await store.put('note-1', { iv: 'a3', ct: 'A3' }, 2);
    t.eq(r.version, 3, 'put returns the new version');
    online = false;
    t.eq((await store.get('note-1')).version, 3, 'cache reflects the written version offline');
    online = true;

    // --- put conflict (409) propagates and leaves the cache untouched ---
    let conflict = false;
    try { await store.put('note-1', { iv: 'x', ct: 'y' }, 1); } catch (e) { conflict = e.status === 409; }
    t.ok(conflict, 'stale put throws 409');
    online = false;
    t.eq((await store.get('note-1')).ct, 'A3', 'cache unchanged after a conflicted put');
    online = true;

    // --- warm() prunes cache entries that no longer exist upstream ---
    be = fakeBackend(); be._seed('index', { iv: 'i', ct: 'I' }); // fresh backend with only 'index'
    const store2 = C.makeCachingStore({ backend: be, kv, online: () => online });
    w = await store2.warm();
    t.ok(w.pruned >= 1, 'warm pruned blobs gone upstream');
    online = false;
    t.eq(await store2.get('note-1'), null, 'pruned blob is no longer cached');
    t.eq((await store2.get('index')).ct, 'I', 'surviving blob still cached');
    online = true;

    // --- vault descriptor caching (enables offline unlock) ---
    const vkv = C.memKV();
    t.eq(await C.loadVault(vkv), null, 'no cached vault initially');
    await C.saveVault(vkv, { v: 1, kdf: { salt: 's' }, slots: { pass: {}, recovery: {} } });
    const v = await C.loadVault(vkv);
    t.ok(v && v.slots && v.slots.pass, 'vault descriptor round-trips through the cache');

    // --- outbox: offline writes queue + cache locally (phase B) ---
    const obe = fakeBackend(); obe._seed('index', { iv: 'i', ct: 'I' });
    const obkv = C.memKV(); let obOnline = true;
    const os = C.makeCachingStore({ backend: obe, kv: obkv, online: () => obOnline });
    await os.warm();
    obOnline = false;
    const pr = await os.put('note-x', { iv: 'nx', ct: 'NX' });        // create offline
    t.ok(pr.queued, 'offline put reports queued');
    t.eq((await os.get('note-x')).ct, 'NX', 'offline-created blob is readable from the cache');
    t.eq(await os.queued(), 1, 'one op queued');
    await os.put('note-x', { iv: 'nx2', ct: 'NX2' });                 // edit again offline
    t.eq(await os.queued(), 1, 'repeated edits of one blob coalesce to a single queued op');
    const q = await os.pending();
    t.eq(q[0].blob.ct, 'NX2', 'the queued op holds the latest ciphertext');
    await os.put('index', { iv: 'i2', ct: 'I2' }, 1);                 // offline edit of index
    t.eq(await os.queued(), 2, 'a second blob adds a second op');

    // warm() while online must not clobber/prune pending offline work
    obOnline = true;
    await os.warm();
    t.eq((await os.get('note-x')).ct, 'NX2', 'warm kept the pending offline note (not pruned)');
    obOnline = false;

    // dequeue + offline delete supersedes a pending put
    const seq0 = (await os.pending())[0].seq;
    await os.dequeue(seq0);
    t.eq(await os.queued(), 1, 'dequeue removes an op');
    await os.del('index');
    const q2 = await os.pending();
    t.ok(q2.every((e) => !(e.op === 'put' && e.id === 'index')) && q2.some((e) => e.op === 'del' && e.id === 'index'), 'offline delete supersedes a pending put for the same id');
    t.eq(await os.get('index'), null, 'deleted-offline blob is gone from the cache');

    // --- device slot storage (phase D) ---
    const dkv = C.memKV();
    t.eq(await C.loadDeviceSlot(dkv), null, 'no device slot initially');
    await C.saveDeviceSlot(dkv, { credentialId: 'cred1', slot: { iv: 'IV', ct: 'CT' } });
    const ds = await C.loadDeviceSlot(dkv);
    t.ok(ds && ds.credentialId === 'cred1' && ds.slot.ct === 'CT', 'device slot round-trips');
    await C.clearDeviceSlot(dkv);
    t.eq(await C.loadDeviceSlot(dkv), null, 'device slot cleared');

    // TTL: an old slot is not returned (and is wiped) → passphrase required
    await C.saveDeviceSlot(dkv, { credentialId: 'c', slot: { iv: 'a', ct: 'b' } });
    t.ok(await C.loadDeviceSlot(dkv), 'fresh device slot loads');
    t.eq(await C.loadDeviceSlot(dkv, -1), null, 'expired device slot (past TTL) is not returned');
    t.eq(await C.loadDeviceSlot(dkv), null, 'and the expired slot was wiped');

    // wipe-after-N-failures
    await C.saveDeviceSlot(dkv, { credentialId: 'c', slot: { iv: 'a', ct: 'b' } });
    let r1 = await C.recordDeviceFailure(dkv, 3);
    t.ok(!r1.wiped && r1.remaining === 2, 'first failure leaves 2 attempts');
    await C.recordDeviceFailure(dkv, 3);
    const r3 = await C.recordDeviceFailure(dkv, 3);
    t.ok(r3.wiped, 'the device slot is wiped after the failure cap');
    t.eq(await C.loadDeviceSlot(dkv), null, 'wiped slot is gone — passphrase now required');
    // a success resets the failure count
    await C.saveDeviceSlot(dkv, { credentialId: 'c', slot: { iv: 'a', ct: 'b' } });
    await C.recordDeviceFailure(dkv, 3);
    await C.recordDeviceSuccess(dkv);
    const after = await C.loadDeviceSlot(dkv);
    t.eq(after.fails, 0, 'a successful unlock resets the failure count');

    // attachment caching budget: essentials always cached, big attachments skipped
    const abe = fakeBackend();
    abe._seed('index', { iv: 'i', ct: 'I' });
    abe._seed('note-1', { iv: 'n', ct: 'N' });
    abe._seed('att-small', { iv: 's', ct: 'x'.repeat(10) });
    abe._seed('att-big', { iv: 'b', ct: 'y'.repeat(500) });
    const abkv = C.memKV();
    const abstore = C.makeCachingStore({ backend: abe, kv: abkv, online: () => true, attachmentBudget: 50 });
    const wa = await abstore.warm();
    t.ok(wa.skipped >= 1, 'warm skipped an over-budget attachment');
    t.ok(await abkv.get('b:index'), 'index cached despite the attachment budget');
    t.ok(await abkv.get('b:note-1'), 'note cached despite the attachment budget');
    t.ok(await abkv.get('b:att-small'), 'the small attachment fit in the budget');
    t.eq(await abkv.get('b:att-big'), undefined, 'the big attachment was skipped (over budget)');

    // --- openKV falls back to memory when IndexedDB is absent (Node) ---
    const kv2 = C.openKV('x');
    await kv2.set('k', { ok: 1 });
    t.eq((await kv2.get('k')).ok, 1, 'openKV returns a working KV under Node (memory fallback)');
  } catch (ex) {
    t.ok(false, 'unexpected exception: ' + (ex && ex.stack || ex));
  } finally {
    t.done();
  }
})();
