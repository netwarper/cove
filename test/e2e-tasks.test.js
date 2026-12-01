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

  // recurrence
  t.eq(T.newTask('x', '2026-12-01', 'daily').recur, 'daily', 'newTask stores recurrence');
  t.eq(T.nextDue('2026-12-01', null), '2026-12-01', 'no recurrence → date unchanged');
  t.eq(T.nextDue('2026-12-01', 'daily'), '2026-12-02', 'daily advances one day');
  t.eq(T.nextDue('2026-12-31', 'daily'), '2027-01-01', 'daily rolls over year end');
  t.eq(T.nextDue('2026-12-01', 'weekly'), '2026-12-08', 'weekly advances seven days');
  t.eq(T.nextDue('2026-11-28', 'weekly'), '2026-12-05', 'weekly rolls over month end');
  t.eq(T.nextDue('2026-12-15', 'monthly'), '2027-01-15', 'monthly advances one month (and year)');
  t.eq(T.nextDue('2026-01-31', 'monthly'), '2026-02-28', 'monthly clamps to the shorter month');
  t.eq(T.nextDue('2026-02-28', 'yearly'), '2027-02-28', 'yearly advances one year');
  t.eq(T.nextDue('2028-02-29', 'yearly'), '2029-02-28', 'yearly clamps Feb 29 → Feb 28 on a non-leap year');
  t.eq(T.nextDue(null, 'daily'), null, 'no due date → nothing to advance');
} catch (ex) {
  t.ok(false, 'unexpected exception: ' + ex.stack);
} finally {
  t.done();
}
