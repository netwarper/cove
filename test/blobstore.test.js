'use strict';
/* Opaque ciphertext blob store (lib/blobstore). */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DiskBlobStore, blobStoreFor, validId } = require('../lib/blobstore');
const { harness } = require('./helpers');

const t = harness('blobstore');
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mn-blob-'));

try {
  // id validation (anti-traversal)
  t.eq(validId('note_01-AZ'), true, 'accepts safe ids');
  t.eq(validId('../etc/passwd'), false, 'rejects path traversal');
  t.eq(validId('a/b'), false, 'rejects slashes');
  t.eq(validId(''), false, 'rejects empty');
  t.eq(validId('x'.repeat(65)), false, 'rejects over-long ids');

  const s = new DiskBlobStore(DIR);
  t.eq(s.get('missing'), null, 'missing blob is null');
  t.eq(s.manifest().length, 0, 'empty manifest initially');

  // put + get
  const r1 = s.put('index', { iv: 'AAAA', ct: 'ENCRYPTED1' });
  t.eq(r1.version, 1, 'first put is version 1');
  const g1 = s.get('index');
  t.eq(g1.ct, 'ENCRYPTED1', 'round-trips the ciphertext');
  t.eq(g1.version, 1, 'stores the version');

  // bad input rejected
  t.ok((() => { try { s.put('x/y', { iv: 'a', ct: 'b' }); return false; } catch (e) { return e.status === 400; } })(), 'rejects bad id on put');
  t.ok((() => { try { s.put('ok', { iv: 'a' }); return false; } catch (e) { return e.status === 400; } })(), 'rejects a blob missing ct');

  // optimistic concurrency
  const r2 = s.put('index', { iv: 'BBBB', ct: 'ENCRYPTED2' }, 1); // expect current version 1
  t.eq(r2.version, 2, 'put with correct ifVersion bumps to 2');
  t.ok((() => { try { s.put('index', { iv: 'C', ct: 'C' }, 1); return false; } catch (e) { return e.status === 409 && e.current === 2; } })(), 'stale ifVersion is a 409 with the current version');
  const r3 = s.put('index', { iv: 'DDDD', ct: 'ENCRYPTED3' }); // no ifVersion → force write
  t.eq(r3.version, 3, 'put without ifVersion always writes');

  // manifest + delete
  s.put('note-1', { iv: 'n', ct: 'N' });
  const man = s.manifest().reduce((m, e) => (m[e.id] = e.version, m), {});
  t.eq(man['index'], 3, 'manifest reports index version');
  t.eq(man['note-1'], 1, 'manifest lists all blobs');
  t.eq(s.delete('note-1'), true, 'delete returns true');
  t.eq(s.get('note-1'), null, 'deleted blob is gone');

  // factory
  t.ok(blobStoreFor('disk', DIR) instanceof DiskBlobStore, 'factory builds a disk store');
  t.ok(!!blobStoreFor('drive-server', DIR, { driveOpts: {}, getRefreshToken: () => null, tokenCache: new Map() }), 'factory builds a drive-server store');
  t.ok((() => { try { blobStoreFor('drive-hybrid', DIR); return false; } catch (_e) { return true; } })(), 'drive-hybrid has no server-side store (client phase)');
  t.ok((() => { try { blobStoreFor('bogus', DIR); return false; } catch (_e) { return true; } })(), 'unknown backend throws');
} catch (ex) {
  t.ok(false, 'unexpected exception: ' + ex.stack);
} finally {
  fs.rmSync(DIR, { recursive: true, force: true });
  t.done();
}
