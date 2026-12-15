/**
 * The one-time copy of the Linear archive into TeamOS tasks (plan T3): read the archive, plan every task and project,
 * check the plan, then write it. `map.mjs` holds the per-issue rules; this file holds the whole-board steps.
 *
 * The plan is pure (no file access) so a dry run and the apply see the same thing. The apply writes `projects.json`
 * first (new codes only), then one owner at a time through the tasks adapter's lock.
 */

import { readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { UNASSIGNED } from '../tasks/file.mjs';
import { PARKED, isParked, parkedProjectOf, projectOf, stageOf, isOpenStage, taskIdOf, taskOf } from './map.mjs';

export class CopyError extends Error {
	constructor(code, message) {
		super(message);
		this.code = code;
	}
}

/** Every issue file under `<boardDir>/issues/<TEAM>/` (not threads), sorted by id, as `{ fields, body, entries }`. */
export async function readArchive(store, boardDir) {
	const issues = [];
	let teams = [];
	try {
		teams = (await readdir(join(boardDir, 'issues'), { withFileTypes: true })).filter((d) => d.isDirectory() && !d.name.startsWith('.'));
	} catch (err) {
		if (err.code !== 'ENOENT') throw err;
	}
	for (const team of teams.map((d) => d.name).sort()) {
		const names = (await readdir(join(boardDir, 'issues', team))).filter((n) => n.endsWith('.md') && !n.endsWith('.thread.md') && !n.startsWith('.'));
		for (const name of names.sort()) {
			const id = name.slice(0, -3);
			const doc = await store.readIssue(id);
			if (!doc || doc.id !== id) throw new CopyError('damaged', `issue file ${team}/${name} could not be read as ${id}`);
			const thread = await store.readThread(id);
			issues.push({ fields: doc.fields, body: doc.body ?? '', entries: thread?.entries ?? [] });
		}
	}
	const projects = [];
	for (const code of await store.listProjects()) {
		const doc = await store.readProject(code);
		if (doc) projects.push({ fields: { ...doc.fields, code }, body: doc.body ?? '' });
	}
	return { issues, projects };
}

const FINISHED = new Set(['completed', 'cancelled']);

/**
 * Plan the copy. `existing` describes the team as it is: `projects` (the `projects.json` list), `taskIds` (every task
 * id in any todo or done file), `taskLinear` (task id -> its `linearId`), `linearIds` (every `linearId` already on a
 * task) and `byOwner` (owner -> the `linearId`s in that owner's two files).
 *
 * A second run is refused (plan point 7), with one exception so a stopped apply can be finished: an owner whose files
 * already hold exactly the issues planned for them is skipped (`complete`). Throws `already-copied` when the copy is
 * complete, when an owner holds only some of their issues, or when a copied issue sits with another owner;
 * `duplicate-id` when two task ids collide or one is taken by a different task; `project-check` when an open task
 * would name a project that maintenance moves out.
 */
export function planCopy({ issues, projects }, { memberNames, existing }) {
	const taskIds = new Map();
	const seen = new Set();
	for (const { fields } of issues) {
		const id = taskIdOf(fields);
		if (seen.has(id)) throw new CopyError('duplicate-id', `two issues give the same task id`);
		if (existing.taskIds.has(id) && existing.taskLinear?.get(id) !== fields.id) throw new CopyError('duplicate-id', `a task id is already taken by an existing task`);
		seen.add(id);
		taskIds.set(fields.id, id);
	}
	const openIds = new Set(issues.filter((i) => isOpenStage(stageOf(i.fields))).map((i) => i.fields.id));

	const existingCodes = new Map(existing.projects.map((p) => [p.code, p]));
	const parkedEntry = existingCodes.get(PARKED.code);
	if (parkedEntry && parkedEntry.status !== PARKED.status) {
		throw new CopyError('project-check', `projects.json already has ${PARKED.code} with status ${parkedEntry.status}; the parked project must be ${PARKED.status}`);
	}
	const archived = new Map(projects.map((p) => [p.fields.code, p]));
	if (archived.has(PARKED.code)) throw new CopyError('project-check', `a Linear project uses the parked project's code ${PARKED.code}`);
	const parked = issues.filter((i) => isParked(i.fields)).length;
	const projectCodes = new Set([...existingCodes.keys(), ...archived.keys()]);

	const owners = new Map(); // owner (member name or UNASSIGNED) -> { open: [], done: [] }
	const dropped = {};
	const used = new Map(); // project code -> has open tasks
	let blocked = 0;
	let parents = 0;
	let links = 0;
	for (const issue of issues) {
		const r = taskOf(issue, { memberNames, taskIds, openIds, projectCodes });
		const owner = r.owner ?? UNASSIGNED;
		if (!owners.has(owner)) owners.set(owner, { open: [], done: [] });
		owners.get(owner)[r.open ? 'open' : 'done'].push(r.task);
		for (const d of r.dropped) {
			const kind = d.split(' ')[0];
			dropped[kind] = (dropped[kind] ?? 0) + 1;
		}
		if (r.task.projectCode) used.set(r.task.projectCode, (used.get(r.task.projectCode) ?? false) || r.open);
		if (r.task.status === 'blocked') blocked++;
		if (r.task.parent) parents++;
		links += r.task.links?.length ?? 0;
	}

	// Owners an earlier, stopped apply already wrote: exactly their planned issues, or refuse.
	const complete = new Set();
	let present = 0;
	for (const [owner, l] of owners) {
		const have = existing.byOwner?.get(owner) ?? new Set();
		const planned = [...l.open, ...l.done].map((t) => t.linearId);
		const n = planned.filter((x) => have.has(x)).length;
		present += n;
		if (n === 0) continue;
		const name = owner === UNASSIGNED ? 'Unassigned' : owner;
		if (n !== planned.length) throw new CopyError('already-copied', `${name} holds ${n} of ${planned.length} copied issue(s); finish or undo by hand`);
		complete.add(owner);
	}
	const anywhere = issues.filter((i) => existing.linearIds.has(i.fields.id)).length;
	if (anywhere !== present) throw new CopyError('already-copied', `${anywhere - present} copied issue(s) sit with a different owner than planned`);
	if (complete.size && complete.size === owners.size) throw new CopyError('already-copied', 'every issue is already on a task; the copy runs once');

	const newProjects = [];
	const skippedCodes = [];
	for (const [code, hasOpenTasks] of [...used].sort(([a], [b]) => a.localeCompare(b))) {
		if (existingCodes.has(code)) {
			skippedCodes.push(code);
			continue;
		}
		if (code === PARKED.code) {
			newProjects.push(parkedProjectOf(parked));
			continue;
		}
		newProjects.push(projectOf(archived.get(code).fields, { body: archived.get(code).body, hasOpenTasks }));
	}

	// Plan point 4: an open task must not name a project that maintenance moves out of projects.json.
	const finalStatus = new Map([...existing.projects.map((p) => [p.code, p.status]), ...newProjects.map((p) => [p.code, p.status])]);
	const orphaned = [...used].filter(([code, open]) => open && FINISHED.has(finalStatus.get(code))).map(([code]) => code);
	if (orphaned.length) throw new CopyError('project-check', `${orphaned.length} project(s) with open tasks would be archived by maintenance`);

	return { owners, complete, newProjects, skippedCodes, parked, unusedProjects: archived.size - [...archived.keys()].filter((c) => used.has(c)).length, dropped, blocked, parents, links };
}

/** Counts only: no title, text, name of a person outside the member list, or address. */
export function formatPlan(plan) {
	const lines = [];
	let open = 0;
	let done = 0;
	for (const [owner, l] of [...plan.owners].sort(([a], [b]) => a.localeCompare(b))) {
		lines.push(`  ${owner === UNASSIGNED ? 'Unassigned' : owner}: open ${l.open.length}, finished ${l.done.length}`);
		open += l.open.length;
		done += l.done.length;
	}
	const byStatus = {};
	for (const p of plan.newProjects) byStatus[p.status] = (byStatus[p.status] ?? 0) + 1;
	return [
		`tasks: ${open + done} (open ${open}, finished ${done}); blocked ${plan.blocked}, with parent ${plan.parents}, links ${plan.links}`,
		...lines,
		...(plan.complete?.size ? [`owners already written by an earlier run (skipped): ${plan.complete.size}`] : []),
		`parked: ${plan.parked} open issue(s) archived in Linear go to project ${PARKED.code} (${PARKED.status})`,
		`dropped references: ${Object.entries(plan.dropped).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}`,
		`projects: ${plan.newProjects.length} new (${Object.entries(byStatus).sort().map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}), ${plan.skippedCodes.length} already in projects.json, ${plan.unusedProjects} archived but named by no task (not copied; a parked task names its Linear project in its notes)`,
	].join('\n');
}

/**
 * Every task id and `linearId` in every todo and done file of the team: Unassigned and every folder under
 * `members/`, inactive members included, so an issue copied to someone who has since left still counts as copied.
 * `memberNames` is not used to pick the files (the active set only decides assignment in `planCopy`).
 */
export async function readExisting(teamDir, _memberNames) {
	const taskIds = new Set();
	const taskLinear = new Map();
	const linearIds = new Set();
	const byOwner = new Map();
	const files = [[UNASSIGNED, join(teamDir, 'tasks', 'unassigned.json')], [UNASSIGNED, join(teamDir, 'tasks', 'unassigned-done.json')]];
	let folders = [];
	try {
		folders = (await readdir(join(teamDir, 'members'), { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name).sort();
	} catch (err) {
		if (err.code !== 'ENOENT') throw err;
	}
	for (const m of folders) files.push([m, join(teamDir, 'members', m, 'todo.json')], [m, join(teamDir, 'members', m, 'todo-done.json')]);
	for (const [owner, f] of files) {
		let data;
		try {
			data = JSON.parse(await readFile(f, 'utf-8'));
		} catch (err) {
			if (err.code === 'ENOENT') continue;
			throw new CopyError('damaged', `${f} cannot be read as JSON`);
		}
		// Same shape rule as the adapter's strict read: an object whose `items`, when present, is a list.
		if (data === null || typeof data !== 'object' || Array.isArray(data) || (data.items !== undefined && !Array.isArray(data.items))) {
			throw new CopyError('damaged', `${f} has no items list`);
		}
		for (const item of data.items ?? []) {
			if (typeof item?.id === 'string') taskIds.add(item.id);
			if (typeof item?.linearId === 'string') {
				linearIds.add(item.linearId);
				if (!byOwner.has(owner)) byOwner.set(owner, new Set());
				byOwner.get(owner).add(item.linearId);
				if (typeof item?.id === 'string') taskLinear.set(item.id, item.linearId);
			}
		}
	}
	let manifest = { projects: [] };
	try {
		manifest = JSON.parse(await readFile(join(teamDir, 'projects.json'), 'utf-8'));
	} catch (err) {
		if (err.code !== 'ENOENT') throw new CopyError('damaged', 'projects.json cannot be read as JSON');
	}
	checkManifest(manifest);
	const projects = manifest.projects ?? [];
	return { taskIds, taskLinear, linearIds, byOwner, projects };
}

/** The lines the CLI prints for an apply that stopped part-way (`err.written` set); none for any other error. */
export function stopLines(err) {
	if (!Array.isArray(err?.written)) return [];
	const label = (o) => (o === UNASSIGNED ? 'Unassigned' : o);
	const done = [...(err.projectsWritten ? [`projects.json (${err.projectsWritten} new project(s))`] : []), ...err.written.map(label)];
	const lines = [`written before the stop: ${done.length ? done.join(', ') : 'none'}`];
	if (err.inProgress !== undefined) lines.push(`may be partly written: ${label(err.inProgress)}; finish or undo by hand before rerunning`);
	else if (err.unchanged !== undefined) lines.push(`${label(err.unchanged)} unchanged`);
	lines.push('run again to finish the rest');
	return lines;
}

/** `projects.json` must be an object whose `projects`, when present, is a list (an array at the root would lose new projects). */
function checkManifest(manifest) {
	if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest) || (manifest.projects !== undefined && !Array.isArray(manifest.projects))) {
		throw new CopyError('damaged', 'projects.json has no projects list; nothing written');
	}
}

/**
 * Write the plan: every target file is read strictly first (a damaged file stops the copy before any write), then new
 * projects (codes already present are left alone), then each owner's two lists under the adapter's lock, skipping
 * owners in `plan.complete`. Inside the lock every owner's files are checked again for a `linearId` of this copy, so a
 * second run started in between is refused before it writes. Returns the owners written; on a failure the error
 * carries `written` (the owners done before it), `projectsWritten` (new projects already in `projects.json`) and either `unchanged` (the owner it stopped at before any write for
 * that owner: a lock timeout, a strict-read failure, or the check above) or `inProgress` (the owner whose lists had
 * already been changed in memory when it stopped: its two files are written one after the other, so it may hold only
 * its open tasks; a new run refuses that owner until it is finished or undone by hand).
 *
 * `projects.json` is written without the tasks lock: run the copy with member cycles paused (maintenance rewrites it).
 */
export async function applyCopy(plan, { teamDir, adapter }) {
	const todo = [...plan.owners].filter(([owner]) => !plan.complete?.has(owner));
	for (const [owner] of todo) {
		for (const path of [adapter._todoPath(owner), adapter._donePath(owner)]) {
			try {
				await adapter._readStrict(path);
			} catch (err) {
				throw new CopyError('damaged', `${owner === UNASSIGNED ? 'Unassigned' : owner}: ${err.message}; nothing written`);
			}
		}
	}
	let projectsWritten = 0;
	if (plan.newProjects.length) {
		const path = join(teamDir, 'projects.json');
		let manifest = { projects: [] };
		try {
			manifest = JSON.parse(await readFile(path, 'utf-8'));
		} catch (err) {
			if (err.code !== 'ENOENT') throw new CopyError('damaged', 'projects.json cannot be read as JSON');
		}
		checkManifest(manifest);
		const have = new Set((manifest.projects ?? []).map((p) => p.code));
		const added = plan.newProjects.filter((p) => !have.has(p.code));
		manifest.projects = [...(manifest.projects ?? []), ...added];
		const tmp = `${path}.tmp-${process.pid}`;
		try {
			await writeFile(tmp, `${JSON.stringify(manifest, null, '\t')}\n`, 'utf-8');
			await rename(tmp, path);
			projectsWritten = added.length;
		} catch (err) {
			await unlink(tmp).catch(() => {});
			throw err;
		}
	}
	const ours = new Set();
	for (const l of plan.owners.values()) for (const t of [...l.open, ...l.done]) ours.add(t.linearId);
	const written = [];
	for (const [owner, l] of todo) {
		// `_mutate` writes only after the callback returns, so a stop before that point leaves this owner unchanged.
		let changed = false;
		try {
			await adapter._mutate(owner, ({ open, done }) => {
				if ([...open, ...done].some((i) => ours.has(i.linearId))) throw new CopyError('already-copied', `${owner === UNASSIGNED ? 'Unassigned' : owner} already holds a copied issue; stopped`);
				open.push(...l.open);
				done.push(...l.done);
				changed = true;
			});
		} catch (err) {
			err.written = [...written];
			err.projectsWritten = projectsWritten;
			if (changed) err.inProgress = owner;
			else err.unchanged = owner;
			throw err;
		}
		written.push(owner);
	}
	return written;
}
