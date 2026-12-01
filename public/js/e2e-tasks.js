'use strict';
/*
 * Task logic for the zero-knowledge client — pure functions (no DOM, no crypto)
 * so they're unit-testable under Node and reused in the browser. Tasks are
 * stored in their own DEK-encrypted blob; only this grouping/sorting runs here.
 *
 * A task: { id, text, due (YYYY-MM-DD | null), done, createdAt, completedAt }.
 * Due comparison is lexical on YYYY-MM-DD, which is correct for ISO dates.
 */
(function (root, factory) {
  var mod = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = mod;
  if (typeof window !== 'undefined') window.CoveE2ETasks = mod;
})(typeof self !== 'undefined' ? self : this, function () {
  function randId() {
    try { var b = new Uint8Array(8); (globalThis.crypto || require('crypto').webcrypto).getRandomValues(b); return Array.prototype.map.call(b, function (x) { return ('0' + x.toString(16)).slice(-2); }).join(''); }
    catch (_e) { return (Date.now().toString(36) + Math.random().toString(36).slice(2, 10)); }
  }
  function newTask(text, due, id) {
    return { id: id || randId(), text: String(text == null ? '' : text).trim(), due: due || null, done: false, createdAt: Date.now() };
  }
  // Which bucket an active (not done) task falls into, relative to today.
  function dueState(due, today) {
    if (!due) return 'someday';
    if (due < today) return 'overdue';
    if (due === today) return 'today';
    return 'upcoming';
  }
  function groupTasks(items, today) {
    var g = { overdue: [], today: [], upcoming: [], someday: [], done: [] };
    (items || []).forEach(function (it) { if (it && it.done) g.done.push(it); else if (it) g[dueState(it.due, today)].push(it); });
    var byDue = function (a, b) { return String(a.due || '').localeCompare(String(b.due || '')) || ((a.createdAt || 0) - (b.createdAt || 0)); };
    g.overdue.sort(byDue); g.today.sort(byDue); g.upcoming.sort(byDue);
    g.someday.sort(function (a, b) { return (a.createdAt || 0) - (b.createdAt || 0); });
    g.done.sort(function (a, b) { return (b.completedAt || 0) - (a.completedAt || 0); });
    return g;
  }
  // Count of tasks needing attention now (overdue + due today) — the badge.
  function activeCount(items, today) { var g = groupTasks(items, today); return g.overdue.length + g.today.length; }
  // Local date as YYYY-MM-DD (the client's wall clock).
  function todayStr(d) { d = d || new Date(); var p = function (n) { return String(n).padStart(2, '0'); }; return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()); }

  return { newTask: newTask, dueState: dueState, groupTasks: groupTasks, activeCount: activeCount, todayStr: todayStr };
});
