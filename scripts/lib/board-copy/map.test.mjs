// Plan T3 (docs/teamos-tasks-board-replan, points 4, 6, 7): one archived Linear issue or project to one TeamOS task or
// project. Made-up data only.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PARKED, authorOf, closedAtOf, isParked, notesOf, ownerOf, parkedProjectOf, priorityOf, projectOf, stageOf, taskIdOf, taskOf } from './map.mjs';

const ctx = (over = {}) => ({
	memberNames: new Set(['alice', 'bob']),
	taskIds: new Map([['ZZ-1', 't-1'], ['ZZ-2', 't-2']]),
	openIds: new Set(['ZZ-1']),
	projectCodes: new Set(['demo']),
	...over,
});
const issue = (fields = {}) => ({
	fields: { id: 'ZZ-9', team: 'ZZ', title: 'Made-up issue', status: 'Todo', statusType: 'unstarted', priority: 3, created: '2025-01-02T03:04:05.006Z', ...fields },
	body: 'Made-up description',
	entries: [],
});

test('point 6: priority map never gives pressing', () => {
	assert.deepEqual([0, 1, 2, 3, 4, undefined].map(priorityOf), ['later', 'today', 'today', 'thisWeek', 'later', 'later']);
});

test('stage map: open states stay open, duplicate is canceled, In Review is in_review', () => {
	assert.equal(stageOf({ statusType: 'backlog' }), 'backlog');
	assert.equal(stageOf({ statusType: 'triage' }), 'backlog');
	assert.equal(stageOf({ statusType: 'unstarted' }), 'todo');
	assert.equal(stageOf({ statusType: 'started', status: 'In Progress' }), 'in_progress');
	assert.equal(stageOf({ statusType: 'started', status: 'In Review' }), 'in_review');
	assert.equal(stageOf({ statusType: 'completed' }), 'done');
	assert.equal(stageOf({ statusType: 'canceled' }), 'canceled');
	assert.equal(stageOf({ statusType: 'duplicate' }), 'canceled');
});

test('point 7: task id is stable and differs per issue', () => {
	const a = taskIdOf({ id: 'ZZ-9', created: '2025-01-02T03:04:05.006Z' });
	assert.equal(a, '2025-01-02T03-04-05.006Z-zz9');
	assert.equal(taskIdOf({ id: 'ZZ-9', created: '2025-01-02T03:04:05.006Z' }), a);
	assert.notEqual(taskIdOf({ id: 'ZZ-10', created: '2025-01-02T03:04:05.006Z' }), a);
});

test('owner: a member name, else Unassigned (null); a linear: person is Unassigned', () => {
	const names = new Set(['alice']);
	assert.equal(ownerOf({ assignee: 'alice' }, names), 'alice');
	assert.equal(ownerOf({ assignee: 'carol' }, names), null);
	assert.equal(ownerOf({ assignee: 'linear:Someone' }, names), null);
	assert.equal(ownerOf({}, names), null);
});

test('notes: open task carries description and thread; finished task only the pointer', () => {
	const f = { id: 'ZZ-9', team: 'ZZ' };
	const open = notesOf(f, { body: 'Why it waits', entries: [{ time: 't1', author: 'x', body: 'comment one' }], open: true });
	assert.match(open, /board\/issues\/ZZ\/ZZ-9\.md/);
	assert.match(open, /Why it waits/);
	assert.match(open, /comment one/);
	const done = notesOf(f, { body: 'Why it waits', entries: [], open: false });
	assert.doesNotMatch(done, /Why it waits/);
	const long = notesOf(f, { body: 'x'.repeat(10000), entries: [], open: true });
	assert.ok(long.length < 6200);
	assert.match(long, /\[cut; the rest is in board\/issues\/ZZ\/ZZ-9\.md\]$/);
});

test('closedAt: completed, else canceled, else updated', () => {
	assert.equal(closedAtOf({ completed: 'c', canceled: 'x', updated: 'u' }), 'c');
	assert.equal(closedAtOf({ canceled: 'x', updated: 'u' }), 'x');
	assert.equal(closedAtOf({ updated: 'u' }), 'u');
});

