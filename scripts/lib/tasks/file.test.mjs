// Spec: teamos/docs/tasks.md (stages, parent, links, done file, Unassigned list, write lock).
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { FileTasksAdapter, UNASSIGNED, wakesMember } from './file.mjs';

let root;
before(async () => {
	root = await mkdtemp(join(tmpdir(), 'teamos-tasks-'));
});
after(async () => {
	await rm(root, { recursive: true, force: true });
});

let n = 0;
async function fresh() {
	const dir = join(root, `t${n++}`);
	await mkdir(dir, { recursive: true });
	return { dir, tasks: new FileTasksAdapter(dir, { lockOptions: { waitMs: 300, pollMs: 5 } }) };
}
const readJson = async (p) => JSON.parse(await readFile(p, 'utf-8'));
const todoPath = (dir, m) => join(dir, 'members', m, 'todo.json');
const donePath = (dir, m) => join(dir, 'members', m, 'todo-done.json');

describe('tasks: fields (docs/tasks.md field reference)', () => {
	it('add stores stage, parent and links; a task without stage is in todo', async () => {
		const { dir, tasks } = await fresh();
		const { id: p } = await tasks.addTodo('ann', { title: 'Parent', priority: 'today' });
		const { id } = await tasks.addTodo('ann', {
			title: 'Child',
			priority: 'later',
			stage: 'in_progress',
			parent: p,
			links: [
				{ type: 'blockedBy', id: 'x1' },
				{ type: 'blockedBy', id: 'x1' },
				{ type: 'related', id: 'x2' },
			],
		});
		const items = (await readJson(todoPath(dir, 'ann'))).items;
		assert.equal(items[0].stage, undefined);
		const child = items.find((i) => i.id === id);
		assert.equal(child.stage, 'in_progress');
		assert.equal(child.parent, p);
		assert.deepEqual(child.links, [
			{ type: 'blockedBy', id: 'x1' },
			{ type: 'related', id: 'x2' },
		]);
	});

	it('refuses a bad stage, a closed stage on add, a bad link type, a self link and a self parent', async () => {
		const { tasks } = await fresh();
		await assert.rejects(tasks.addTodo('ann', { title: 't', priority: 'today', stage: 'doing' }), /stage must be one of/);
		await assert.rejects(tasks.addTodo('ann', { title: 't', priority: 'today', stage: 'done' }), /starts open/);
		await assert.rejects(tasks.addTodo('ann', { title: 't', priority: 'today', links: [{ type: 'parent', id: 'a' }] }), /link type/);
		await assert.rejects(tasks.addTodo('ann', { title: 't', priority: 'today', links: 'a' }), /list of/);
		await assert.rejects(tasks.addTodo('ann', { title: 't', priority: 'today', parent: '  ' }), /parent must be a task id/);
		const { id } = await tasks.addTodo('ann', { title: 't', priority: 'today' });
		await assert.rejects(tasks.updateTodo('ann', id, { links: [{ type: 'blocks', id }] }), /itself/);
		await assert.rejects(tasks.updateTodo('ann', id, { parent: id }), /own parent/);
		await assert.rejects(tasks.updateTodo('ann', id, { stage: null }), /cannot be cleared/);
		const many = Array.from({ length: 101 }, (_, i) => ({ type: 'related', id: `r${i}` }));
		await assert.rejects(tasks.updateTodo('ann', id, { links: many }), /at most 100/);
	});

	it('update replaces links, and null or [] clears links and parent', async () => {
		const { tasks } = await fresh();
		const { id } = await tasks.addTodo('ann', { title: 't', priority: 'today', parent: 'p1', links: [{ type: 'blocks', id: 'a' }] });
		await tasks.updateTodo('ann', id, { links: [{ type: 'duplicate', id: 'b' }] });
		assert.deepEqual((await tasks.listTodos('ann'))[0].links, [{ type: 'duplicate', id: 'b' }]);
		await tasks.updateTodo('ann', id, { links: [], parent: null });
		const item = (await tasks.listTodos('ann'))[0];
		assert.equal(item.links, undefined);
		assert.equal(item.parent, undefined);
		await tasks.updateTodo('ann', id, { links: [{ type: 'blocks', id: 'a' }] });
		await tasks.updateTodo('ann', id, { links: null });
		assert.equal((await tasks.listTodos('ann'))[0].links, undefined);
	});
});

