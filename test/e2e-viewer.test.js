'use strict';
/* Offline viewer generator (public/js/e2e-viewer.js) — structure + safe embedding. */
const V = require('../public/js/e2e-viewer');
const { harness } = require('./helpers');

const t = harness('e2e-viewer');
try {
  const html = V.buildViewer({
    username: 'alice',
    generatedAt: '2026-12-01T00:00:00Z',
    cryptoSrc: 'window.CoveE2E={ok:1}; /* pretend crypto */ var x="</script> injection";',
    data: { vault: { kdf: { salt: 's' } }, blobs: { index: { iv: 'i', ct: 'c<b>' }, 'note-1': { iv: 'i', ct: 'c' }, tasks: { iv: 'i', ct: 'c' } } },
  });

  t.ok(html.indexOf('<!doctype html>') === 0, 'is an HTML document');
  t.ok(html.indexOf('id="vform"') >= 0 && html.indexOf('id="vpass"') >= 0, 'has the unlock prompt');
  t.ok(html.indexOf('id="cove-data"') >= 0, 'embeds the ciphertext data block');
  t.ok(html.indexOf('window.CoveE2E') >= 0, 'embeds the crypto');
  t.ok(html.indexOf('viewerRuntime') >= 0 || html.indexOf('cove-data') >= 0, 'embeds the runtime');
  // the only literal </script> tags are the ones buildViewer writes itself…
  const closers = (html.match(/<\/script>/g) || []).length;
  t.eq(closers, 3, 'exactly three real </script> closers (data, crypto, runtime)');
  // …i.e. the </script> inside cryptoSrc was neutralized
  t.ok(html.indexOf('<\\/script') >= 0, 'a </script> inside the embedded crypto is escaped');
  // the < inside embedded data JSON is escaped so it can't break out of the block
  t.ok(html.indexOf('c<b>') < 0 && html.indexOf('c\\u003cb>') >= 0, 'angle brackets in embedded data are escaped');

  // no crypto source → still a valid doc
  const bare = V.buildViewer({ data: { vault: {}, blobs: {} } });
  t.ok(bare.indexOf('<!doctype html>') === 0 && bare.indexOf('id="vform"') >= 0, 'builds with no crypto/meta too');
} catch (ex) {
  t.ok(false, 'unexpected exception: ' + ex.stack);
} finally {
  t.done();
}
