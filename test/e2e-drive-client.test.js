'use strict';
/* Browser-side Drive blob store (public/js/e2e-drive-client.js), run under Node
 * against a mock Drive REST origin (the same contract the server adapter uses). */
const http = require('http');
const D = require('../public/js/e2e-drive-client');
const { harness } = require('./helpers');

const t = harness('e2e-drive-client');

function mockDrive() {
  const files = new Map(); let n = 0;
  function readBody(req) { return new Promise((r) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => r(Buffer.concat(c).toString('utf8'))); }); }
  function json(res, code, obj) { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); }
  const srv = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://mock'); const p = u.pathname;
    if (p === '/files' && req.method === 'GET') {
      const q = u.searchParams.get('q') || ''; const m = /name='([^']*)'/.exec(q);
      let list = [...files.values()]; if (m) list = list.filter((f) => f.name === m[1]);
      return json(res, 200, { files: list.map((f) => ({ id: f.id, name: f.name })) });
    }
    let md = /^\/files\/([^/?]+)$/.exec(p);
    if (md && req.method === 'GET' && u.searchParams.get('alt') === 'media') { const f = files.get(md[1]); if (!f) return json(res, 404, {}); res.writeHead(200); return res.end(f.content); }
    if (md && req.method === 'DELETE') { files.delete(md[1]); res.writeHead(204); return res.end(); }
    if (p === '/files' && req.method === 'POST') {
      const body = await readBody(req); const b = /boundary=([^;]+)/.exec(req.headers['content-type'] || ''); const bnd = b ? b[1] : '';
      let name = '?', content = '{}';
      body.split('--' + bnd).forEach((part) => { const i = part.indexOf('\r\n\r\n'); if (i < 0) return; const payload = part.slice(i + 4).replace(/\r\n$/, ''); try { const j = JSON.parse(payload); if (j.name) name = j.name; else if (j.iv || j.ct || j.version !== undefined) content = payload; } catch (_e) { /* */ } });
      const id = 'f' + (++n); files.set(id, { id, name, content }); return json(res, 200, { id });
    }
    let mu = /^\/files\/([^/?]+)$/.exec(p);
    if (mu && req.method === 'PATCH') { const body = await readBody(req); const f = files.get(mu[1]); if (f) f.content = body; return json(res, 200, { id: mu[1] }); }
    json(res, 404, {});
  });
  return srv;
}

(async () => {
  const srv = mockDrive();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + srv.address().port;
  let tokenCalls = 0;
  const store = D.makeDriveStore({ getToken: async () => { tokenCalls++; return 'fake-token'; }, apiBase: base, uploadBase: base });

  try {
    t.eq(await store.get('index'), null, 'missing blob is null');
    t.eq((await store.manifest()).length, 0, 'empty manifest');

    const r1 = await store.put('index', { iv: 'IV1', ct: 'CIPHER1' });
    t.eq(r1.version, 1, 'create → version 1');
    const g = await store.get('index');
    t.eq(g.ct, 'CIPHER1', 'round-trips the ciphertext through (mock) Drive');

    const r2 = await store.put('index', { iv: 'IV2', ct: 'CIPHER2' }, 1);
    t.eq(r2.version, 2, 'update with correct ifVersion → v2');
    let conflict = false; try { await store.put('index', { iv: 'x', ct: 'y' }, 1); } catch (e) { conflict = (e.status === 409 && e.current === 2); }
    t.ok(conflict, 'stale ifVersion throws 409 with the current version');

    await store.put('note-1', { iv: 'a', ct: 'b' });
    const man = (await store.manifest()).map((x) => x.id).sort();
    t.eq(man.join(','), 'index,note-1', 'manifest lists blob ids by name prefix');

    t.eq(await store.del('note-1'), true, 'delete returns true');
    t.eq(await store.get('note-1'), null, 'deleted blob is gone');
    t.eq(await store.del('nope'), false, 'deleting a missing blob is false');

    let badId = false; try { await store.put('bad id!', { iv: 'a', ct: 'b' }); } catch (e) { badId = (e.status === 400); }
    t.ok(badId, 'invalid blob id rejected');
    t.ok(tokenCalls > 0, 'the adapter fetched an access token via the broker');
  } catch (ex) {
    t.ok(false, 'unexpected exception: ' + ex.stack);
  } finally {
    srv.close(); t.done();
  }
})();
