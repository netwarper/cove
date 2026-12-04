'use strict';
/*
 * Cove zero-knowledge — pure merge helpers for the offline sync engine (phase B).
 * When an offline edit to the shared `index` or `tasks` blob reaches the server
 * and finds it has moved on (a 409 conflict), the client decrypts both copies
 * and merges them with these functions, then re-encrypts and retries. Note
 * BODIES are not merged here — the sync engine keeps both (a "(offline copy)"
 * fork) so no edit is ever lost.
 *
 * UMD so the logic is unit-testable under Node. Pure: no I/O, no crypto.
 */
(function (root, factory) {
  var mod = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = mod;
  if (typeof window !== 'undefined') window.CoveE2EMerge = mod;
})(typeof self !== 'undefined' ? self : this, function () {
  function values(obj) { return Object.keys(obj).map(function (k) { return obj[k]; }); }

  // Merge my offline-edited index into the latest server index. Union of
  // workspaces (by id) and notes (by id); on a note clash the newer updatedAt
  // wins. Bias is never-lose-data: a note present on either side survives.
  function mergeIndex(mine, theirs) {
    mine = mine || { workspaces: [], notes: [] };
    theirs = theirs || { workspaces: [], notes: [] };
    var ws = {};
    (theirs.workspaces || []).forEach(function (w) { ws[w.id] = w; });
    (mine.workspaces || []).forEach(function (w) { ws[w.id] = w; }); // local add/rename wins
    var notes = {};
    (theirs.notes || []).forEach(function (n) { notes[n.id] = n; });
    (mine.notes || []).forEach(function (n) {
      var e = notes[n.id];
      if (!e || (n.updatedAt || 0) >= (e.updatedAt || 0)) notes[n.id] = n;
    });
    return { v: mine.v || theirs.v || 1, workspaces: values(ws), notes: values(notes) };
  }

  // Merge task lists. Union by id; on a clash prefer the entry that looks more
  // recently touched (completedAt), else the local one. Never drops a task.
  function mergeTasks(mine, theirs) {
    mine = mine || { items: [] };
    theirs = theirs || { items: [] };
    var by = {};
    (theirs.items || []).forEach(function (t) { by[t.id] = t; });
    (mine.items || []).forEach(function (t) {
      var e = by[t.id];
      if (!e || (t.completedAt || 0) >= (e.completedAt || 0)) by[t.id] = t;
    });
    return { v: mine.v || theirs.v || 1, items: values(by) };
  }

  return { mergeIndex: mergeIndex, mergeTasks: mergeTasks };
});
