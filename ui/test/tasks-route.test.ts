import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { notesTrimmer, teamosApi } from '../src/server/api-plugin.js';

// Spec: pollen-bot docs/teamos-tasks-board-replan-2026-12-07.md, row T2 ("Tasks API + fix the Todos tab") and
// Devon's point 8 (notes cut to a pointer when an imported task moves to an agent). GET /api/tasks lists every
// owner's open tasks and the recently finished ones; POST adds, PATCH changes, POST .../reassign moves one task
// between two owners' files under the tasks lock. Writes follow the inbox rule: a person's tasks by that person
// or an admin, an agent's by any signed-in member, the Unassigned list by any signed-in member. The whole-file
// PUT /api/members/<name>/todos is gone. Runs against the real file adapter in a scratch team folder.

const HEADER = 'tailscale-user-login';
const MEMBERS = [
	{ name: 'ivy', type: 'ai', email: 'ivy@example.test' },
	{ name: 'van', type: 'human', email: 'van@example.test' },
	{ name: 'kris', type: 'human', email: 'kris@example.test' },
	{ name: 'nate', type: 'human', email: 'nate@example.test', roles: ['admin'] },
];
const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

type Handler = (req: unknown, res: unknown, next: () => void) => Promise<void>;

async function setup({ locked = true, withTasks = true } = {}) {
	const teamDir = mkdtempSync(join(tmpdir(), 'tasks-route-'));
	dirs.push(teamDir);
	writeFileSync(join(teamDir, 'members.json'), JSON.stringify({ members: MEMBERS }));
	const { FileMessagingAdapter } = await import(new URL('../../scripts/lib/messaging/file.mjs', import.meta.url).href);
	const { FileTasksAdapter } = await import(new URL('../../scripts/lib/tasks/file.mjs', import.meta.url).href);
	const tasks = new FileTasksAdapter(teamDir, { lockOptions: { waitMs: 300 } });
	let handler: Handler | undefined;
	const plugin = teamosApi({
		teamDir,
		messagingAdapter: new FileMessagingAdapter(teamDir) as never,
		messagingAdapterName: 'file',
		scheduleAdapter: {} as never,
		scheduleAdapterName: 'file',
		tasks: withTasks ? (tasks as never) : undefined,
		auth: locked ? { trustProxy: true, identityHeaders: [HEADER] } : { trustProxy: false },
	}) as unknown as { configureServer(s: unknown): void };
	plugin.configureServer({ middlewares: { use: (h: Handler) => { handler = h; } } });
	assert.ok(handler);
	return { teamDir, tasks, handler: handler as Handler };
}

async function call(handler: Handler, url: string, as: string | null, body = '', method = 'POST'): Promise<{ status: number; body: any }> {
	let status = 0;
	let text = '';
	const headers: Record<string, string> = { host: 'dash:5173', 'content-type': 'application/json' };
	if (as) headers[HEADER] = `${as}@example.test`;
	const req = {
		url,
		method,
		headers,
		on(ev: string, fn: (x?: unknown) => void) {
			if (ev === 'data') queueMicrotask(() => fn(Buffer.from(body)));
			if (ev === 'end') queueMicrotask(() => queueMicrotask(() => fn()));
			return req;
		},
	};
	const res = { writeHead: (s: number) => { status = s; }, end: (t: string) => { text = t ?? ''; }, setHeader() {}, headersSent: false };
	await handler(req, res, () => { status = -1; });
	return { status, body: text ? JSON.parse(text) : undefined };
}

const add = (h: Handler, owner: string, as: string | null, input: Record<string, unknown>) =>
	call(h, `/api/tasks/${owner}`, as, JSON.stringify(input));
const owner = (view: any, name: string) => view.owners.find((o: any) => o.name === name);

