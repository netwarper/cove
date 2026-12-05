'use strict';
/* Guard against service-worker/shell drift: every <script> e2e.html loads must be
 * in e2e-sw.js's precache SHELL, or a first-launch-offline can't boot the app. */
const fs = require('fs');
const path = require('path');
const { harness } = require('./helpers');

const t = harness('e2e-sw-shell');

const pub = path.join(__dirname, '..', 'public');
const html = fs.readFileSync(path.join(pub, 'e2e.html'), 'utf8');
const sw = fs.readFileSync(path.join(pub, 'e2e-sw.js'), 'utf8');

const pageScripts = (html.match(/src="(\/js\/e2e-[a-z-]+\.js)"/g) || []).map((s) => s.slice(5, -1));
t.ok(pageScripts.length >= 6, 'found the page scripts: ' + pageScripts.length);

const shellBlock = (sw.match(/const SHELL = \[([\s\S]*?)\]/) || [])[1] || '';
const cached = {};
(shellBlock.match(/'(\/[^']*)'/g) || []).forEach((s) => { cached[s.slice(1, -1)] = true; });

for (const src of pageScripts) {
  t.ok(cached[src], 'e2e-sw.js precaches ' + src);
}
// the shell entry point and manifest must be precached too
t.ok(cached['/'] && cached['/e2e.html'], 'the HTML shell ("/" and /e2e.html) is precached');
t.ok(cached['/manifest.webmanifest'], 'the manifest is precached');

t.done();
