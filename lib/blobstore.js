'use strict';

/*
 * Blob store — opaque ciphertext storage for zero-knowledge (E2E) mode.
 *
 * In E2E mode the server never sees a key or any plaintext; it only stores and
 * serves encrypted blobs the browser produced. This is the storage adapter
 * contract — get / put / delete / manifest — behind which different backends
 * live (server disk here; Google Drive backends in a later phase). Each blob is
 * an opaque { iv, ct } (base64) plus a server-maintained version for optimistic
 * concurrency; the store never parses iv/ct.
 */

const fs = require('fs');
const path = require('path');

// Blob ids are chosen by the client; keep them filesystem-safe (no traversal).
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
function validId(id) { return ID_RE.test(String(id || '')); }

class DiskBlobStore {
  constructor(userDir) { this.dir = path.join(userDir, 'blobs'); }
  _path(id) { return path.join(this.dir, id + '.json'); }

  get(id) {
    if (!validId(id)) return null;
    try { return JSON.parse(fs.readFileSync(this._path(id), 'utf8')); } catch (_e) { return null; }
  }

  // Optimistic concurrency: when ifVersion is given, the stored version must
  // match or the write is refused (409) with the current version, so two
  // devices can't silently clobber each other.
  put(id, blob, ifVersion) {
    if (!validId(id)) throw Object.assign(new Error('invalid blob id'), { status: 400 });
    if (!blob || typeof blob.iv !== 'string' || typeof blob.ct !== 'string') {
      throw Object.assign(new Error('a blob needs { iv, ct }'), { status: 400 });
    }
    const cur = this.get(id);
    const curV = cur ? (cur.version || 0) : 0;
    if (ifVersion !== undefined && ifVersion !== null && Number(ifVersion) !== curV) {
      throw Object.assign(new Error('version conflict'), { status: 409, current: curV });
    }
    const next = { iv: blob.iv, ct: blob.ct, version: curV + 1, updatedAt: Date.now() };
    fs.mkdirSync(this.dir, { recursive: true });
    const p = this._path(id);
    const tmp = p + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(next));
    fs.renameSync(tmp, p);
    return { id, version: next.version };
  }

  delete(id) {
    if (!validId(id)) return false;
    try { fs.rmSync(this._path(id), { force: true }); return true; } catch (_e) { return false; }
  }

  // The list of blob ids + versions a client holds, so it can sync.
  manifest() {
    let names;
    try { names = fs.readdirSync(this.dir); } catch (_e) { return []; }
    const out = [];
    for (const f of names) {
      if (!f.endsWith('.json') || f.endsWith('.tmp')) continue;
      const id = f.slice(0, -5);
      const b = this.get(id);
      if (b) out.push({ id, version: b.version || 0 });
    }
    return out;
  }
}

// Factory: pick a backend by name. `ctx` carries backend config (Drive OAuth
// options, a per-user refresh-token getter, a token cache) and is ignored by
// the disk backend. drive-browser / drive-hybrid do their blob I/O in the
// browser, so there is no server-side store for them (that lands with the
// client phase); only drive-server is a server-side adapter.
function blobStoreFor(storage, userDir, ctx) {
  switch (storage) {
    case 'disk': return new DiskBlobStore(userDir);
    case 'drive-server': {
      const { DriveBlobStore } = require('./drive'); // lazy: avoids a require cycle
      return new DriveBlobStore(Object.assign({}, ctx, { userDir }));
    }
    case 'drive-browser':
    case 'drive-hybrid':
      throw new Error('E2E_STORAGE=' + storage + ' stores blobs from the browser; there is no server-side store (client phase)');
    default:
      throw new Error('unknown E2E_STORAGE: ' + storage);
  }
}

module.exports = { DiskBlobStore, blobStoreFor, validId };
