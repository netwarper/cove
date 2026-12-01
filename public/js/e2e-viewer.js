'use strict';
/*
 * Offline viewer generator for the zero-knowledge client. Produces a single,
 * self-contained HTML file that embeds the user's CIPHERTEXT (vault descriptor
 * + note/index/task blobs) plus a copy of the real e2e-crypto, and decrypts
 * everything IN THE BROWSER after the viewer prompts for the passphrase. It
 * needs no server and no network — open it anywhere (file://), unlock, read.
 *
 * buildViewer() is pure (string assembly); the embedded runtime below is
 * serialized with .toString() so the viewer reuses the exact same crypto the
 * app uses. Attachments are omitted to keep the file small.
 */
(function (root, factory) {
  var mod = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = mod;
  if (typeof window !== 'undefined') window.CoveE2EViewer = mod;
})(typeof self !== 'undefined' ? self : this, function () {

  // Runs INSIDE the generated file. Self-contained: only uses window.CoveE2E
  // (embedded), the DOM, and the embedded #cove-data JSON.
  function viewerRuntime() {
    var E = window.CoveE2E;
    var $ = function (id) { return document.getElementById(id); };
    var data = JSON.parse($('cove-data').textContent);
    var dek = null, index = null;
    $('vform').addEventListener('submit', async function (e) {
      e.preventDefault(); $('verr').textContent = '';
      try {
        dek = (await E.unlock(data.vault, $('vpass').value)).dek;
        index = await E.decryptJSON(dek, data.blobs.index);
        $('vgate').style.display = 'none'; $('vapp').style.display = 'flex';
        renderNav(); renderTasks();
      } catch (err) { $('verr').textContent = 'Incorrect passphrase.'; }
    });
    function renderNav() {
      var nav = $('vnav'); nav.innerHTML = '';
      (index.workspaces || []).forEach(function (w) {
        var h = document.createElement('div'); h.className = 'vws'; h.textContent = w.name; nav.appendChild(h);
        (index.notes || []).filter(function (n) { return n.wsId === w.id; })
          .sort(function (a, b) { return (b.updatedAt || 0) - (a.updatedAt || 0); })
          .forEach(function (n) { var btn = document.createElement('button'); btn.className = 'vnote'; btn.textContent = n.title || 'Untitled'; btn.onclick = function () { openNote(n.id); }; nav.appendChild(btn); });
      });
    }
    async function openNote(id) {
      var blob = data.blobs['note-' + id]; if (!blob) return;
      var note = await E.decryptJSON(dek, blob);
      $('vtitle').textContent = note.title || 'Untitled';
      $('vbody').textContent = note.body || '';
      $('vtasks').style.display = 'none'; $('vdoc').style.display = 'block';
    }
    async function renderTasks() {
      if (!data.blobs.tasks) return;
      try {
        var t = await E.decryptJSON(dek, data.blobs.tasks);
        var box = $('vtasklist'); box.innerHTML = '';
        (t.items || []).forEach(function (it) { var d = document.createElement('div'); d.className = 'vtask' + (it.done ? ' done' : ''); d.textContent = (it.done ? '✓ ' : '• ') + (it.text || '') + (it.due ? (' — ' + it.due) : ''); box.appendChild(d); });
        $('vtaskbtn').style.display = 'inline-block';
      } catch (_e) { /* no tasks */ }
    }
    $('vtaskbtn').addEventListener('click', function () { $('vdoc').style.display = 'none'; $('vtasks').style.display = 'block'; });
  }

  var CSS = 'body{margin:0;font:15px/1.5 -apple-system,Segoe UI,Roboto,sans-serif;background:#f4f6fb;color:#1f2430}'
    + '@media(prefers-color-scheme:dark){body{background:#14161c;color:#e7eaf0}.vside,.vmain{border-color:#2a2f3a}.vnote,.vpass,.vtask{background:#1c1f27;color:#e7eaf0;border-color:#2a2f3a}}'
    + '.vgate{min-height:100vh;display:flex;align-items:center;justify-content:center}.vcard{max-width:360px;padding:24px;text-align:center}'
    + '.vpass{width:100%;padding:9px 10px;margin:12px 0;border:1px solid #ccc;border-radius:8px}.vbtn{padding:9px 16px;border:0;border-radius:8px;background:#3b6ef5;color:#fff;font-weight:600;cursor:pointer}'
    + '.verr{color:#e5484d;min-height:18px;margin-top:8px}.vhint{color:#6b7488;font-size:12px;margin-top:14px}'
    + '.vapp{display:none;height:100vh}.vside{width:260px;border-right:1px solid #e2e6ef;overflow:auto;padding:10px}.vmain{flex:1;padding:18px 22px;overflow:auto}'
    + '.vws{font-size:11px;text-transform:uppercase;letter-spacing:.04em;color:#6b7488;margin:10px 4px 4px}'
    + '.vnote{display:block;width:100%;text-align:left;border:0;background:none;color:inherit;padding:7px 10px;border-radius:7px;cursor:pointer}.vnote:hover{background:rgba(127,127,127,.12)}'
    + '.vtitle{font-size:20px;font-weight:600;margin:0 0 10px}.vbody{white-space:pre-wrap;word-wrap:break-word}'
    + '.vtask{padding:6px 0;border-bottom:1px solid rgba(127,127,127,.15)}.vtask.done{color:#98a0ad;text-decoration:line-through}'
    + '.vtaskbtn{margin-bottom:12px;padding:5px 10px;border:1px solid #ccc;border-radius:7px;background:none;color:inherit;cursor:pointer}';

  function buildViewer(opts) {
    opts = opts || {};
    var dataJson = JSON.stringify(opts.data || {}).replace(/</g, '\\u003c'); // safe inside <script>
    var cryptoSrc = String(opts.cryptoSrc || '').replace(/<\/(script)/gi, '<\\/$1');
    var runtime = '(' + viewerRuntime.toString() + ')();';
    var meta = 'Cove offline copy' + (opts.username ? ' — ' + opts.username : '') + (opts.generatedAt ? ' · ' + opts.generatedAt : '');
    return [
      '<!doctype html>', '<html lang="en"><head><meta charset="utf-8">',
      '<meta name="viewport" content="width=device-width, initial-scale=1">',
      '<title>Cove — offline copy</title><style>' + CSS + '</style></head><body>',
      '<div id="vgate" class="vgate"><div class="vcard"><h1>Cove</h1>',
      '<p>Encrypted offline copy. Enter your passphrase to read it — nothing leaves this device.</p>',
      '<form id="vform"><input id="vpass" class="vpass" type="password" placeholder="Passphrase" autofocus>',
      '<div id="verr" class="verr"></div><button class="vbtn" type="submit">Unlock</button></form>',
      '<div class="vhint">' + meta + '</div></div></div>',
      '<div id="vapp" class="vapp"><div class="vside"><div id="vnav"></div>',
      '<button id="vtaskbtn" class="vtaskbtn" style="display:none">Tasks</button></div>',
      '<div class="vmain"><div id="vdoc"><div id="vtitle" class="vtitle"></div><div id="vbody" class="vbody"></div></div>',
      '<div id="vtasks" style="display:none"><h2>Tasks</h2><div id="vtasklist"></div></div></div></div>',
      '<script id="cove-data" type="application/json">' + dataJson + '</script>',
      '<script>' + cryptoSrc + '</script>',
      '<script>' + runtime + '</script>',
      '</body></html>',
    ].join('\n');
  }

  return { buildViewer: buildViewer };
});