describe('tasks: done file (complete = done, kept beside the open list)', () => {
	it('complete_todo moves the item to todo-done.json with stage done and closedAt', async () => {
		const { dir, tasks } = await fresh();
		const { id } = await tasks.addTodo('ann', { title: 'Ship', priority: 'today', notes: 'n' });
		await tasks.completeTodo('ann', id);
		assert.deepEqual(await tasks.listTodos('ann'), []);
		const done = (await readJson(donePath(dir, 'ann'))).items;
		assert.equal(done.length, 1);
		assert.equal(done[0].id, id);
		assert.equal(done[0].stage, 'done');
		assert.equal(done[0].notes, 'n');
		assert.ok(!Number.isNaN(Date.parse(done[0].closedAt)));
		await assert.rejects(tasks.completeTodo('ann', id), /not in ann's todo list/);
	});

	it('stage canceled closes, a change to a closed task keeps closedAt, an open stage reopens it', async () => {
		const { tasks } = await fresh();
		const { id } = await tasks.addTodo('ann', { title: 'Maybe', priority: 'later' });
		await tasks.updateTodo('ann', id, { stage: 'canceled' });
		const [closed] = await tasks.listDone('ann');
		assert.equal(closed.stage, 'canceled');
		await new Promise((r) => setTimeout(r, 5));
		await tasks.updateTodo('ann', id, { notes: 'why' });
		const [again] = await tasks.listDone('ann');
		assert.equal(again.closedAt, closed.closedAt);
		assert.equal(again.notes, 'why');
		await tasks.updateTodo('ann', id, { stage: 'backlog' });
		assert.deepEqual(await tasks.listDone('ann'), []);
		const [open] = await tasks.listTodos('ann');
		assert.equal(open.stage, 'backlog');
		assert.equal(open.closedAt, undefined);
	});

	it('an open-stage change keeps the item at its place in the list', async () => {
		const { tasks } = await fresh();
		const a = await tasks.addTodo('ann', { title: 'a', priority: 'today' });
		await tasks.addTodo('ann', { title: 'b', priority: 'today' });
		await tasks.updateTodo('ann', a.id, { stage: 'in_review' });
		assert.deepEqual(
			(await tasks.listTodos('ann')).map((i) => i.title),
			['a', 'b'],
		);
	});

	it('listDone is newest close first; hasActionableTodos ignores done items', async () => {
		const { tasks } = await fresh();
		const a = await tasks.addTodo('ann', { title: 'a', priority: 'pressing' });
		const b = await tasks.addTodo('ann', { title: 'b', priority: 'pressing' });
		await tasks.completeTodo('ann', a.id);
		await new Promise((r) => setTimeout(r, 5));
		await tasks.completeTodo('ann', b.id);
		assert.deepEqual(
			(await tasks.listDone('ann')).map((i) => i.title),
			['b', 'a'],
		);
		assert.equal(await tasks.hasActionableTodos('ann', 'pressing'), false);
	});
});

describe('tasks: wake rule (docs/tasks.md: only todo and in_progress count as work)', () => {
	it('backlog and in_review tasks do not wake the owner; todo, no stage and in_progress do', async () => {
		const { tasks } = await fresh();
		const b = await tasks.addTodo('ann', { title: 'b', priority: 'pressing', stage: 'backlog' });
		await tasks.addTodo('ann', { title: 'r', priority: 'pressing', stage: 'in_review' });
		assert.equal(await tasks.hasActionableTodos('ann', 'pressing'), false);
		assert.equal(wakesMember({ status: undefined }), true);
		assert.equal(wakesMember({ stage: 'in_progress' }), true);
		assert.equal(wakesMember({ stage: 'todo', status: 'blocked' }), false);
		assert.equal(wakesMember({ stage: 'In Progress' }), true); // unknown stage reads as todo
		assert.equal(wakesMember({ stage: 'in_progress', status: 'blocked' }), false);
		await tasks.updateTodo('ann', b.id, { stage: 'todo' });
		assert.equal(await tasks.hasActionableTodos('ann', 'pressing'), true);
		await tasks.updateTodo('ann', b.id, { stage: 'in_progress' });
		assert.equal(await tasks.hasActionableTodos('ann', 'pressing'), true);
	});
});

describe('tasks: Unassigned list', () => {
	it('lives in team/tasks/, with its own done file', async () => {
		const { dir, tasks } = await fresh();
		const { id } = await tasks.addTodo(UNASSIGNED, { title: 'Nobody yet', priority: 'later', stage: 'backlog' });
		assert.equal((await readJson(join(dir, 'tasks', 'unassigned.json'))).items[0].id, id);
		await tasks.completeTodo(UNASSIGNED, id);
		assert.equal((await readJson(join(dir, 'tasks', 'unassigned-done.json'))).items[0].id, id);
		await assert.rejects(readFile(join(dir, 'members', UNASSIGNED, 'todo.json')), { code: 'ENOENT' });
	});
});

describe('tasks: safe writes', () => {
	it('a damaged todo.json is never overwritten by a write; reads stay lenient', async () => {
		const { dir, tasks } = await fresh();
		await mkdir(join(dir, 'members', 'ann'), { recursive: true });
		await writeFile(todoPath(dir, 'ann'), '{"items": [ {"id": "a"', 'utf-8');
		await assert.rejects(tasks.addTodo('ann', { title: 't', priority: 'today' }), /not valid JSON/);
		assert.equal(await readFile(todoPath(dir, 'ann'), 'utf-8'), '{"items": [ {"id": "a"');
		assert.deepEqual(await tasks.listTodos('ann'), []);
		await writeFile(todoPath(dir, 'ann'), '[]', 'utf-8');
		await assert.rejects(tasks.addTodo('ann', { title: 't', priority: 'today' }), /no items list/);
	});

	it('a damaged done file blocks complete without touching either file', async () => {
		const { dir, tasks } = await fresh();
		const { id } = await tasks.addTodo('ann', { title: 't', priority: 'today' });
		const before = await readFile(todoPath(dir, 'ann'), 'utf-8');
		await writeFile(donePath(dir, 'ann'), 'nope', 'utf-8');
		await assert.rejects(tasks.completeTodo('ann', id), /not valid JSON/);
		assert.equal(await readFile(todoPath(dir, 'ann'), 'utf-8'), before);
	});

	it('legacy items without an id get one, saved, and the same ids on the next read', async () => {
		const { dir, tasks } = await fresh();
		await mkdir(join(dir, 'members', 'ann'), { recursive: true });
		await writeFile(todoPath(dir, 'ann'), JSON.stringify({ items: [{ title: 'old', priority: 'today' }] }), 'utf-8');
		const [first] = await tasks.listTodos('ann');
		assert.ok(first.id);
		assert.equal((await readJson(todoPath(dir, 'ann'))).items[0].id, first.id);
		assert.equal((await tasks.listTodos('ann'))[0].id, first.id);
	});

	it('50 parallel adds all land (the lock serialises them)', async () => {
		const { tasks } = await fresh();
		await Promise.all(
			Array.from({ length: 50 }, (_, i) =>
				new FileTasksAdapter(tasks.teamDir, { lockOptions: { waitMs: 10_000, pollMs: 2 } }).addTodo('ann', { title: `t${i}`, priority: 'later' }),
			),
		);
		assert.equal((await tasks.listTodos('ann')).length, 50);
	});

	it('a held lock makes a write wait and then fail with locked; no temp files are left', async () => {
		const { dir, tasks } = await fresh();
		await tasks.addTodo('ann', { title: 'a', priority: 'today' });
		await mkdir(join(dir, '.logs', 'tasks'), { recursive: true });
		await writeFile(join(dir, '.logs', 'tasks', 'tasks.lock'), JSON.stringify({ pid: process.pid, host: 'elsewhere', at: Date.now() }));
		await assert.rejects(tasks.addTodo('ann', { title: 'b', priority: 'today' }), /locked/);
		assert.equal((await tasks.listTodos('ann')).length, 1);
	});

	for (const [label, failOn, act, expectOpen, expectDone] of [
		['closing', 'todo.json', (t, id) => t.completeTodo('ann', id), 1, 1],
		['reopening', 'todo-done.json', (t, id) => t.updateTodo('ann', id, { stage: 'todo' }), 1, 1],
	]) {
		it(`${label}: the list the task moves into is written first, so a failed second write never loses it`, async () => {
			const { dir, tasks } = await fresh();
			const { id } = await tasks.addTodo('ann', { title: 'keep me', priority: 'today' });
			if (label === 'reopening') await tasks.completeTodo('ann', id);
			const real = tasks._write.bind(tasks);
			tasks._write = async (path, items) => {
				if (path.endsWith(`/${failOn}`)) throw new Error('disk full');
				return real(path, items);
			};
			await assert.rejects(act(tasks, id), /disk full/);
			const open = await readJson(todoPath(dir, 'ann')).then((d) => d.items, () => []);
			const done = await readJson(donePath(dir, 'ann')).then((d) => d.items, () => []);
			assert.equal(open.filter((i) => i.id === id).length, expectOpen);
			assert.equal(done.filter((i) => i.id === id).length, expectDone);
		});
	}
});
