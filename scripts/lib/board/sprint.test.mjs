import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildSprint, SPRINT_DEFAULTS, todoCreatedAt, UNASSIGNED } from './sprint.mjs';

// Made-up members, issues and todos only (no real names, titles or ids from any board).
const NOW = Date.parse('2026-12-07T15:00:00.000Z');
const daysAgo = (n) => new Date(NOW - n * 86_400_000).toISOString();
const todoId = (n, suffix) => `${daysAgo(n).replace(/:/g, '-')}-${suffix}`;

const members = [
	{ name: 'ana', type: 'human', active: true, title: 'Tester' },
	{ name: 'bot', type: 'ai', active: true },
	{ name: 'gone', type: 'human', active: false },
];

function issue(id, extra = {}) {
	return { id, title: `Issue ${id}`, status: 'In Progress', statusType: 'started', created: daysAgo(30), updated: daysAgo(1), ...extra };
}

test('defaults are the ones Van chose (7 days stuck, 14 days window and blocked)', () => {
	assert.deepEqual({ ...SPRINT_DEFAULTS }, { days: 14, stuckDays: 7, blockedDays: 14 });
});

test('todoCreatedAt reads the time in a todo id and refuses anything else', () => {
	assert.equal(todoCreatedAt('2026-11-23T20-50-20.637Z-spff'), Date.parse('2026-11-23T20:50:20.637Z'));
	assert.equal(todoCreatedAt('2026-11-23T20-50-20Z-x'), Date.parse('2026-11-23T20:50:20Z'));
	assert.equal(todoCreatedAt('2026-11-23T20-50-20.637Z'), Date.parse('2026-11-23T20:50:20.637Z'));
	assert.equal(todoCreatedAt('todo-1'), null);
	assert.equal(todoCreatedAt('2026-11-23T20-50-20.637Zspff'), null);
	assert.equal(todoCreatedAt(42), null);
});

test('needs a clock from the caller', () => {
	assert.throws(() => buildSprint({}), TypeError);
});

test('every active member has a row, inactive members none, people before agents', () => {
	const s = buildSprint({ members, now: NOW });
	assert.deepEqual(s.rows.map((r) => [r.person, r.type]), [['ana', 'human'], ['bot', 'ai']]);
	assert.equal(s.rows[0].title, 'Tester');
	assert.deepEqual(s.totals, { active: 0, waiting: 0, done: 0, stuck: 0 });
});

test('issues: started is active, open blocker is waiting, completed inside the window is done', () => {
	const issues = [
		issue('T-1', { assignee: 'ana' }),
		issue('T-2', { assignee: 'ana', relations: { blockedBy: ['T-3'] } }),
		issue('T-3', { statusType: 'unstarted', status: 'Todo' }),
		issue('T-4', { assignee: 'ana', statusType: 'completed', status: 'Done', completed: daysAgo(3) }),
		issue('T-5', { assignee: 'ana', statusType: 'completed', status: 'Done', completed: daysAgo(15) }),
		issue('T-6', { assignee: 'ana', relations: { blockedBy: ['T-4'] } }), // blocker done: active
		issue('T-7', { assignee: 'ana', statusType: 'canceled' }),
		issue('T-8', { assignee: 'ana', archived: daysAgo(2) }),
		issue('T-9', { assignee: 'ana', statusType: 'backlog' }),
	];
	const s = buildSprint({ issues, members, now: NOW });
	const ana = s.rows.find((r) => r.person === 'ana');
	assert.deepEqual(ana.active.map((i) => i.id), ['T-1', 'T-6']);
	assert.deepEqual(ana.waiting.map((i) => [i.id, i.waitingOn]), [['T-2', ['T-3']]]);
	assert.deepEqual(ana.done.map((i) => i.id), ['T-4']);
	assert.equal(ana.done[0].doneAt, daysAgo(3));
	assert.equal(ana.keepsTodos, false);
});

test('the window follows `days`', () => {
	const issues = [issue('T-5', { assignee: 'ana', statusType: 'completed', completed: daysAgo(15) })];
	assert.equal(buildSprint({ issues, members, now: NOW, options: { days: 30 } }).rows[0].done.length, 1);
	assert.equal(buildSprint({ issues, members, now: NOW, options: { days: 0 } }).rows[0].done.length, 0, 'bad value = default 14');
});

test('stuck: active unchanged 7 days, waiting longer than 14 days; boundaries', () => {
	const issues = [
		issue('A-1', { assignee: 'ana', updated: daysAgo(6.9) }),
		issue('A-2', { assignee: 'ana', updated: daysAgo(7) }),
		issue('A-3', { assignee: 'ana', updated: undefined, created: daysAgo(8) }), // falls back to created
		issue('W-1', { assignee: 'ana', updated: daysAgo(14), relations: { blockedBy: ['O-1'] } }),
		issue('W-2', { assignee: 'ana', updated: daysAgo(15), relations: { blockedBy: ['O-1'] } }),
		issue('O-1', { statusType: 'triage' }),
	];
	const ana = buildSprint({ issues, members, now: NOW }).rows.find((r) => r.person === 'ana');
	const flag = (list) => Object.fromEntries(list.map((i) => [i.id, i.stuck]));
	assert.deepEqual(flag(ana.active), { 'A-1': false, 'A-2': true, 'A-3': true });
	assert.deepEqual(flag(ana.waiting), { 'W-1': false, 'W-2': true });
	assert.equal(ana.active.find((i) => i.id === 'A-2').stuckReason, 'unchanged 7 days');
	assert.equal(ana.waiting.find((i) => i.id === 'W-2').stuckReason, 'waiting 15 days');
	assert.equal(ana.counts.stuck, 3);
	// stuck items first
	assert.equal(ana.active[0].stuck, true);
	assert.equal(ana.active.at(-1).id, 'A-1');
});

