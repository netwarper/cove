#!/usr/bin/env node
'use strict';

/*
 * client-fingerprint — print SHA-384 fingerprints of the zero-knowledge client
 * files this server delivers (the HTML shell, every e2e-*.js module, and the
 * service worker).
 *
 * Why not Subresource Integrity (SRI)? For a SAME-ORIGIN app, SRI does not
 * defend against the real threat (a malicious/compromised server): a server that
 * can tamper with the scripts can tamper with the integrity hashes in the HTML
 * too. The honest control is OUT-OF-BAND verification — record these hashes from
 * a build you trust (this repo at a known commit), then compare what a browser
 * is actually served (DevTools → Network → each file → its hash) against them.
 * A mismatch means the delivered client was altered. For the strongest posture,
 * ship the client as a packaged app / browser extension rather than trusting
 * server-delivered JS at all.
 *
 * Usage: node scripts/client-fingerprint.js
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const FILES = [
  'e2e.html', 'e2e-sw.js',
  'js/e2e-crypto.js', 'js/e2e-cache.js', 'js/e2e-merge.js', 'js/e2e-webauthn.js',
  'js/e2e-drive-client.js', 'js/e2e-tasks.js', 'js/e2e-export.js', 'js/e2e-viewer.js',
  'js/e2e-app.js',
];

function main() {
  const pub = path.join(__dirname, '..', 'public');
  const combined = crypto.createHash('sha384');
  console.log('\n  Zero-knowledge client fingerprints (SHA-384):\n');
  for (const rel of FILES) {
    let buf;
    try { buf = fs.readFileSync(path.join(pub, rel)); }
    catch (_e) { console.log('  (missing)  ' + rel); continue; }
    console.log('  sha384-' + crypto.createHash('sha384').update(buf).digest('base64') + '  ' + rel);
    combined.update(rel + '\0'); combined.update(buf);
  }
  console.log('\n  bundle:  sha384-' + combined.digest('base64') + '\n');
  console.log('  Record these from a trusted build, then compare what a browser is');
  console.log('  actually served. A mismatch = the delivered client was altered.\n');
}

if (require.main === module) main();
module.exports = { FILES };
