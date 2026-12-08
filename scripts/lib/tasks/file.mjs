import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { withLock } from '../board/lock.mjs';
import { isEffort, optionalEffort, patchEffort } from '../effort.mjs';
import { PRIORITY_ORDER } from '../scheduler.mjs';

/**
 * File-based tasks adapter.
 *
 * Implements the per-member todo protocol described in teamos/docs/tasks.md:
 *   - One file per member at team/members/<name>/todo.json holding the OPEN items
 *   - Finished items (stage `done` or `canceled`) move to team/members/<name>/todo-done.json,
 *     so the cycle prompt stays the open list while the board can still show recent work
 *   - Tasks with no owner live in team/tasks/unassigned.json (and unassigned-done.json),
 *     reached through the owner name `UNASSIGNED`
 *   - Opaque ids shaped `<isoTimestamp>-<4charRand>` (matches message ids)
 *
 * Every write takes one lock (`team/.logs/tasks/tasks.lock`, local to the machine) and reads
 * the file strictly: a file that cannot be parsed is an error, never an empty list that the
 * write would then save over it. Files are written to a temporary name and renamed.
 *
 * Agents never touch these files directly — they go through the MCP tools
 * wired up in scripts/lib/messaging/mcp-server.mjs. The runner reads the open
 * list via `listTodos` when building the cycle prompt.
 */

/** Owner name for tasks nobody owns yet (the board's Unassigned column). Not a valid member name. */
export const UNASSIGNED = '_unassigned';

/** Board stages, in column order. A task without `stage` is in `todo`. */
export const STAGES = ['backlog', 'todo', 'in_progress', 'in_review', 'done', 'canceled'];
export const OPEN_STAGES = ['backlog', 'todo', 'in_progress', 'in_review'];
export const CLOSED_STAGES = ['done', 'canceled'];
/** Stages that count as work for the runner. Backlog and in_review tasks wait without waking anyone. */
export const WAKE_STAGES = ['todo', 'in_progress'];

/** True when an item counts as work: not blocked, and in `todo` (or no or an unknown stage) or `in_progress`. */
export function wakesMember(item) {
	const stage = STAGES.includes(item.stage) ? item.stage : 'todo'; // unknown stage = todo, as sanitizeItem reads it
	return item.status !== 'blocked' && WAKE_STAGES.includes(stage);
}

/** Relation types a link may carry, as in the Linear copy. */
export const LINK_TYPES = ['blockedBy', 'blocks', 'related', 'duplicate'];
const MAX_LINKS = 100;
const MAX_REF = 200;

function makeTodoId() {
	const iso = new Date().toISOString().replace(/:/g, '-');
	const rand = Math.random().toString(36).slice(2, 6).padEnd(4, '0');
	return `${iso}-${rand}`;
}

function isValidPriority(p) {
	return PRIORITY_ORDER.includes(p);
}

/**
 * A move between the two files is two writes. If the second one fails, the task is in both files; a retry
 * must not add a third copy. These helpers keep exactly one copy of an id across both lists.
 */
function removeOtherCopies(list, id, keep) {
	for (let i = list.length - 1; i >= 0; i--) if (list[i].id === id && list[i] !== keep) list.splice(i, 1);
}

/** The first close time among the done-list copies of an id (ISO strings sort by time), or undefined. */
function earliestClose(done, id) {
	let first;
	for (const i of done) if (i.id === id && i.closedAt && (first === undefined || String(i.closedAt) < first)) first = String(i.closedAt);
	return first;
}

function isClosed(item) {
	return CLOSED_STAGES.includes(item.stage);
}

function checkStage(stage, tool) {
	if (!STAGES.includes(stage)) throw new Error(`${tool}: stage must be one of ${STAGES.join(', ')}`);
	return stage;
}

function checkRef(value, tool, field) {
	if (typeof value !== 'string' || !value.trim() || value.length > MAX_REF) {
		throw new Error(`${tool}: ${field} must be a task id (a non-empty string of at most ${MAX_REF} characters)`);
	}
	return value.trim();
}

