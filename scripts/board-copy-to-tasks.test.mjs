// Plan T3 (docs/teamos-tasks-board-replan, points 4 and 7, and the T3 row): the one-time copy of the Linear archive into
// TeamOS tasks. Made-up board only: no Linear text, name or address.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BoardStore } from './lib/board/index.mjs';
import { CopyError, applyCopy, formatPlan, planCopy, readArchive, readExisting, stopLines } from './lib/board-copy/copy.mjs';
import { FileTasksAdapter, UNASSIGNED, wakesMember } from './lib/tasks/file.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, 'board-copy-to-tasks.mjs');
const MEMBERS = [{ name: 'alice', active: true }, { name: 'bob', active: true }, { name: 'gone', active: false }];
const NAMES = new Set(['alice', 'bob']);

const issue = (id, extra = {}) => ({
	fields: { id, linearId: `lin-${id}`, team: 'PSE', title: `Made-up ${id}`, status: 'Todo', statusType: 'unstarted', priority: 3, created: `2025-01-0${id.slice(4)}T00:00:00.000Z`, source: { system: 'linear' }, ...extra },
	body: `Made-up text of ${id}.`,
});

/** PSE-1 open (alice, project demo, blocked by PSE-2 which is open), PSE-2 open (nobody), PSE-3 done (bob, blocks PSE-4),
 * PSE-4 open (bob, blocked only by the finished PSE-3, parent PSE-1), PSE-5 canceled (a person who left), PSE-6 done in
 * project old (Completed, no open task), PSE-7 open in project shut (Canceled in Linear). */
const ISSUES = [
	issue('PSE-1', { assignee: 'alice', project: 'demo', relations: { blockedBy: ['PSE-2'] } }),
	issue('PSE-2', { status: 'Backlog', statusType: 'backlog', relations: { blocks: ['PSE-1'] } }),
	issue('PSE-3', { assignee: 'bob', status: 'Done', statusType: 'completed', completed: '2025-03-01T00:00:00.000Z', relations: { blocks: ['PSE-4'] }, prs: [{ url: 'https://example.invalid/pr/1', repo: 'r', number: 1, state: 'merged' }] }),
	issue('PSE-4', { assignee: 'bob', parent: 'PSE-1', relations: { blockedBy: ['PSE-3'] } }),
	issue('PSE-5', { assignee: 'linear:someone', status: 'Canceled', statusType: 'canceled', canceled: '2025-04-01T00:00:00.000Z' }),
	issue('PSE-6', { assignee: 'alice', project: 'old', status: 'Done', statusType: 'completed', completed: '2025-05-01T00:00:00.000Z' }),
	issue('PSE-7', { assignee: 'alice', project: 'shut', status: 'Started', statusType: 'started' }),
];
const PROJECTS = [
	{ fields: { code: 'demo', name: 'Demo', statusType: 'started', status: 'In Progress', source: { system: 'linear' } }, body: 'A made-up project.' },
	{ fields: { code: 'old', name: 'Old', statusType: 'completed', status: 'Completed', source: { system: 'linear' } }, body: '' },
	{ fields: { code: 'shut', name: 'Shut', statusType: 'canceled', status: 'Canceled', source: { system: 'linear' } }, body: '' },
	{ fields: { code: 'unused', name: 'Unused', statusType: 'planned', status: 'Planned', source: { system: 'linear' } }, body: '' },
];