test('todos: blocked is waiting with the first note line, others active; age from updatedAt or the id', () => {
	const todos = {
		bot: [
			{ id: todoId(2, 'aaaa'), title: 'New', priority: 'today' },
			{ id: todoId(9, 'bbbb'), title: 'Old', priority: 'pressing' },
			{ id: todoId(9, 'cccc'), title: 'Touched', priority: 'later', updatedAt: daysAgo(1) },
			{ id: todoId(20, 'dddd'), title: 'Blocked', status: 'blocked', notes: '\n  first line  \nsecond line' },
			{ id: todoId(10, 'eeee'), title: 'Blocked recent', status: 'blocked', notes: 'x'.repeat(300) },
			{ id: 'no-time', title: 'No age' },
		],
		gone: [{ id: todoId(1, 'ffff'), title: 'inactive member' }],
		stranger: [{ id: todoId(1, 'gggg'), title: 'not a member' }],
	};
	const s = buildSprint({ todos, members, now: NOW });
	assert.deepEqual(s.rows.map((r) => r.person), ['ana', 'bot'], 'todos of inactive or unknown names are left out');
	const bot = s.rows.find((r) => r.person === 'bot');
	assert.equal(bot.keepsTodos, true);
	// no updatedAt: age from the id, never stuck (it may have changed yesterday)
	assert.deepEqual(bot.active.map((i) => [i.title, i.stuck, i.ageDays, i.ageFrom]), [
		['Old', false, 9, 'created'], ['New', false, 2, 'created'], ['Touched', false, 1, 'updated'], ['No age', false, null, undefined],
	]);
	assert.deepEqual(bot.waiting.map((i) => [i.title, i.stuck, i.ageDays]), [['Blocked', false, 20], ['Blocked recent', false, 10]]);
	assert.equal(bot.waiting[0].note, 'first line');
	assert.equal(bot.waiting[1].note.length, 160);
	assert.equal(bot.active[0].kind, 'todo');
	assert.equal(bot.done.length, 0, 'finished todos leave their file, so none show as done');
});

test('todos with updatedAt are judged like issues (active 7 days, waiting more than 14)', () => {
	const todos = { bot: [
		{ id: todoId(30, 'a1'), title: 'a7', updatedAt: daysAgo(7) },
		{ id: todoId(30, 'a2'), title: 'a6', updatedAt: daysAgo(6) },
		{ id: todoId(30, 'w1'), title: 'w15', status: 'blocked', updatedAt: daysAgo(15) },
		{ id: todoId(30, 'w2'), title: 'w14', status: 'blocked', updatedAt: daysAgo(14) },
	] };
	const bot = buildSprint({ todos, members, now: NOW }).rows.find((r) => r.person === 'bot');
	assert.deepEqual(bot.active.map((i) => [i.title, i.stuck, i.stuckReason]), [['a7', true, 'open 7 days'], ['a6', false, undefined]]);
	assert.deepEqual(bot.waiting.map((i) => [i.title, i.stuck, i.stuckReason]), [['w15', true, 'waiting 15 days'], ['w14', false, undefined]]);
	assert.equal(bot.counts.stuck, 2);
});

test('former people and unassigned get their own rows after members, only when they have items', () => {
	const issues = [
		issue('X-1', { assignee: 'linear:Pat' }),
		issue('X-2'),
		issue('X-3', { assignee: 'linear:Lee', statusType: 'backlog' }),
	];
	const s = buildSprint({ issues, members, now: NOW });
	assert.deepEqual(s.rows.map((r) => [r.person, r.type]), [['ana', 'human'], ['bot', 'ai'], ['linear:Pat', 'other'], [UNASSIGNED, 'other']]);
	assert.equal(s.rows.at(-1).unassigned, true);
	assert.ok(s.rows.slice(0, -1).every((r) => !('unassigned' in r)), 'only the unassigned row carries the flag');
	assert.deepEqual(s.totals, { active: 2, waiting: 0, done: 0, stuck: 0 });
});

test('person filter keeps only the named rows, and the totals follow it', () => {
	const issues = [issue('P-1', { assignee: 'ana' }), issue('P-2', { assignee: 'bot' }), issue('P-3')];
	const s = buildSprint({ issues, members, now: NOW, options: { people: ['bot', UNASSIGNED] } });
	assert.deepEqual(s.rows.map((r) => r.person), ['bot', UNASSIGNED]);
	assert.equal(s.totals.active, 2);
	assert.equal(buildSprint({ issues, members, now: NOW, options: { people: [] } }).rows.length, 3, 'empty filter = everyone');
});