/** Validate a links list; duplicates (same type and id) are dropped, order kept. */
function checkLinks(links, tool, selfId) {
	if (!Array.isArray(links)) throw new Error(`${tool}: links must be a list of { type, id }`);
	if (links.length > MAX_LINKS) throw new Error(`${tool}: at most ${MAX_LINKS} links`);
	const seen = new Set();
	const out = [];
	for (const link of links) {
		if (!link || typeof link !== 'object') throw new Error(`${tool}: links must be a list of { type, id }`);
		if (!LINK_TYPES.includes(link.type)) throw new Error(`${tool}: link type must be one of ${LINK_TYPES.join(', ')}`);
		const id = checkRef(link.id, tool, 'link id');
		if (selfId && id === selfId) throw new Error(`${tool}: a task cannot link to itself`);
		const key = `${link.type}\u0000${id}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push({ type: link.type, id });
	}
	return out;
}

function sanitizeItem(item) {
	const out = {
		id: typeof item.id === 'string' && item.id ? item.id : makeTodoId(),
		title: typeof item.title === 'string' ? item.title : '',
		priority: isValidPriority(item.priority) ? item.priority : 'later',
	};
	if (typeof item.description === 'string' && item.description) out.description = item.description;
	if (item.status === 'blocked') out.status = 'blocked';
	if (typeof item.notes === 'string' && item.notes) out.notes = item.notes;
	if (typeof item.projectCode === 'string' && item.projectCode) out.projectCode = item.projectCode;
	if (isEffort(item.effort)) out.effort = item.effort;
	if (STAGES.includes(item.stage)) out.stage = item.stage;
	if (typeof item.parent === 'string' && item.parent) out.parent = item.parent;
	if (Array.isArray(item.links) && item.links.length) out.links = item.links;
	return out;
}

function withIds(items) {
	let mutated = false;
	const out = items.map((item) => {
		if (typeof item.id === 'string' && item.id) return item;
		mutated = true;
		return { id: makeTodoId(), ...item };
	});
	return { items: out, mutated };
}

export class FileTasksAdapter {
	/**
	 * `lockOptions` is for tests (`{ waitMs, staleMs, pollMs }` of `withLock`).
	 */
	constructor(teamDir, { lockOptions } = {}) {
		this.teamDir = teamDir;
		this.lockDir = join(teamDir, '.logs', 'tasks');
		this.lockOptions = lockOptions;
	}

	_todoPath(member) {
		if (member === UNASSIGNED) return join(this.teamDir, 'tasks', 'unassigned.json');
		return join(this.teamDir, 'members', member, 'todo.json');
	}

	_donePath(member) {
		if (member === UNASSIGNED) return join(this.teamDir, 'tasks', 'unassigned-done.json');
		return join(this.teamDir, 'members', member, 'todo-done.json');
	}

	/** Lenient read for the read paths: a missing or damaged file is an empty list. */
	async _readItems(member, path = this._todoPath(member)) {
		try {
			const raw = await readFile(path, 'utf-8');
			const data = JSON.parse(raw);
			return Array.isArray(data.items) ? data.items : [];
		} catch {
			return [];
		}
	}

	/**
	 * Strict read for the write paths: `{ items, mutated }` (mutated = ids were backfilled). A missing
	 * file is an empty list; anything else that cannot be read or parsed throws, so a write never
	 * replaces a damaged file with an empty one.
	 */
	async _readStrict(path) {
		let raw;
		try {
			raw = await readFile(path, 'utf-8');
		} catch (err) {
			if (err.code === 'ENOENT') return { items: [], mutated: false };
			throw new Error(`tasks: ${path} cannot be read (${err.code ?? 'error'})`);
		}
		let data;
		try {
			data = JSON.parse(raw);
		} catch {
			throw new Error(`tasks: ${path} is not valid JSON; fix or move it before changing tasks`);
		}
		if (data === null || typeof data !== 'object' || Array.isArray(data) || (data.items !== undefined && !Array.isArray(data.items))) {
			throw new Error(`tasks: ${path} has no items list`);
		}
		return withIds(data.items ?? []);
	}

	async _write(path, items) {
		await mkdir(dirname(path), { recursive: true });
		const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
		try {
			await writeFile(tmp, `${JSON.stringify({ items }, null, '\t')}\n`, 'utf-8');
			await rename(tmp, path);
		} catch (err) {
			await unlink(tmp).catch(() => {});
			throw err;
		}
	}

	_locked(fn) {
		return withLock(this.lockDir, 'tasks', fn, this.lockOptions);
	}

	/**
	 * Run `fn({ open, done })` on one member's two lists under the lock, then write back the
	 * lists whose content changed. `fn` mutates the arrays in place and returns the result.
	 */
	async _mutate(member, fn) {
		return this._locked(async () => {
			const openPath = this._todoPath(member);
			const donePath = this._donePath(member);
			const openRead = await this._readStrict(openPath);
			const doneRead = await this._readStrict(donePath);
			const open = openRead.items;
			const done = doneRead.items;
			const before = {
				open: JSON.stringify(open),
				done: JSON.stringify(done),
				openIds: new Set(open.map((i) => i.id)),
				doneIds: new Set(done.map((i) => i.id)),
			};
			const result = await fn({ open, done });
			// Ids backfilled by the read count as a change: they are saved so later calls see the same ids.
			const writes = [];
			if (openRead.mutated || JSON.stringify(open) !== before.open) writes.push([openPath, open, before.openIds]);
			if (doneRead.mutated || JSON.stringify(done) !== before.done) writes.push([donePath, done, before.doneIds]);
			// The list a task moves INTO is written first: if the second write fails, the task is in both files
			// (recoverable), never in neither.
			const gained = ([, items, oldIds]) => items.some((i) => !oldIds.has(i.id));
			writes.sort((a, b) => Number(gained(b)) - Number(gained(a)));
			for (const [path, items] of writes) await this._write(path, items);
			return result;
		});
	}

	async listTodos(member) {
		let items = await this._readItems(member);
		if (withIds(items).mutated) {
			// Legacy items without an id: give them one, saved, so later calls see the same ids.
			items = await this._mutate(member, ({ open }) => [...open]).catch(() => withIds(items).items);
		}
		// Sort by priority (pressing → later); blocked items after actionable
		// within each priority; insertion order is the final tiebreaker.
		const indexed = items.map((item, idx) => ({ item, idx }));
		indexed.sort((a, b) => {
			const pa = PRIORITY_ORDER.indexOf(a.item.priority);
			const pb = PRIORITY_ORDER.indexOf(b.item.priority);
			if (pa !== pb) return pa - pb;
			const ba = a.item.status === 'blocked' ? 1 : 0;
			const bb = b.item.status === 'blocked' ? 1 : 0;
			if (ba !== bb) return ba - bb;
			return a.idx - b.idx;
		});
		return indexed.map((e) => e.item);
	}

	/** Finished tasks (stage done or canceled), newest close first. Lenient like `listTodos`. */
	async listDone(member) {
		const items = await this._readItems(member, this._donePath(member));
		return [...items].sort((a, b) => String(b.closedAt ?? '').localeCompare(String(a.closedAt ?? '')));
	}

	async addTodo(member, input) {
		if (!input || typeof input.title !== 'string' || !input.title.trim()) {
			throw new Error('add_todo: title is required');
		}
		if (!isValidPriority(input.priority)) {
			throw new Error(`add_todo: priority must be one of ${PRIORITY_ORDER.join(', ')}`);
		}
		const effort = optionalEffort(input.effort, 'add_todo');
		const id = makeTodoId();
		let stage;
		if (input.stage !== undefined && input.stage !== null) {
			stage = checkStage(input.stage, 'add_todo');
			if (CLOSED_STAGES.includes(stage)) throw new Error('add_todo: a new task starts open (backlog, todo, in_progress or in_review)');
		}
		const parent = input.parent === undefined || input.parent === null || input.parent === '' ? undefined : checkRef(input.parent, 'add_todo', 'parent');
		const links = input.links === undefined || input.links === null ? undefined : checkLinks(input.links, 'add_todo', id);
		const item = sanitizeItem({
			id,
			title: input.title.trim(),
			priority: input.priority,
			description: input.description,
			notes: input.notes,
			projectCode: input.projectCode,
			status: input.status === 'blocked' ? 'blocked' : undefined,
			effort,
			stage,
			parent,
			links,
		});
		// A chat instance of this member can be adding a todo while a cycle of the same
		// member (or a person on the board) changes the same file: the lock serialises them.
		await this._mutate(member, ({ open }) => {
			open.push(item);
		});
		return { id: item.id };
	}

	async updateTodo(member, id, patch) {
		if (!id) throw new Error('update_todo: id is required');
		patch = patch ?? {};
		// Validate before taking the lock, so a bad patch never waits on it.
		if (patch.title !== undefined && (typeof patch.title !== 'string' || !patch.title.trim())) {
			throw new Error('update_todo: title cannot be empty');
		}
		if (patch.priority !== undefined && !isValidPriority(patch.priority)) {
			throw new Error(`update_todo: priority must be one of ${PRIORITY_ORDER.join(', ')}`);
		}
		if (patch.status !== undefined && patch.status !== null && patch.status !== 'blocked') {
			throw new Error('update_todo: status must be "blocked" or null');
		}
		const stage = patch.stage === undefined || patch.stage === null ? patch.stage : checkStage(patch.stage, 'update_todo');
		if (stage === null) throw new Error('update_todo: stage cannot be cleared; set it to one of ' + STAGES.join(', '));
		let parent = patch.parent;
		if (parent !== undefined && parent !== null && parent !== '') {
			parent = checkRef(parent, 'update_todo', 'parent');
			if (parent === id) throw new Error('update_todo: a task cannot be its own parent');
		}
		const links = patch.links === undefined || patch.links === null ? patch.links : checkLinks(patch.links, 'update_todo', id);

		await this._mutate(member, ({ open, done }) => {
			let list = open;
			let idx = open.findIndex((i) => i.id === id);
			if (idx === -1) {
				list = done;
				idx = done.findIndex((i) => i.id === id);
			}
			if (idx === -1) throw new Error(`update_todo: ${id} is not in ${member}'s todo list`);

			const current = list[idx];
			const next = { ...current };

			if (patch.title !== undefined) next.title = patch.title.trim();
			if (patch.description !== undefined) {
				if (patch.description === null || patch.description === '') delete next.description;
				else next.description = String(patch.description);
			}
			if (patch.priority !== undefined) next.priority = patch.priority;
			if (patch.notes !== undefined) {
				if (patch.notes === null || patch.notes === '') delete next.notes;
				else next.notes = String(patch.notes);
			}
			if (patch.projectCode !== undefined) {
				if (patch.projectCode === null || patch.projectCode === '') delete next.projectCode;
				else next.projectCode = String(patch.projectCode);
			}
			if (patch.status !== undefined) {
				if (patch.status === null) delete next.status;
				else next.status = 'blocked';
			}
			if (parent !== undefined) {
				if (parent === null || parent === '') delete next.parent;
				else next.parent = parent;
			}
			if (links !== undefined) {
				if (links === null || links.length === 0) delete next.links;
				else next.links = links;
			}
			if (stage !== undefined) next.stage = stage;
			patchEffort(next, patch.effort, 'update_todo');

			const closed = isClosed(next);
			if (closed) {
				// Keep the first close time: of this task if it is already closed, or of a stale done copy
				// left by a half-finished move.
				next.closedAt = earliestClose(done, id) ?? new Date().toISOString();
			} else {
				delete next.closedAt;
			}
			if (closed === (list === done)) list[idx] = next; // stays in its list, at its place
			else {
				list.splice(idx, 1);
				(closed ? done : open).push(next); // closed, or reopened
			}
			// A half-finished earlier move can have left a copy in the other list (or the same one): drop it.
			removeOtherCopies(open, id, next);
			removeOtherCopies(done, id, next);
		});
	}

	async completeTodo(member, id) {
		if (!id) throw new Error('complete_todo: id is required');
		await this._mutate(member, ({ open, done }) => {
			const idx = open.findIndex((i) => i.id === id);
			const first = earliestClose(done, id);
			if (idx === -1) {
				const closedCopy = done.find((i) => i.id === id && (first === undefined || String(i.closedAt) === first));
				if (!closedCopy) throw new Error(`complete_todo: ${id} is not in ${member}'s todo list`);
				// Already closed (a retry after a failed write, or a second call): success, one copy kept.
				removeOtherCopies(done, id, closedCopy);
				return;
			}
			const next = { ...open[idx], stage: 'done', closedAt: first ?? new Date().toISOString() };
			removeOtherCopies(open, id, null);
			removeOtherCopies(done, id, null);
			done.push(next);
		});
	}

	/**
	 * Reassign: move task `id` from `from`'s files to `to`'s, under the one lock, into the same kind of list (an
	 * open task stays open, a finished one stays finished). `transform(item)` may return a changed copy (the
	 * dashboard trims long notes for an agent owner; it may be async and runs under the lock). The target files are written before the source files, so a
	 * failed second write leaves the task in both places, never in neither; a retry then replaces the target copy
	 * instead of adding another. Returns the moved item.
	 */
	async moveTodo(from, to, id, { transform } = {}) {
		if (!id) throw new Error('move_todo: id is required');
		if (!from || !to) throw new Error('move_todo: from and to are required');
		if (from === to) throw new Error('move_todo: the task already belongs there');
		return this._locked(async () => {
			const paths = {
				fromOpen: this._todoPath(from),
				fromDone: this._donePath(from),
				toOpen: this._todoPath(to),
				toDone: this._donePath(to),
			};
			const lists = {};
			const sizes = {};
			for (const [key, path] of Object.entries(paths)) {
				lists[key] = (await this._readStrict(path)).items;
				sizes[key] = lists[key].length;
			}
			let source = 'fromOpen';
			let idx = lists.fromOpen.findIndex((i) => i.id === id);
			if (idx === -1) {
				source = 'fromDone';
				idx = lists.fromDone.findIndex((i) => i.id === id);
			}
			if (idx === -1) throw new Error(`move_todo: ${id} is not in ${from}'s todo list`);
			const current = lists[source][idx];
			const moved = transform ? await transform({ ...current }) : { ...current };
			const target = source === 'fromOpen' ? 'toOpen' : 'toDone';
			removeOtherCopies(lists.toOpen, id, null);
			removeOtherCopies(lists.toDone, id, null);
			lists[target].push(moved);
			removeOtherCopies(lists.fromOpen, id, null);
			removeOtherCopies(lists.fromDone, id, null);
			// Target first (see above). Each file is written only if it held or now holds the id.
			await this._write(paths[target], lists[target]);
			const other = target === 'toOpen' ? 'toDone' : 'toOpen';
			if (lists[other].length !== sizes[other]) await this._write(paths[other], lists[other]); // a stale copy dropped
			await this._write(paths[source], lists[source]);
			const otherSource = source === 'fromOpen' ? 'fromDone' : 'fromOpen';
			if (lists[otherSource].length !== sizes[otherSource]) await this._write(paths[otherSource], lists[otherSource]);
			return moved;
		});
	}

	async hasActionableTodos(member, priority) {
		const items = await this._readItems(member);
		const ceiling = PRIORITY_ORDER.indexOf(priority);
		if (ceiling < 0) return false;
		return items.some((i) => wakesMember(i) && PRIORITY_ORDER.indexOf(i.priority) <= ceiling);
	}
}