async function sandbox({ projectsJson = { projects: [{ code: 'keep', name: 'Kept', status: 'active' }] } } = {}) {
	const root = mkdtempSync(join(tmpdir(), 'board-copy-'));
	const workspace = join(root, 'pollen-bot');
	const team = join(workspace, 'team');
	const board = join(team, 'board');
	mkdirSync(board, { recursive: true });
	writeFileSync(join(workspace, 'teamos.config.json'), JSON.stringify({ board: { path: 'team/board' } }));
	writeFileSync(join(team, 'members.json'), JSON.stringify({ members: MEMBERS }));
	writeFileSync(join(team, 'projects.json'), JSON.stringify(projectsJson));
	const store = new BoardStore({ dir: board, lockDir: join(root, 'locks') });
	for (const i of ISSUES) await store.writeIssue(i, { expect: 'new' });
	await store.writeThread('PSE-1', [{ time: '2025-02-01T09:00:00.000Z', author: 'alice', id: 'cm-1', source: 'linear', body: 'Made-up comment.' }], { expect: 'new' });
	for (const p of PROJECTS) await store.writeProject(p, { expect: 'new' });
	mkdirSync(join(board, 'issues', '.sync-tmp')); // a sync tool's hidden folder is not a team
	writeFileSync(join(board, 'issues', '.sync-tmp', 'PSE-99.md'), 'partial');
	return { root, workspace, team, board, store, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const readList = (path) => {
	try {
		return JSON.parse(readFileSync(path, 'utf8')).items;
	} catch {
		return [];
	}
};
const lists = (s, who) => {
	const base = who === UNASSIGNED ? join(s.team, 'tasks', 'unassigned') : join(s.team, 'members', who, 'todo');
	return { open: readList(`${base}.json`), done: readList(`${base}-done.json`) };
};
const byLinear = (items, id) => items.find((t) => t.linearId === id);

async function copy(s) {
	const archive = await readArchive(s.store, s.board);
	const plan = planCopy(archive, { memberNames: NAMES, existing: await readExisting(s.team, NAMES) });
	await applyCopy(plan, { teamDir: s.team, adapter: new FileTasksAdapter(s.team) });
	return plan;
}

test('T3: every issue lands once, open in the todo file and finished in the done file of its owner or Unassigned', async () => {
	const s = await sandbox();
	try {
		await copy(s);
		const alice = lists(s, 'alice');
		const bob = lists(s, 'bob');
		const un = lists(s, UNASSIGNED);
		assert.deepEqual(alice.open.map((t) => t.linearId).sort(), ['PSE-1', 'PSE-7']);
		assert.deepEqual(alice.done.map((t) => t.linearId), ['PSE-6']);
		assert.deepEqual(bob.open.map((t) => t.linearId), ['PSE-4']);
		assert.deepEqual(bob.done.map((t) => t.linearId), ['PSE-3']);
		assert.deepEqual(un.open.map((t) => t.linearId), ['PSE-2']);
		assert.deepEqual(un.done.map((t) => t.linearId), ['PSE-5'], 'a person who left = Unassigned');
		assert.equal(byLinear(bob.done, 'PSE-3').closedAt, '2025-03-01T00:00:00.000Z');
		assert.equal(byLinear(un.done, 'PSE-5').stage, 'canceled');
		assert.equal(byLinear(bob.done, 'PSE-3').prs[0].number, 1);
	} finally {
		s.cleanup();
	}
});

test('T3: parent and links point at the copied task ids; blocked only while a blocker is open', async () => {
	const s = await sandbox();
	try {
		await copy(s);
		const p1 = byLinear(lists(s, 'alice').open, 'PSE-1');
		const p2 = byLinear(lists(s, UNASSIGNED).open, 'PSE-2');
		const p3 = byLinear(lists(s, 'bob').done, 'PSE-3');
		const p4 = byLinear(lists(s, 'bob').open, 'PSE-4');
		assert.equal(p1.status, 'blocked');
		assert.deepEqual(p1.links, [{ type: 'blockedBy', id: p2.id }]);
		assert.equal(p4.status, undefined, 'its only blocker is finished');
		assert.deepEqual(p4.links, [{ type: 'blockedBy', id: p3.id }]);
		assert.equal(p4.parent, p1.id);
		assert.match(p1.notes, /Made-up text of PSE-1\./);
		assert.match(p1.notes, /Made-up comment\./, 'open task notes carry the thread');
		assert.doesNotMatch(p3.notes, /Made-up text/, 'finished task notes are the pointer only');
	} finally {
		s.cleanup();
	}
});

test('point 4: projects named by an issue are added; a finished project with open tasks is active; existing codes stay', async () => {
	const s = await sandbox();
	try {
		const plan = await copy(s);
		const projects = JSON.parse(readFileSync(join(s.team, 'projects.json'), 'utf8')).projects;
		assert.deepEqual(projects.map((p) => p.code), ['keep', 'demo', 'old', 'shut']);
		const status = Object.fromEntries(projects.map((p) => [p.code, p.status]));
		assert.deepEqual(status, { keep: 'active', demo: 'active', old: 'completed', shut: 'active' });
		assert.equal(plan.unusedProjects, 1);
		assert.equal(byLinear(lists(s, 'alice').open, 'PSE-1').projectCode, 'demo');
	} finally {
		s.cleanup();
	}
});

test('parked (Van 2026-12-11): an open issue archived in Linear goes, with its owner, to the paused parked project; a finished one keeps its project', async () => {
	const s = await sandbox();
	try {
		await s.store.writeIssue(issue('PSE-8', { assignee: 'bob', project: 'unused', status: 'Backlog', statusType: 'backlog', archived: '2026-03-02T00:00:00.000Z' }), { expect: 'new' });
		await s.store.writeIssue(issue('PSE-10', { created: '2025-01-10T00:00:00.000Z', assignee: 'alice', status: 'Started', statusType: 'started', archived: '2026-03-02T00:00:00.000Z' }), { expect: 'new' });
		await s.store.writeIssue(issue('PSE-9', { assignee: 'alice', project: 'old', status: 'Done', statusType: 'completed', completed: '2025-06-01T00:00:00.000Z', archived: '2026-03-02T00:00:00.000Z' }), { expect: 'new' });
		const plan = await copy(s);
		assert.equal(plan.parked, 2);
		assert.match(formatPlan(plan), /^parked: 2 open issue\(s\) archived in Linear go to project oldJiraBacklog \(paused\)$/m);
		const projects = JSON.parse(readFileSync(join(s.team, 'projects.json'), 'utf8')).projects;
		const parked = projects.find((p) => p.code === 'oldJiraBacklog');
		assert.equal(parked.name, 'Old Jira backlog');
		assert.equal(parked.status, 'paused');
		assert.match(parked.description, /^2 open issue/);
		assert.ok(!projects.some((p) => p.code === 'unused'), 'a project named only by a parked task is not copied');
		assert.equal(plan.unusedProjects, 1);
		const t8 = byLinear(lists(s, 'bob').open, 'PSE-8');
		assert.equal(t8.projectCode, 'oldJiraBacklog');
		assert.equal(t8.stage, 'backlog');
		assert.match(t8.notes, /Parked: archived in Linear 2026-03-02; Linear stage backlog; Linear project unused\./);
		const t0 = byLinear(lists(s, 'alice').open, 'PSE-10');
		assert.equal(t0.stage, 'backlog', 'a parked task never wakes its owner');
		assert.equal(wakesMember(t0), false);
		assert.equal(byLinear(lists(s, 'alice').done, 'PSE-9').projectCode, 'old');
	} finally {
		s.cleanup();
	}
});

test('parked: the parked code already in projects.json but not paused, or used by a Linear project, is refused before any write', async () => {
	const s = await sandbox({ projectsJson: { projects: [{ code: 'oldJiraBacklog', name: 'Old Jira backlog', status: 'active' }] } });
	try {
		const before = readFileSync(join(s.team, 'projects.json'), 'utf8');
		await assert.rejects(copy(s), (e) => e instanceof CopyError && e.code === 'project-check');
		assert.equal(readFileSync(join(s.team, 'projects.json'), 'utf8'), before);
	} finally {
		s.cleanup();
	}
	const t = await sandbox();
	try {
		await t.store.writeProject({ fields: { code: 'oldJiraBacklog', name: 'Clash', statusType: 'started', status: 'In Progress', source: { system: 'linear' } }, body: '' }, { expect: 'new' });
		await assert.rejects(copy(t), (e) => e instanceof CopyError && e.code === 'project-check');
		assert.equal(lists(t, 'alice').open.length, 0);
	} finally {
		t.cleanup();
	}
});

test('point 4: an open task naming an existing finished project is refused before any write', async () => {
	const s = await sandbox({ projectsJson: { projects: [{ code: 'demo', name: 'Demo', status: 'completed' }] } });
	try {
		await assert.rejects(copy(s), (e) => e instanceof CopyError && e.code === 'project-check');
		assert.deepEqual(lists(s, 'alice').open, []);
	} finally {
		s.cleanup();
	}
});

test('point 7: a second run is refused and changes nothing', async () => {
	const s = await sandbox();
	try {
		await copy(s);
		const before = readFileSync(join(s.team, 'members', 'alice', 'todo.json'), 'utf8');
		await assert.rejects(copy(s), (e) => e instanceof CopyError && e.code === 'already-copied');
		assert.equal(readFileSync(join(s.team, 'members', 'alice', 'todo.json'), 'utf8'), before);
	} finally {
		s.cleanup();
	}
});

test('point 7: a task id already taken is refused', async () => {
	const s = await sandbox();
	try {
		const archive = await readArchive(s.store, s.board);
		const existing = await readExisting(s.team, NAMES);
		existing.taskIds.add('2025-01-01T00-00-00.000Z-pse1');
		assert.throws(() => planCopy(archive, { memberNames: NAMES, existing }), (e) => e.code === 'duplicate-id');
		const twins = { issues: [archive.issues[0], { ...archive.issues[0], fields: { ...archive.issues[0].fields } }], projects: archive.projects };
		const fresh = await readExisting(s.team, NAMES);
		assert.throws(() => planCopy(twins, { memberNames: NAMES, existing: fresh }), (e) => e.code === 'duplicate-id');
	} finally {
		s.cleanup();
	}
});

test('point 7: a copy that lands between plan and apply stops the apply under the lock', async () => {
	const s = await sandbox();
	try {
		const archive = await readArchive(s.store, s.board);
		const plan = planCopy(archive, { memberNames: NAMES, existing: await readExisting(s.team, NAMES) });
		await copy(s);
		const before = lists(s, [...plan.owners.keys()][0]);
		await assert.rejects(applyCopy(plan, { teamDir: s.team, adapter: new FileTasksAdapter(s.team) }), (e) => {
			assert.equal(e.code, 'already-copied');
			assert.deepEqual(e.written, []);
			assert.equal(e.inProgress, undefined, 'refused inside the callback, before any write');
			assert.equal(e.unchanged, [...plan.owners.keys()][0]);
			return true;
		});
		assert.deepEqual(lists(s, [...plan.owners.keys()][0]), before);
	} finally {
		s.cleanup();
	}
});

test('a damaged member file stops the copy before any write (projects.json included)', async () => {
	const s = await sandbox();
	try {
		mkdirSync(join(s.team, 'members', 'bob'), { recursive: true });
		writeFileSync(join(s.team, 'members', 'bob', 'todo.json'), '{"items": "not a list"}');
		const projectsBefore = readFileSync(join(s.team, 'projects.json'), 'utf8');
		await assert.rejects(copy(s), (e) => e instanceof CopyError && e.code === 'damaged');
		assert.equal(readFileSync(join(s.team, 'projects.json'), 'utf8'), projectsBefore);
		assert.deepEqual(lists(s, 'alice'), { open: [], done: [] });
		assert.deepEqual(lists(s, UNASSIGNED), { open: [], done: [] });
	} finally {
		s.cleanup();
	}
});

test('a copy stopped part-way says who was written, and a new run finishes the rest with every issue once', async () => {
	const s = await sandbox();
	try {
		class FailsOnBob extends FileTasksAdapter {
			async _write(path, items) {
				if (path.includes(join('members', 'bob'))) throw new Error('made-up disk full');
				return super._write(path, items);
			}
		}
		const archive = await readArchive(s.store, s.board);
		const plan = planCopy(archive, { memberNames: NAMES, existing: await readExisting(s.team, NAMES) });
		await assert.rejects(applyCopy(plan, { teamDir: s.team, adapter: new FailsOnBob(s.team) }), (e) => {
			assert.ok(Array.isArray(e.written) && e.written.includes('alice') && !e.written.includes('bob'));
			assert.equal(e.inProgress, 'bob');
			assert.equal(e.unchanged, undefined);
			return true;
		});
		const second = await copy(s);
		assert.ok(second.complete.has('alice') && !second.complete.has('bob'));
		const all = [UNASSIGNED, 'alice', 'bob'].flatMap((o) => [...lists(s, o).open, ...lists(s, o).done]);
		assert.equal(all.length, ISSUES.length);
		assert.equal(new Set(all.map((t) => t.linearId)).size, ISSUES.length);
		await assert.rejects(copy(s), (e) => e.code === 'already-copied');
	} finally {
		s.cleanup();
	}
});

test('an owner holding only some of their copied issues is refused, nothing more written', async () => {
	const s = await sandbox();
	try {
		await copy(s);
		const path = join(s.team, 'members', 'alice', 'todo.json');
		const data = JSON.parse(readFileSync(path, 'utf8'));
		data.items = data.items.slice(1);
		writeFileSync(path, JSON.stringify(data));
		const archive = await readArchive(s.store, s.board);
		const existing = await readExisting(s.team, NAMES);
		assert.throws(() => planCopy(archive, { memberNames: NAMES, existing }), (e) => e.code === 'already-copied' && /alice holds 2 of 3/.test(e.message));
	} finally {
		s.cleanup();
	}
});

test('a copied issue sitting with another owner than planned is refused at the plan', async () => {
	const s = await sandbox();
	try {
		mkdirSync(join(s.team, 'members', 'bob'), { recursive: true });
		writeFileSync(join(s.team, 'members', 'bob', 'todo.json'), JSON.stringify({ items: [{ id: 'made-up-1', title: 'x', priority: 'later', linearId: 'PSE-1' }] }));
		const archive = await readArchive(s.store, s.board);
		const existing = await readExisting(s.team, NAMES);
		assert.throws(() => planCopy(archive, { memberNames: NAMES, existing }), (e) => e.code === 'already-copied' && /different owner/.test(e.message));
	} finally {
		s.cleanup();
	}
});

test('a stopped copy plus an owner set inactive since is refused at the plan, not copied twice to Unassigned', async () => {
	const s = await sandbox();
	try {
		class FailsOnUnassigned extends FileTasksAdapter {
			async _mutate(owner, fn) {
				if (owner === UNASSIGNED) throw new Error('made-up lock timeout');
				return super._mutate(owner, fn);
			}
		}
		const archive = await readArchive(s.store, s.board);
		const plan = planCopy(archive, { memberNames: NAMES, existing: await readExisting(s.team, NAMES) });
		await assert.rejects(applyCopy(plan, { teamDir: s.team, adapter: new FailsOnUnassigned(s.team) }), (e) => {
			assert.deepEqual(e.written, ['alice']);
			assert.equal(e.inProgress, undefined, 'a lock timeout comes before the callback');
			assert.equal(e.unchanged, UNASSIGNED);
			return true;
		});
		const onlyBob = new Set(['bob']); // alice is set inactive before the rerun
		const existing = await readExisting(s.team, onlyBob);
		assert.equal(existing.byOwner.get('alice')?.size, 3);
		assert.throws(() => planCopy(archive, { memberNames: onlyBob, existing }), (e) => e.code === 'already-copied' && /different owner/.test(e.message));
	} finally {
		s.cleanup();
	}
});

test('projects.json with an array at its root is refused by the dry run and by the apply, nothing written', async () => {
	const s = await sandbox();
	try {
		const archive = await readArchive(s.store, s.board);
		const plan = planCopy(archive, { memberNames: NAMES, existing: await readExisting(s.team, NAMES) });
		writeFileSync(join(s.team, 'projects.json'), JSON.stringify([{ code: 'keep', name: 'Kept', status: 'active' }]));
		await assert.rejects(readExisting(s.team, NAMES), (e) => e instanceof CopyError && e.code === 'damaged');
		await assert.rejects(applyCopy(plan, { teamDir: s.team, adapter: new FileTasksAdapter(s.team) }), (e) => e.code === 'damaged');
		assert.ok(Array.isArray(JSON.parse(readFileSync(join(s.team, 'projects.json'), 'utf8'))));
		for (const o of [UNASSIGNED, 'alice', 'bob']) assert.deepEqual(lists(s, o), { open: [], done: [] });
	} finally {
		s.cleanup();
	}
});

test('a task file of any member folder with the wrong shape is refused by the dry run; a missing items list is empty', async () => {
	const s = await sandbox();
	try {
		const dir = join(s.team, 'members', 'gone'); // inactive and owns nothing in the plan
		mkdirSync(dir, { recursive: true });
		for (const bad of ['[]', 'null', '"x"', '{"items":"x"}', '{"items":{"0":{"linearId":"PSE-1"}}}']) {
			writeFileSync(join(dir, 'todo.json'), bad);
			await assert.rejects(readExisting(s.team, NAMES), (e) => e instanceof CopyError && e.code === 'damaged', bad);
		}
		writeFileSync(join(dir, 'todo.json'), '{}');
		writeFileSync(join(dir, 'todo-done.json'), '{"items":[]}');
		const existing = await readExisting(s.team, NAMES);
		assert.equal(existing.linearIds.size, 0);
	} finally {
		s.cleanup();
	}
});

test('a strict-read failure inside the lock leaves that owner unchanged and says so', async () => {
	const s = await sandbox();
	try {
		const bobTodo = join(s.team, 'members', 'bob', 'todo.json');
		class DamagedUnderLock extends FileTasksAdapter {
			async _mutate(owner, fn) {
				if (owner === 'bob') {
					mkdirSync(dirname(bobTodo), { recursive: true });
					writeFileSync(bobTodo, 'not json'); // damaged after the pre-write check
				}
				return super._mutate(owner, fn);
			}
		}
		const archive = await readArchive(s.store, s.board);
		const plan = planCopy(archive, { memberNames: NAMES, existing: await readExisting(s.team, NAMES) });
		await assert.rejects(applyCopy(plan, { teamDir: s.team, adapter: new DamagedUnderLock(s.team) }), (e) => {
			assert.ok(e.written.includes('alice') && !e.written.includes('bob'));
			assert.equal(e.inProgress, undefined);
			assert.equal(e.unchanged, 'bob');
			return true;
		});
		assert.equal(readFileSync(bobTodo, 'utf8'), 'not json');
	} finally {
		s.cleanup();
	}
});

test('stop lines: unchanged owner vs possibly partly written owner; nothing for other errors', () => {
	assert.deepEqual(stopLines(new Error('x')), []);
	const unchanged = Object.assign(new Error('x'), { written: [], unchanged: UNASSIGNED });
	assert.deepEqual(stopLines(unchanged), ['written before the stop: none', 'Unassigned unchanged', 'run again to finish the rest']);
	const partly = Object.assign(new Error('x'), { written: ['alice', UNASSIGNED], inProgress: 'bob' });
	assert.deepEqual(stopLines(partly), [
		'written before the stop: alice, Unassigned',
		'may be partly written: bob; finish or undo by hand before rerunning',
		'run again to finish the rest',
	]);
});

test('a stop at the first owner lists projects.json as written before the stop', async () => {
	const s = await sandbox();
	try {
		class FailsAtOnce extends FileTasksAdapter {
			async _mutate() {
				throw new Error('made-up lock timeout');
			}
		}
		const archive = await readArchive(s.store, s.board);
		const plan = planCopy(archive, { memberNames: NAMES, existing: await readExisting(s.team, NAMES) });
		assert.ok(plan.newProjects.length > 0, 'the fixture plans new projects');
		await assert.rejects(applyCopy(plan, { teamDir: s.team, adapter: new FailsAtOnce(s.team) }), (e) => {
			assert.deepEqual(e.written, []);
			assert.equal(e.projectsWritten, plan.newProjects.length);
			assert.equal(stopLines(e)[0], `written before the stop: projects.json (${plan.newProjects.length} new project(s))`);
			return true;
		});
		const codes = JSON.parse(readFileSync(join(s.team, 'projects.json'), 'utf8')).projects.map((p) => p.code);
		for (const p of plan.newProjects) assert.ok(codes.includes(p.code));
	} finally {
		s.cleanup();
	}
});

const cli = (s, ...extra) => {
	const r = spawnSync(process.execPath, [SCRIPT, '--workspace', s.workspace, ...extra], { env: { PATH: process.env.PATH, HOME: s.root }, encoding: 'utf8' });
	return { code: r.status, out: r.stdout, err: r.stderr };
};

test('CLI: the dry run prints counts only and writes nothing; --apply writes; a second --apply is refused', async () => {
	const s = await sandbox();
	try {
		const dry = cli(s);
		assert.equal(dry.code, 0, dry.err);
		assert.match(dry.out, /tasks: 7 \(open 4, finished 3\); blocked 1, with parent 1/);
		assert.match(dry.out, /Unassigned: open 1, finished 1/);
		assert.match(dry.out, /projects: 3 new/);
		assert.doesNotMatch(dry.out, /Made-up/, 'no title or text in the output');
		assert.deepEqual(lists(s, 'alice').open, []);
		const applied = cli(s, '--apply');
		assert.equal(applied.code, 0, applied.err);
		assert.equal(lists(s, 'alice').open.length, 2);
		const again = cli(s, '--apply');
		assert.equal(again.code, 1);
		assert.match(again.err, /already-copied/);
		assert.equal(cli(s, '--bogus').code, 2);
	} finally {
		s.cleanup();
	}
});