test('GET /api/tasks: every member and _unassigned, open tasks and the ones finished within `days`', async () => {
	const { teamDir, handler, tasks } = await setup();
	await tasks.addTodo('van', { title: 'Open one', priority: 'today' });
	const old = await tasks.addTodo('van', { title: 'Done long ago', priority: 'later' });
	await tasks.completeTodo('van', old.id);
	// Back-date the close by 10 days in the file (as T3 imports real completion dates).
	const donePath = join(teamDir, 'members', 'van', 'todo-done.json');
	const done = JSON.parse(readFileSync(donePath, 'utf-8'));
	done.items[0].closedAt = new Date(Date.now() - 10 * 86_400_000).toISOString();
	writeFileSync(donePath, JSON.stringify(done));
	const recent = await tasks.addTodo('van', { title: 'Done today', priority: 'later' });
	await tasks.completeTodo('van', recent.id);
	await tasks.addTodo('_unassigned', { title: 'Nobody yet', priority: 'later' });

	const view = (await call(handler, '/api/tasks', 'kris', '', 'GET')).body;
	assert.equal(view.days, 7);
	assert.deepEqual(view.owners.map((o: any) => o.name), ['ivy', 'van', 'kris', 'nate', '_unassigned']);
	assert.deepEqual(owner(view, 'van').open.map((t: any) => t.title), ['Open one']);
	assert.deepEqual(owner(view, 'van').done.map((t: any) => t.title), ['Done today'], '10-day-old close is outside 7 days');
	assert.equal(owner(view, 'van').type, 'human');
	assert.equal(owner(view, '_unassigned').type, 'none');
	assert.deepEqual(owner(view, '_unassigned').open.map((t: any) => t.title), ['Nobody yet']);

	const wide = (await call(handler, '/api/tasks?days=30', 'kris', '', 'GET')).body;
	assert.equal(owner(wide, 'van').done.length, 2);
	assert.equal((await call(handler, '/api/tasks?days=9999', 'kris', '', 'GET')).body.days, 60, 'capped');
	assert.equal((await call(handler, '/api/tasks?days=abc', 'kris', '', 'GET')).body.days, 7, 'nonsense = default');
	assert.equal((await call(handler, '/api/tasks?days=-3', 'kris', '', 'GET')).body.days, 0);
	assert.equal((await call(handler, '/api/tasks?days=', 'kris', '', 'GET')).body.days, 7, 'empty = default');
});

test('POST adds through the adapter (id, lock, validation); a bad body is 400 and writes nothing', async () => {
	const { teamDir, handler, tasks } = await setup();
	const r = await add(handler, 'van', 'van', { title: '  Check the board  ', priority: 'today', stage: 'backlog' });
	assert.equal(r.status, 200);
	assert.match(r.body.id, /^\d{4}-\d{2}-\d{2}T/);
	const [item] = await tasks.listTodos('van');
	assert.equal(item.title, 'Check the board');
	assert.equal(item.stage, 'backlog');
	assert.equal((await add(handler, 'van', 'van', { title: '', priority: 'today' })).status, 400);
	assert.equal((await add(handler, 'van', 'van', { title: 'x', priority: 'urgent' })).status, 400);
	assert.equal((await add(handler, 'van', 'van', { title: 'x', priority: 'today', stage: 'done' })).status, 400);
	assert.equal((await call(handler, '/api/tasks/van', 'van', '{not json')).status, 400);
	assert.equal((await tasks.listTodos('van')).length, 1);
	assert.equal(existsSync(join(teamDir, 'members', 'kris', 'todo.json')), false);
});

test('PATCH changes one task; stage done moves it to the done file; unknown id is 404', async () => {
	const { handler, tasks } = await setup();
	const { id } = await tasks.addTodo('van', { title: 'Ship T2', priority: 'today' });
	const url = `/api/tasks/van/${encodeURIComponent(id)}`;
	assert.equal((await call(handler, url, 'van', JSON.stringify({ stage: 'in_progress', notes: 'started' }), 'PATCH')).status, 200);
	const [item] = await tasks.listTodos('van');
	assert.equal(item.stage, 'in_progress');
	assert.equal(item.notes, 'started');
	assert.equal((await call(handler, url, 'van', JSON.stringify({ stage: 'done' }), 'PATCH')).status, 200);
	assert.deepEqual(await tasks.listTodos('van'), []);
	assert.equal((await tasks.listDone('van'))[0].id, id);
	assert.equal((await call(handler, url, 'van', JSON.stringify({ stage: 'nowhere' }), 'PATCH')).status, 400);
	assert.equal((await call(handler, '/api/tasks/van/no-such-id', 'van', '{"title":"x"}', 'PATCH')).status, 404);
});

test('access: a person\'s tasks by that person or an admin; an agent\'s and Unassigned by any signed-in member', async () => {
	const { handler, tasks } = await setup();
	const { id } = await tasks.addTodo('van', { title: 'Mine', priority: 'today' });
	const url = `/api/tasks/van/${encodeURIComponent(id)}`;
	assert.equal((await add(handler, 'van', 'kris', { title: 'x', priority: 'today' })).status, 403);
	assert.equal((await call(handler, url, 'kris', '{"stage":"canceled"}', 'PATCH')).status, 403);
	assert.equal((await call(handler, `${url}/reassign`, 'kris', '{"to":"kris"}')).status, 403);
	assert.deepEqual((await tasks.listTodos('van')).map((t: any) => t.title), ['Mine'], 'nothing changed');
	assert.equal((await call(handler, url, 'nate', '{"priority":"later"}', 'PATCH')).status, 200, 'admin');
	assert.equal((await add(handler, 'ivy', 'kris', { title: 'For Ivy', priority: 'later' })).status, 200);
	assert.equal((await add(handler, '_unassigned', 'kris', { title: 'Loose', priority: 'later' })).status, 200);
	// Signed in with an e-mail that matches nobody: no writes anywhere, Unassigned included.
	assert.equal((await add(handler, '_unassigned', 'stranger', { title: 'x', priority: 'later' })).status, 403);
	assert.equal((await add(handler, 'ivy', 'stranger', { title: 'x', priority: 'later' })).status, 403);
	assert.equal((await tasks.listTodos('_unassigned')).length, 1);
});