test('taskOf: open issue with relations, parent, project, PRs, branch and Jira links', () => {
	const { owner, task, open, dropped } = taskOf(
		issue({
			assignee: 'bob',
			project: 'demo',
			parent: 'ZZ-2',
			relations: { blockedBy: ['ZZ-1', 'ZZ-404'], related: ['ZZ-2'] },
			prs: [{ url: 'https://example.invalid/pr/1', repo: 'r', number: 1, state: 'merged', extra: 'no' }],
			branch: 'made-up/branch',
			links: [{ url: 'https://example.invalid/j/1', title: 'J-1', sourceType: 'jira' }, { url: 'https://example.invalid/o', title: 'o', sourceType: 'other' }],
		}),
		ctx(),
	);
	assert.equal(owner, 'bob');
	assert.equal(open, true);
	assert.equal(task.stage, 'todo');
	assert.equal(task.priority, 'thisWeek');
	assert.equal(task.linearId, 'ZZ-9');
	assert.equal(task.projectCode, 'demo');
	assert.equal(task.parent, 't-2');
	assert.deepEqual(task.links, [{ type: 'blockedBy', id: 't-1' }, { type: 'related', id: 't-2' }]);
	assert.equal(task.status, 'blocked');
	assert.deepEqual(task.prs, [{ url: 'https://example.invalid/pr/1', repo: 'r', number: 1, state: 'merged' }]);
	assert.equal(task.branch.name, 'made-up/branch');
	assert.deepEqual(task.jira, [{ url: 'https://example.invalid/j/1', title: 'J-1' }]);
	assert.equal(task.closedAt, undefined);
	assert.deepEqual(dropped, ['blockedBy ZZ-404']);
});

test('taskOf: blocked only while the blocker is open; finished task never blocked and has closedAt', () => {
	const notOpen = taskOf(issue({ relations: { blockedBy: ['ZZ-2'] } }), ctx());
	assert.equal(notOpen.task.status, undefined);
	const done = taskOf(issue({ statusType: 'completed', status: 'Done', completed: '2025-02-01T00:00:00.000Z', relations: { blockedBy: ['ZZ-1'] } }), ctx());
	assert.equal(done.open, false);
	assert.equal(done.task.status, undefined);
	assert.equal(done.task.closedAt, '2025-02-01T00:00:00.000Z');
	assert.doesNotMatch(done.task.notes, /Made-up description/);
});

test('taskOf: unknown project and parent are dropped and reported, not kept', () => {
	const { task, dropped } = taskOf(issue({ project: 'gone', parent: 'ZZ-77' }), ctx());
	assert.equal(task.projectCode, undefined);
	assert.equal(task.parent, undefined);
	assert.deepEqual(dropped, ['project gone', 'parent ZZ-77']);
});

test('point 4: a finished project with open tasks stays active; without, it keeps its finished status', () => {
	const done = { code: 'demo', name: 'Demo', status: 'Completed', statusType: 'completed' };
	assert.equal(projectOf(done, { hasOpenTasks: true }).status, 'active');
	assert.equal(projectOf(done, { hasOpenTasks: false }).status, 'completed');
	const canceled = { code: 'c', name: 'C', status: 'Canceled', statusType: 'canceled' };
	assert.equal(projectOf(canceled, { hasOpenTasks: true }).status, 'active');
	assert.equal(projectOf(canceled, { hasOpenTasks: false }).status, 'cancelled');
	assert.equal(projectOf({ code: 'i', status: 'Icebox', statusType: 'backlog' }, { hasOpenTasks: false }).status, 'paused');
	assert.equal(projectOf({ code: 's', status: 'In Progress', statusType: 'started' }, { hasOpenTasks: false }).status, 'active');
	assert.equal(projectOf({ code: 'p', status: 'Planned', statusType: 'planned' }, { hasOpenTasks: false }).status, 'planning');
});

test('project description: first text line, cut, with a pointer to the archive file', () => {
	const p = projectOf({ code: 'demo', name: 'Demo', statusType: 'started' }, { body: '# Heading\n\nFirst line here.\nSecond', hasOpenTasks: false });
	assert.equal(p.description, 'First line here. (Copied from Linear; full text: board/projects/demo.md)');
	const long = projectOf({ code: 'demo', name: 'Demo', statusType: 'started' }, { body: 'y'.repeat(500), hasOpenTasks: false });
	assert.ok(long.description.startsWith(`${'y'.repeat(159)}…`));
	assert.equal(projectOf({ code: 'e', statusType: 'started' }, { hasOpenTasks: false }).description, 'Copied from Linear; full text: board/projects/e.md');
});

