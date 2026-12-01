'use strict';
/*
 * Export formatter for the zero-knowledge client — pure (no DOM/crypto), so it's
 * unit-testable and reused in the browser. Turns the DECRYPTED vault (workspaces
 * + notes + tasks, all plaintext in the browser) into a single Markdown
 * document the user downloads. The server never sees any of this.
 */
(function (root, factory) {
  var mod = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = mod;
  if (typeof window !== 'undefined') window.CoveE2EExport = mod;
})(typeof self !== 'undefined' ? self : this, function () {
  function toMarkdown(data) {
    data = data || {};
    var L = [];
    L.push('# Cove export' + (data.username ? (' — ' + data.username) : ''));
    if (data.exportedAt) { L.push(''); L.push('_Exported ' + data.exportedAt + '_'); }
    var wss = data.workspaces || [];
    var notes = data.notes || [];
    var known = {};
    wss.forEach(function (w) {
      known[w.id] = 1;
      var ns = notes.filter(function (n) { return n.wsId === w.id; }).sort(function (a, b) { return (b.updatedAt || 0) - (a.updatedAt || 0); });
      L.push(''); L.push('## ' + (w.name || w.id));
      if (!ns.length) { L.push(''); L.push('_No notes._'); return; }
      ns.forEach(function (n) { L.push(''); L.push('### ' + (n.title || 'Untitled')); if (n.body) { L.push(''); L.push(n.body); } });
    });
    // notes whose workspace is gone → don't silently drop them
    var orphans = notes.filter(function (n) { return !known[n.wsId]; });
    if (orphans.length) {
      L.push(''); L.push('## (Other)');
      orphans.forEach(function (n) { L.push(''); L.push('### ' + (n.title || 'Untitled')); if (n.body) { L.push(''); L.push(n.body); } });
    }
    var tasks = data.tasks || [];
    if (tasks.length) {
      L.push(''); L.push('## Tasks');
      L.push('');
      tasks.forEach(function (t) { L.push((t.done ? '- [x] ' : '- [ ] ') + (t.text || '') + (t.due ? (' (due ' + t.due + ')') : '')); });
    }
    return L.join('\n') + '\n';
  }
  return { toMarkdown: toMarkdown };
});
