'use strict';
/* Markdown export formatter for the zero-knowledge client. */
const X = require('../public/js/e2e-export');
const { harness } = require('./helpers');

const t = harness('e2e-export');
try {
  const md = X.toMarkdown({
    username: 'alice',
    exportedAt: '2026-12-01T00:00:00Z',
    workspaces: [{ id: 'general', name: 'General' }, { id: 'proj', name: 'Project X' }, { id: 'empty', name: 'Empty' }],
    notes: [
      { wsId: 'general', title: 'Hello', body: 'first body', updatedAt: 2 },
      { wsId: 'general', title: 'World', body: 'second body', updatedAt: 3 },
      { wsId: 'proj', title: 'Spec', body: 'the spec', updatedAt: 1 },
      { wsId: 'gone', title: 'Orphan', body: 'lost note', updatedAt: 1 },
    ],
    tasks: [{ text: 'ship it', due: '2026-12-05', done: false }, { text: 'done thing', done: true }],
  });

  t.ok(md.indexOf('# Cove export — alice') === 0, 'title line with username');
  t.ok(/_Exported 2026-12-01/.test(md), 'includes the export timestamp');
  t.ok(md.indexOf('## General') >= 0 && md.indexOf('## Project X') >= 0, 'a heading per workspace');
  t.ok(md.indexOf('### Hello') >= 0 && md.indexOf('first body') >= 0, 'notes render title + body');
  t.ok(md.indexOf('### World') < md.indexOf('### Hello'), 'newer note (World, updatedAt 3) comes before older (Hello)');
  t.ok(/## Empty[\s\S]*_No notes._/.test(md), 'empty workspace is marked');
  t.ok(md.indexOf('## (Other)') >= 0 && md.indexOf('### Orphan') >= 0, 'orphaned notes are not dropped');
  t.ok(md.indexOf('## Tasks') >= 0, 'tasks section present');
  t.ok(md.indexOf('- [ ] ship it (due 2026-12-05)') >= 0, 'open task with due date');
  t.ok(md.indexOf('- [x] done thing') >= 0, 'completed task checkbox');
  t.ok(md.charAt(md.length - 1) === '\n', 'ends with a trailing newline');

  // empty vault still produces a valid doc
  const empty = X.toMarkdown({ username: 'x', workspaces: [], notes: [], tasks: [] });
  t.ok(empty.indexOf('# Cove export') === 0, 'empty export still has a title');
} catch (ex) {
  t.ok(false, 'unexpected exception: ' + ex.stack);
} finally {
  t.done();
}