test('taskOf: "duplicate of" becomes a duplicate link; one to an issue not copied is dropped and counted', () => {
	const kept = taskOf(issue({ relations: { duplicateOf: 'ZZ-2' } }), ctx());
	assert.deepEqual(kept.task.links, [{ type: 'duplicate', id: 't-2' }]);
	const lost = taskOf(issue({ relations: { duplicateOf: 'ZZ-77' } }), ctx());
	assert.equal(lost.task.links, undefined);
	assert.deepEqual(lost.dropped, ['duplicate ZZ-77']);
});

test('notes: a comment from outside the team or a bot shows no name (notes go into prompts)', () => {
	const f = { id: 'ZZ-9', team: 'ZZ' };
	const entries = [
		{ time: 't1', author: 'external:Made Up Customer', body: 'one' },
		{ time: 't2', author: 'bot:Made Up Bot', body: 'two' },
		{ time: 't3', author: 'Made Up Staff', body: 'three' },
	];
	const notes = notesOf(f, { body: '', entries, open: true });
	assert.doesNotMatch(notes, /Made Up Customer|Made Up Bot|external:|bot:/);
	assert.match(notes, /t1 someone outside the team\none/);
	assert.match(notes, /t2 a bot\ntwo/);
	assert.match(notes, /t3 Made Up Staff\nthree/);
	assert.equal(authorOf(undefined), 'unknown');
	assert.equal(authorOf('linear:x'), 'unknown');
});

test('parked (Van 2026-12-11): open + archived in Linear = parked project in backlog, owner kept, Linear stage and project in the notes', () => {
	const r = taskOf(issue({ assignee: 'alice', project: 'demo', archived: '2026-03-02T10:00:00.000Z' }), ctx());
	assert.equal(r.task.projectCode, PARKED.code);
	assert.equal(r.owner, 'alice');
	assert.equal(r.task.stage, 'backlog');
	assert.equal(r.open, true);
	assert.deepEqual(r.dropped, []);
	assert.match(r.task.notes, /^Copied from Linear ZZ-9; full text: board\/issues\/ZZ\/ZZ-9\.md\nParked: archived in Linear 2026-03-02; Linear stage todo; Linear project demo\./);
	const started = taskOf(issue({ statusType: 'started', status: 'In Progress', archived: '2026-03-02T10:00:00.000Z' }), ctx());
	assert.equal(started.task.stage, 'backlog');
	assert.match(started.task.notes, /Linear stage in_progress;/);
	const none = taskOf(issue({ archived: '2026-03-02T10:00:00.000Z' }), ctx());
	assert.equal(none.task.projectCode, PARKED.code);
	assert.match(none.task.notes, /no Linear project\./);
	// An unknown project is not counted as dropped when parked: the notes keep its code.
	assert.deepEqual(taskOf(issue({ project: 'gone', archived: '2026-03-02T10:00:00.000Z' }), ctx()).dropped, []);
});

test('parked: finished or not archived issues are not parked', () => {
	assert.equal(isParked({ statusType: 'completed', archived: '2026-03-02T00:00:00.000Z' }), false);
	assert.equal(isParked({ statusType: 'canceled', archived: '2026-03-02T00:00:00.000Z' }), false);
	assert.equal(isParked({ statusType: 'backlog' }), false);
	assert.equal(isParked({ statusType: 'backlog', archived: '' }), false);
	assert.equal(isParked({ statusType: 'started', status: 'In Progress', archived: '2026-03-02T00:00:00.000Z' }), true);
	const done = taskOf(issue({ statusType: 'completed', status: 'Done', project: 'demo', archived: '2026-03-02T00:00:00.000Z' }), ctx());
	assert.equal(done.task.projectCode, 'demo');
	assert.doesNotMatch(done.task.notes, /Parked/);
});

test('parked project entry: paused, counted description', () => {
	const p = parkedProjectOf(134);
	assert.deepEqual([p.code, p.name, p.status], ['oldJiraBacklog', 'Old Jira backlog', 'paused']);
	assert.match(p.description, /^134 open issue\(s\)/);
});
