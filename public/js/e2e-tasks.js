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
  function newTask(text, due, recur, id) {
    return { id: id || randId(), text: String(text == null ? '' : text).trim(), due: due || null, recur: recur || null, done: false, createdAt: Date.now() };
  }
  function pad(n) { return String(n).padStart(2, '0'); }
  function isoUTC(dt) { return dt.getUTCFullYear() + '-' + pad(dt.getUTCMonth() + 1) + '-' + pad(dt.getUTCDate()); }
  // The next occurrence of a YYYY-MM-DD due date for a recurrence. Monthly/yearly
  // clamp the day to the target month's length (e.g. Jan 31 +1mo → Feb 28/29).
  function nextDue(due, recur) {
    if (!due || !recur || recur === 'none') return due;
    var p = due.split('-').map(Number), y = p[0], m = p[1], d = p[2];
    if (recur === 'daily') return isoUTC(new Date(Date.UTC(y, m - 1, d + 1)));
    if (recur === 'weekly') return isoUTC(new Date(Date.UTC(y, m - 1, d + 7)));
    if (recur === 'monthly') { var nm = m + 1, ny = y; if (nm > 12) { nm = 1; ny++; } var dim = new Date(Date.UTC(ny, nm, 0)).getUTCDate(); return ny + '-' + pad(nm) + '-' + pad(Math.min(d, dim)); }
    if (recur === 'yearly') { var yy = y + 1; var dim2 = new Date(Date.UTC(yy, m, 0)).getUTCDate(); return yy + '-' + pad(m) + '-' + pad(Math.min(d, dim2)); }
    return due;
  }
  var RECUR_LABEL = { daily: 'every day', weekly: 'every week', monthly: 'every month', yearly: 'every year' };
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

  return { newTask: newTask, dueState: dueState, groupTasks: groupTasks, activeCount: activeCount, todayStr: todayStr, nextDue: nextDue, RECUR_LABEL: RECUR_LABEL };
});
