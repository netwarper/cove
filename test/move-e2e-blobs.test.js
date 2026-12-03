'use strict';
/* scripts/move-e2e-blobs.js — the blob mover. Exercises the store-to-store copy
 * engine disk<->disk and (via a mock Google) disk<->Drive, plus --delete-source,
 * --dry-run, and the shared lib/e2e-secret refresh-token round-trip. */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { DiskBlobStore } = require('../lib/blobstore');
const drive = require('../lib/drive');
const esec = require('../lib/e2e-secret');
const { moveBlobs } = require('../scripts/move-e2e-blobs');
const { harness } = require('./helpers');

const t = harness('move-e2e-blobs');

function tmp(label) { return fs.mkdtempSync(path.join(os.tmpdir(), 'cove-' + label + '-')); }
function rmrf(d) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_e) { /* */ } }

// A tiny mock of Google's token + Drive appDataFolder REST surface, matching
// what lib/drive.js calls (same shape the Drive tests use).
function mockGoogle() {
  const files = new Map(); let n = 0;
  const readBody = (req) => new Promise((r) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => r(Buffer.concat(c).toString('utf8'))); });
  const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  const srv = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://mock'); const p = u.pathname;
    if (p === '/token' && req.method === 'POST') return json(res, 200, { access_token: 'tok', expires_in: 3600 });
    if (p === '/files' && req.method === 'GET') {
      const q = u.searchParams.get('q') || ''; const m = /name='([^']*)'/.exec(q);
      let list = [...files.values()]; if (m) list = list.filter((f) => f.name === m[1]);
      return json(res, 200, { files: list.map((f) => ({ id: f.id, name: f.name })) });
    }
    const md = /^\/files\/([^/?]+)$/.exec(p);
    if (md && req.method === 'GET' && u.searchParams.get('alt') === 'media') { const f = files.get(md[1]); if (!f) return json(res, 404, {}); res.writeHead(200); return res.end(f.content); }
    if (md && req.method === 'DELETE') { files.delete(md[1]); res.writeHead(204); return res.end(); }
    if (md && req.method === 'PATCH') { const body = await readBody(req); const f = files.get(md[1]); if (f) f.content = body; return json(res, 200, { id: md[1] }); }
    if (p === '/files' && req.method === 'POST') {
      const body = await readBody(req); const b = /boundary=([^;]+)/.exec(req.headers['content-type'] || ''); const bnd = b ? b[1] : '';
      let name = '?', content = '{}';
      body.split('--' + bnd).forEach((part) => { const i = part.indexOf('\r\n\r\n'); if (i < 0) return; const payload = part.slice(i + 4).replace(/\r\n$/, ''); try { const j = JSON.parse(payload); if (j.name) name = j.name; else if (j.iv || j.ct || j.version !== undefined) content = payload; } catch (_e) { /* */ } });
      const id = 'f' + (++n); files.set(id, { id, name, content }); return json(res, 200, { id });
    }
    json(res, 404, {});
  });
  return srv;
}

function driveStore(base) {
  return new drive.DriveBlobStore({
    driveOpts: { clientId: 'x', clientSecret: 'y', redirectUri: 'z', apiBase: base, uploadBase: base, tokenBase: base + '/token' },
    getRefreshToken: () => 'refresh', tokenCache: new Map(),
  });
}

(async () => {
  // --- the shared refresh-token helper round-trips (the mover relies on this) ---
  const secDir = tmp('sec'); const userDir = path.join(secDir, 'users', 'u1');
  esec.saveRefreshToken(secDir, userDir, 'my-refresh-token');
  t.eq(esec.readRefreshToken(secDir, userDir), 'my-refresh-token', 'refresh token encrypts + decrypts via the shared secret');
  t.ok(!/my-refresh-token/.test(fs.readFileSync(path.join(userDir, 'drive-token.enc'), 'utf8')), 'the stored token file is ciphertext, not plaintext');
  t.eq(esec.readRefreshToken(tmp('other'), userDir), null, 'a different instance secret cannot read the token');

  const srv = mockGoogle();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const gbase = 'http://127.0.0.1:' + srv.address().port;

  try {
    // seed a disk vault with three blobs
    const d1 = tmp('disk1');
    const disk = new DiskBlobStore(d1);
    disk.put('index', { iv: 'IVi', ct: 'CTi' });
    disk.put('note-aaa', { iv: 'IVa', ct: 'CTa' });
    disk.put('tasks', { iv: 'IVt', ct: 'CTt' });

    // --- disk -> disk (engine sanity, no Drive) ---
    const d2 = tmp('disk2');
    const disk2 = new DiskBlobStore(d2);
    let r = await moveBlobs({ src: disk, dst: disk2 });
    t.eq(r.copied, 3, 'disk->disk copied all three');
    t.eq(disk2.get('note-aaa').ct, 'CTa', 'ciphertext preserved across the copy');
    t.eq((await disk.manifest()).length, 3, 'copy leaves the source intact');

    // --- disk -> Drive (mock) ---
    const gd = driveStore(gbase);
    r = await moveBlobs({ src: disk, dst: gd });
    t.eq(r.copied, 3, 'disk->drive copied all three');
    const onDrive = (await gd.manifest()).map((x) => x.id).sort();
    t.eq(onDrive.join(','), 'index,note-aaa,tasks', 'all blobs now present in (mock) Drive');
    t.eq((await gd.get('tasks')).ct, 'CTt', 'ciphertext round-trips disk->Drive');

    // --- Drive -> disk (mock), into a fresh dir ---
    const d3 = tmp('disk3');
    const disk3 = new DiskBlobStore(d3);
    r = await moveBlobs({ src: gd, dst: disk3 });
    t.eq(r.copied, 3, 'drive->disk copied all three back');
    t.eq(disk3.get('index').ct, 'CTi', 'ciphertext round-trips Drive->disk');

    // --- --dry-run writes nothing ---
    const d4 = tmp('disk4');
    const disk4 = new DiskBlobStore(d4);
    r = await moveBlobs({ src: disk, dst: disk4, dryRun: true });
    t.eq(r.copied, 3, 'dry-run reports what it would copy');
    t.eq((await disk4.manifest()).length, 0, 'dry-run wrote nothing to the destination');

    // --- --delete-source empties the source after copying ---
    const d5 = tmp('disk5'); const disk5 = new DiskBlobStore(d5);
    disk5.put('x1', { iv: 'a', ct: 'b' }); disk5.put('x2', { iv: 'c', ct: 'd' });
    const d6 = tmp('disk6'); const disk6 = new DiskBlobStore(d6);
    r = await moveBlobs({ src: disk5, dst: disk6, deleteSource: true });
    t.eq(r.deleted, 2, 'delete-source removed both from the source');
    t.eq((await disk5.manifest()).length, 0, 'source is empty after a delete-source move');
    t.eq((await disk6.manifest()).length, 2, 'destination has both blobs');

    // --- idempotent: a re-run overwrites and still succeeds ---
    r = await moveBlobs({ src: disk, dst: disk2 });
    t.eq(r.copied, 3, 'a second copy over existing blobs is fine');

    rmrf(d1); rmrf(d2); rmrf(d3); rmrf(d4); rmrf(d5); rmrf(d6);
  } catch (ex) {
    t.ok(false, 'unexpected exception: ' + (ex && ex.stack || ex));
  } finally {
    srv.close(); rmrf(secDir);
    t.done();
  }
})();