test('done is newest first; bad entries are skipped, never thrown', () => {
	const issues = [
		issue('D-1', { assignee: 'ana', statusType: 'completed', completed: daysAgo(5) }),
		issue('D-2', { assignee: 'ana', statusType: 'completed', completed: daysAgo(1) }),
		issue('D-3', { assignee: 'ana', statusType: 'completed', completed: 'not a date' }),
		null,
		{ title: 'no id', statusType: 'started' },
	];
	const ana = buildSprint({ issues, todos: { ana: [null, { title: 'no id' }] }, members, now: NOW }).rows[0];
	assert.deepEqual(ana.done.map((i) => i.id), ['D-2', 'D-1']);
	assert.equal(ana.active.length, 0);
});

test('2,000 issues and 200 todos build in well under a second', () => {
	const issues = [];
	const types = ['started', 'completed', 'backlog', 'unstarted', 'canceled'];
	for (let n = 1; n <= 2000; n += 1) {
		issues.push(issue(`L-${n}`, {
			assignee: n % 7 === 0 ? undefined : ['ana', 'bot', 'linear:Pat'][n % 3],
			statusType: types[n % types.length],
			completed: daysAgo(n % 30),
			updated: daysAgo(n % 20),
			relations: n % 11 === 0 ? { blockedBy: [`L-${n + 2}`] } : undefined,
		}));
	}
	const todos = { bot: Array.from({ length: 200 }, (_, i) => ({ id: todoId(i % 25, `t${i}`), title: `t${i}`, status: i % 4 ? undefined : 'blocked' })) };
	const t0 = performance.now();
	const s = buildSprint({ issues, todos, members, now: NOW });
	const ms = performance.now() - t0;
	assert.ok(ms < 1000, `took ${ms.toFixed(0)} ms`);
	assert.ok(s.totals.active > 0 && s.totals.done > 0 && s.totals.waiting > 0);
});

test('an archived or deleted blocker does not keep an issue waiting', () => {
	const issues = [
		issue('B-1', { assignee: 'ana', relations: { blockedBy: ['B-2'] } }),
		issue('B-2', { statusType: 'unstarted', archived: daysAgo(1) }),
		issue('B-3', { assignee: 'ana', relations: { blockedBy: ['B-4'] } }),
		issue('B-4', { statusType: 'unstarted', deleted: daysAgo(1) }),
	];
	const ana = buildSprint({ issues, members, now: NOW }).rows[0];
	assert.deepEqual(ana.active.map((i) => i.id), ['B-1', 'B-3']);
	assert.equal(ana.waiting.length, 0);
});

test('stuck items come first, even before a higher priority', () => {
	const issues = [
		issue('S-1', { assignee: 'ana', priority: 1, updated: daysAgo(1) }),
		issue('S-2', { assignee: 'ana', priority: 4, updated: daysAgo(9) }),
	];
	assert.deepEqual(buildSprint({ issues, members, now: NOW }).rows[0].active.map((i) => [i.id, i.priority]), [['S-2', 'low'], ['S-1', 'urgent']]);
});

test('issue priority: Linear numbers become words, 0 or anything else none; order urgent, high, medium, low, none', () => {
	const issues = [0, 4, 3, 'high', 2, 1].map((p, n) => issue(`R-${n}`, { assignee: 'ana', priority: p }));
	const active = buildSprint({ issues, members, now: NOW }).rows[0].active;
	assert.deepEqual(active.map((i) => i.priority), ['urgent', 'high', 'medium', 'low', undefined, undefined]);
});

test('an assignee or member literally named "unassigned" keeps its own row, apart from the unassigned issues', () => {
	const withMember = [...members, { name: 'unassigned', type: 'human', active: true }];
	const issues = [issue('U-1', { assignee: 'unassigned' }), issue('U-2'), issue('U-3', { assignee: 'linear:unassigned' })];
	const s = buildSprint({ issues, members: withMember, now: NOW });
	const byPerson = new Map(s.rows.map((r) => [r.person, r]));
	assert.deepEqual(byPerson.get('unassigned').active.map((i) => i.id), ['U-1']);
	assert.equal(byPerson.get('unassigned').member, true);
	assert.equal(byPerson.get('unassigned').unassigned, undefined);
	assert.deepEqual(byPerson.get(UNASSIGNED).active.map((i) => i.id), ['U-2']);
	assert.deepEqual(byPerson.get('linear:unassigned').active.map((i) => i.id), ['U-3']);
	assert.deepEqual(s.rows.map((r) => r.person), ['ana', 'unassigned', 'bot', 'linear:unassigned', UNASSIGNED], 'the named member ranks with the people; the bucket stays last');
	const only = buildSprint({ issues, members: withMember, now: NOW, options: { people: ['unassigned'] } });
	assert.deepEqual(only.rows.map((r) => r.person), ['unassigned'], 'filtering on the name does not pull in the bucket');
});