test('unknown owners (an encoded van/., a departed name) are 404 and never reach the files', async () => {
	const { teamDir, handler } = await setup();
	for (const name of ['van%2F.', 'ivy%2F..%2Fvan', 'nobody', '..']) {
		assert.equal((await add(handler, name, 'nate', { title: 'x', priority: 'later' })).status, 404, name);
	}
	assert.equal(existsSync(join(teamDir, 'members', 'van', 'todo.json')), false);
	assert.equal(existsSync(join(teamDir, 'members', 'nobody')), false);
});

test('reassign moves the task with its fields to the other owner, open stays open, done stays done', async () => {
	const { handler, tasks } = await setup();
	const open = await tasks.addTodo('_unassigned', { title: 'Sort me', priority: 'today', stage: 'in_review', notes: 'why' });
	const r = await call(handler, `/api/tasks/_unassigned/${encodeURIComponent(open.id)}/reassign`, 'kris', '{"to":"van"}');
	assert.equal(r.status, 200);
	assert.equal(r.body.task.id, open.id);
	assert.deepEqual(await tasks.listTodos('_unassigned'), []);
	const [moved] = await tasks.listTodos('van');
	assert.deepEqual([moved.id, moved.title, moved.stage, moved.notes], [open.id, 'Sort me', 'in_review', 'why']);

	const fin = await tasks.addTodo('kris', { title: 'Old', priority: 'later' });
	await tasks.completeTodo('kris', fin.id);
	assert.equal((await call(handler, `/api/tasks/kris/${encodeURIComponent(fin.id)}/reassign`, 'kris', '{"to":"ivy"}')).status, 200);
	assert.deepEqual(await tasks.listTodos('ivy'), []);
	assert.equal((await tasks.listDone('ivy'))[0].id, fin.id);
	assert.deepEqual(await tasks.listDone('kris'), []);

	const base = `/api/tasks/van/${encodeURIComponent(open.id)}/reassign`;
	assert.equal((await call(handler, base, 'van', '{"to":"van"}')).status, 400, 'same owner');
	assert.equal((await call(handler, base, 'van', '{}')).status, 400, 'no target');
	assert.equal((await call(handler, base, 'van', 'null')).status, 400, 'null body');
	assert.equal((await call(handler, base, 'van', '{"to":"nobody"}')).status, 404, 'unknown target');
	assert.equal((await call(handler, `/api/tasks/van/missing/reassign`, 'van', '{"to":"kris"}')).status, 404);
	assert.equal((await tasks.listTodos('van')).length, 1, 'still with van');
});

test('reassign to an agent cuts long notes of an imported task to a pointer, after saving them; a person keeps them', async () => {
	const { handler, tasks, teamDir } = await setup();
	mkdirSync(join(teamDir, 'board', 'issues', 'PSE'), { recursive: true });
	writeFileSync(join(teamDir, 'board', 'issues', 'PSE', 'PSE-1061.md'), 'archive');
	const long = 'x'.repeat(5000);
	const { id } = await tasks.addTodo('_unassigned', { title: 'Imported', priority: 'later', notes: long });
	// T3 adds linearId; set it in the file as the importer will.
	const p = join(teamDir, 'tasks', 'unassigned.json');
	const data = JSON.parse(readFileSync(p, 'utf-8'));
	data.items[0].linearId = 'PSE-1061';
	writeFileSync(p, JSON.stringify(data));
	await call(handler, `/api/tasks/_unassigned/${encodeURIComponent(id)}/reassign`, 'kris', '{"to":"van"}');
	assert.equal((await tasks.listTodos('van'))[0].notes, long, 'a person keeps the full notes');
	await call(handler, `/api/tasks/van/${encodeURIComponent(id)}/reassign`, 'van', '{"to":"ivy"}');
	assert.equal(
		(await tasks.listTodos('ivy'))[0].notes,
		`Notes cut on reassignment to an agent. Full notes: team/tasks/notes/${id}.md; Linear description and comments: team/board/issues/PSE/PSE-1061.md.`,
	);
	assert.equal(readFileSync(join(teamDir, 'tasks', 'notes', `${id}.md`), 'utf-8'), long, 'nothing lost');
});

