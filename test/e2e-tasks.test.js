'use strict';
/* Pure task logic for the zero-knowledge client (public/js/e2e-tasks.js). */
const T = require('../public/js/e2e-tasks');
const { harness } = require('./helpers');

const t = harness('e2e-tasks');
const TODAY = '2026-12-01';

try {
  // dueState buckets
  t.eq(T.dueState(null, TODAY), 'someday', 'no due date → someday');
  t.eq(T.dueState('2026-11-30', TODAY), 'overdue', 'past date → overdue');
  t.eq(T.dueState('2026-12-01', TODAY), 'today', 'same date → today');
  t.eq(T.dueState('2026-12-02', TODAY), 'upcoming', 'future date → upcoming');

  // newTask
  const n = T.newTask('  Buy milk  ', '2026-12-05');
  t.eq(n.text, 'Buy milk', 'text is trimmed');
  t.eq(n.due, '2026-12-05', 'due stored');
  t.eq(n.done, false, 'new task not done');
  t.ok(n.id && n.createdAt, 'task gets an id + createdAt');
  t.ok(T.newTask('x').id !== T.newTask('x').id, 'ids are unique');

  // grouping
  const items = [
    { id: 'a', text: 'late', due: '2026-11-20', done: false, createdAt: 1 },
    { id: 'b', text: 'late2', due: '2026-11-28', done: false, createdAt: 2 },
    { id: 'c', text: 'now', due: '2026-12-01', done: false, createdAt: 3 },
    { id: 'd', text: 'soon', due: '2026-12-10', done: false, createdAt: 4 },
    { id: 'e', text: 'whenever', due: null, done: false, createdAt: 5 },
    { id: 'f', text: 'finished', due: '2026-11-01', done: true, createdAt: 6, completedAt: 100 },
  ];
  const g = T.groupTasks(items, TODAY);
  t.eq(g.overdue.map(function (x) { return x.id; }).join(','), 'a,b', 'overdue sorted by due ascending');
  t.eq(g.today.map(function (x) { return x.id; }).join(','), 'c', 'today bucket');
  t.eq(g.upcoming.map(function (x) { return x.id; }).join(','), 'd', 'upcoming bucket');
  t.eq(g.someday.map(function (x) { return x.id; }).join(','), 'e', 'someday bucket (no due)');
  t.eq(g.done.map(function (x) { return x.id; }).join(','), 'f', 'done tasks separated out');
  t.eq(T.activeCount(items, TODAY), 3, 'active badge = overdue + today (2 + 1)');

  // a done task never appears in an active bucket even if overdue
  t.eq(T.groupTasks([{ id: 'z', due: '2000-01-01', done: true, completedAt: 1 }], TODAY).overdue.length, 0, 'done+past is not overdue');

  // todayStr format
  t.ok(/^\d{4}-\d{2}-\d{2}$/.test(T.todayStr(new Date('2026-03-05T12:00:00'))), 'todayStr is YYYY-MM-DD');
} catch (ex) {
  t.ok(false, 'unexpected exception: ' + ex.stack);
} finally {
  t.done();
}
