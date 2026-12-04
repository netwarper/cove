'use strict';
/* public/js/e2e-merge.js — pure conflict-merge helpers for offline sync. */
const M = require('../public/js/e2e-merge');
const { harness } = require('./helpers');

const t = harness('e2e-merge');

(function () {
  // --- mergeIndex ---
  const theirs = {
    v: 1,
    workspaces: [{ id: 'general', name: 'General' }, { id: 'ws2', name: 'Theirs WS' }],
    notes: [
      { id: 'n1', wsId: 'general', title: 'server title', updatedAt: 100 },
      { id: 'nServerOnly', wsId: 'general', title: 'only on server', updatedAt: 50 },
    ],
  };
  const mine = {
    v: 1,
    workspaces: [{ id: 'general', name: 'General' }, { id: 'wsMine', name: 'My WS' }],
    notes: [
      { id: 'n1', wsId: 'general', title: 'my newer title', updatedAt: 200 }, // newer → mine wins
      { id: 'nLocalOnly', wsId: 'wsMine', title: 'created offline', updatedAt: 300 },
    ],
  };
  const mi = M.mergeIndex(mine, theirs);
  const wsIds = mi.workspaces.map((w) => w.id).sort();
  t.eq(wsIds.join(','), 'general,ws2,wsMine', 'workspaces are unioned (server + local)');
  const notesById = {}; mi.notes.forEach((n) => { notesById[n.id] = n; });
  t.eq(mi.notes.length, 3, 'notes unioned across both sides');
  t.eq(notesById.n1.title, 'my newer title', 'newer updatedAt wins on a note clash (local was newer)');
  t.ok(notesById.nServerOnly, 'a server-only note survives the merge');
  t.ok(notesById.nLocalOnly, 'an offline-created note survives the merge');

  // older local edit must NOT clobber a newer server note
  const mi2 = M.mergeIndex(
    { v: 1, workspaces: [], notes: [{ id: 'n1', title: 'stale local', updatedAt: 10 }] },
    { v: 1, workspaces: [], notes: [{ id: 'n1', title: 'fresh server', updatedAt: 999 }] }
  );
  t.eq(mi2.notes[0].title, 'fresh server', 'a stale local edit does not overwrite a newer server note');

  // --- mergeTasks ---
  const mt = M.mergeTasks(
    { v: 1, items: [{ id: 'a', text: 'A', completedAt: 5 }, { id: 'c', text: 'C local' }] },
    { v: 1, items: [{ id: 'a', text: 'A old', completedAt: 1 }, { id: 'b', text: 'B server' }] }
  );
  const ids = mt.items.map((x) => x.id).sort();
  t.eq(ids.join(','), 'a,b,c', 'tasks unioned by id across both sides');
  const aById = mt.items.find((x) => x.id === 'a');
  t.eq(aById.text, 'A', 'more-recently-completed task wins on a clash');

  // --- defensive: empty / missing inputs ---
  t.eq(M.mergeIndex(null, null).notes.length, 0, 'mergeIndex tolerates null inputs');
  t.eq(M.mergeTasks(null, null).items.length, 0, 'mergeTasks tolerates null inputs');

  t.done();
})();