test('notesTrimmer keeps the notes when there is nothing safe to point at', async () => {
	const { teamDir } = await setup();
	const trim = notesTrimmer(teamDir);
	const long = 'x'.repeat(5000);
	assert.equal((await trim({ id: 'a1', notes: long })).notes, long, 'no linearId');
	assert.equal((await trim({ id: 'a1', notes: long, linearId: 'PSE-9' })).notes, long, 'archive file missing');
	mkdirSync(join(teamDir, 'board', 'issues', 'PSE'), { recursive: true });
	writeFileSync(join(teamDir, 'board', 'issues', 'PSE', 'PSE-9.md'), 'archive');
	assert.equal((await trim({ id: 'a1', notes: 'y'.repeat(4000), linearId: 'PSE-9' })).notes.length, 4000, 'at the limit');
	assert.equal((await trim({ id: 'a1', notes: long, linearId: '../../etc' })).notes, long, 'odd linear id');
	assert.equal((await trim({ id: '../x', notes: long, linearId: 'PSE-9' })).notes, long, 'odd task id: no file outside notes/');
	assert.equal(existsSync(join(teamDir, 'tasks', 'x.md')), false);
	// A second cut of grown notes keeps the earlier copy and appends the new text.
	await trim({ id: 'a2', notes: long, linearId: 'PSE-9' });
	await trim({ id: 'a2', notes: `${long}more`, linearId: 'PSE-9' });
	const saved = readFileSync(join(teamDir, 'tasks', 'notes', 'a2.md'), 'utf-8');
	assert.ok(saved.startsWith(long) && saved.endsWith(`${long}more`));
});

test('the whole-file PUT is gone; GET of the open list stays; no adapter = 501', async () => {
	const { handler, tasks, teamDir } = await setup();
	mkdirSync(join(teamDir, 'members', 'kris'), { recursive: true });
	await tasks.addTodo('van', { title: 'Keep me', priority: 'today' });
	const put = await call(handler, '/api/members/van/todos', 'van', '{"items":[]}', 'PUT');
	assert.notEqual(put.status, 200);
	assert.equal((await tasks.listTodos('van')).length, 1, 'file untouched');
	assert.equal((await call(handler, '/api/members/van/todos', 'van', '', 'GET')).body.items.length, 1);
	// An item without an id (an old hand edit) is read through the adapter: it comes back with an id.
	writeFileSync(join(teamDir, 'members', 'kris', 'todo.json'), JSON.stringify({ items: [{ title: 'No id', priority: 'today' }] }));
	assert.match((await call(handler, '/api/members/kris/todos', 'kris', '', 'GET')).body.items[0].id, /^\d{4}-/);
	// A name that is no member is read as a file, never through the adapter (which may write).
	mkdirSync(join(teamDir, 'members', 'nobody'), { recursive: true });
	const raw = JSON.stringify({ items: [{ title: 'Stray', priority: 'today' }] });
	writeFileSync(join(teamDir, 'members', 'nobody', 'todo.json'), raw);
	assert.equal((await call(handler, '/api/members/nobody/todos', 'kris', '', 'GET')).body.items[0].id, undefined);
	assert.equal(readFileSync(join(teamDir, 'members', 'nobody', 'todo.json'), 'utf-8'), raw, 'not written');
	const off = await setup({ withTasks: false });
	assert.equal((await call(off.handler, '/api/tasks', 'van', '', 'GET')).status, 501);
});

test('a held lock answers 503 and writes nothing', async () => {
	const { teamDir, handler, tasks } = await setup();
	mkdirSync(join(teamDir, '.logs', 'tasks'), { recursive: true });
	writeFileSync(join(teamDir, '.logs', 'tasks', 'tasks.lock'), JSON.stringify({ pid: process.pid, host: (await import('node:os')).hostname(), at: Date.now() }));
	assert.equal((await add(handler, 'ivy', 'kris', { title: 'x', priority: 'later' })).status, 503);
	rmSync(join(teamDir, '.logs', 'tasks', 'tasks.lock'));
	assert.deepEqual(await tasks.listTodos('ivy'), []);
});

test('unlocked (localhost dev): writes work without a signed-in member', async () => {
	const { handler, tasks } = await setup({ locked: false });
	assert.equal((await add(handler, 'van', null, { title: 'Dev', priority: 'later' })).status, 200);
	assert.equal((await add(handler, '_unassigned', null, { title: 'Dev', priority: 'later' })).status, 200);
	assert.equal((await tasks.listTodos('van')).length, 1);
});
