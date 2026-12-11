/**
 * The one-time copy of the Linear archive (`team/board/`) into TeamOS tasks (plan T3): pure functions that turn one
 * archived issue into one task, and one archived project into one `projects.json` entry. No file access here; the
 * script `board-copy-to-tasks.mjs` reads the archive, calls these and writes the task files.
 */

/** Linear's priority number (0 none, 1 urgent, 2 high, 3 medium, 4 low) to a TeamOS priority. Never pressing. */
export function priorityOf(linearPriority) {
	if (linearPriority === 1 || linearPriority === 2) return 'today';
	if (linearPriority === 3) return 'thisWeek';
	return 'later';
}

/** Workflow state to a task stage. Duplicate counts as canceled; an unknown state type is backlog (open, not lost). */
export function stageOf(fields) {
	switch (fields.statusType) {
		case 'completed': return 'done';
		case 'canceled':
		case 'duplicate': return 'canceled';
		case 'started': return fields.status === 'In Review' ? 'in_review' : 'in_progress';
		case 'unstarted': return 'todo';
		default: return 'backlog'; // backlog, triage
	}
}

export function isOpenStage(stage) {
	return stage !== 'done' && stage !== 'canceled';
}

/**
 * The task id for an issue: the issue's creation time plus its readable id, so a dry run and the apply give the same
 * ids and no two issues can collide (Linear ids are unique). `PSE-1061` created 2025-06-23T17:25:23.790Z gives
 * `2025-06-23T17-25-23.790Z-pse1061`.
 */
export function taskIdOf(fields) {
	const created = typeof fields.created === 'string' && fields.created ? fields.created : '1970-01-01T00:00:00.000Z';
	return `${created.replace(/:/g, '-')}-${String(fields.id).toLowerCase().replace(/[^a-z0-9]/g, '')}`;
}

/** Who owns the task: a TeamOS member name, or null (= Unassigned). Archive assignees are member names or `linear:<name>`. */
export function ownerOf(fields, memberNames) {
	const a = fields.assignee;
	if (typeof a !== 'string' || !a || a.includes(':')) return null;
	return memberNames.has(a) ? a : null;
}

const NOTES_LIMIT = 6000;

/**
 * The parked project (Van, 2026-12-11): an issue that is still open but was archived in Linear is copied as open, into
 * this paused project, out of the active views until someone triages it. Its stage is `backlog` (open, but never work
 * that wakes the owner); its Linear stage and project, if any, are named in the notes instead. Finished issues keep their own project whether archived or not.
 */
export const PARKED = { code: 'oldJiraBacklog', name: 'Old Jira backlog', status: 'paused' };

/** True for an open issue that was archived in Linear: it goes to the parked project. */
export function isParked(fields) {
	return typeof fields.archived === 'string' && fields.archived !== '' && isOpenStage(stageOf(fields));
}

/** The `projects.json` entry of the parked project, for `count` parked tasks. */
export function parkedProjectOf(count) {
	return {
		code: PARKED.code,
		name: PARKED.name,
		description: `${count} open issue(s) that had been archived in Linear before the copy; parked here, out of the active views, until triaged. Each task's notes name its Linear project.`,
		status: PARKED.status,
	};
}

/** Where the full text stays: the archive file, relative to the team folder. */
export function archivePathOf(fields) {
	return `board/issues/${fields.team}/${fields.id}.md`;
}

/**
 * Notes for an open task: the description, then the comment thread (oldest first), cut at NOTES_LIMIT characters with
 * a pointer to the archive file. Finished tasks get only the pointer, so the done files stay small.
 */
export function notesOf(fields, { body = '', entries = [], open }) {
	let pointer = `Copied from Linear ${fields.id}; full text: ${archivePathOf(fields)}`;
	if (isParked(fields)) {
		pointer += `\nParked: archived in Linear ${String(fields.archived).slice(0, 10)}; Linear stage ${stageOf(fields)}; ${fields.project ? `Linear project ${fields.project}` : 'no Linear project'}.`;
	}
	if (!open) return pointer;
	const parts = [pointer];
	if (body.trim()) parts.push(body.trim());
	for (const e of entries) parts.push(`--- ${e.time} ${authorOf(e.author)}\n${e.body}`);
	const text = parts.join('\n\n');
	if (text.length <= NOTES_LIMIT) return text;
	return `${text.slice(0, NOTES_LIMIT)}\n\n[cut; the rest is in ${archivePathOf(fields)}]`;
}

/**
 * The comment author as notes show it. The archive gives a staff member's name from the people map, or
 * `external:<name>` / `bot:<name>` for anyone else; those names stay in the archive and never reach a task (notes go
 * into prompts).
 */
export function authorOf(author) {
	if (typeof author !== 'string' || !author) return 'unknown';
	if (author.startsWith('external:')) return 'someone outside the team';
	if (author.startsWith('bot:')) return 'a bot';
	if (author.includes(':')) return 'unknown';
	return author;
}

/** The time an issue was finished, for `closedAt`: completed, else canceled, else updated. */
export function closedAtOf(fields) {
	return fields.completed || fields.canceled || fields.updated || fields.created;
}

/**
 * One issue to one task. `taskIds` maps readable issue ids to task ids (for parent and links); a parent or link to an
 * issue that is not copied is dropped and counted in `dropped`. `openIds` is the set of issue ids whose task is open,
 * so `blocked` is set only while a blocking issue is still open.
 */
export function taskOf({ fields, body, entries }, { memberNames, taskIds, openIds, projectCodes }) {
	const parked = isParked(fields);
	const stage = parked ? 'backlog' : stageOf(fields);
	const open = isOpenStage(stage);
	const id = taskIdOf(fields);
	const dropped = [];
	const task = {
		id,
		title: String(fields.title ?? '').trim() || fields.id,
		priority: priorityOf(fields.priority),
		stage,
		notes: notesOf(fields, { body, entries, open }),
		linearId: fields.id,
	};
	if (parked) task.projectCode = PARKED.code;
	else if (fields.project) {
		if (projectCodes.has(fields.project)) task.projectCode = fields.project;
		else dropped.push(`project ${fields.project}`);
	}
	if (fields.parent) {
		if (taskIds.has(fields.parent)) task.parent = taskIds.get(fields.parent);
		else dropped.push(`parent ${fields.parent}`);
	}
	const links = [];
	let blocked = false;
	for (const type of ['blockedBy', 'blocks', 'related']) {
		for (const other of fields.relations?.[type] ?? []) {
			if (!taskIds.has(other)) {
				dropped.push(`${type} ${other}`);
				continue;
			}
			links.push({ type, id: taskIds.get(other) });
			if (type === 'blockedBy' && openIds.has(other)) blocked = true;
		}
	}
	// The archive keeps "duplicate of" as one issue id (`relations.duplicateOf`), not a list.
	const dup = fields.relations?.duplicateOf;
	if (typeof dup === 'string' && dup) {
		if (taskIds.has(dup)) links.push({ type: 'duplicate', id: taskIds.get(dup) });
		else dropped.push(`duplicate ${dup}`);
	}
	if (links.length) task.links = links;
	if (open && blocked) task.status = 'blocked';
	if (Array.isArray(fields.prs) && fields.prs.length) task.prs = fields.prs.map(({ url, repo, number, state }) => ({ url, repo, number, state }));
	if (fields.branch) task.branch = { name: fields.branch, note: "Linear's suggested branch name; not checked against git" };
	const jira = (fields.links ?? []).filter((l) => l && l.sourceType === 'jira').map((l) => ({ url: l.url, title: l.title }));
	if (jira.length) task.jira = jira;
	if (!open) task.closedAt = closedAtOf(fields);
	return { owner: ownerOf(fields, memberNames), task, open, dropped };
}

const DESCRIPTION_LIMIT = 160;

/** Linear project status type to a `projects.json` status. Icebox is paused. */
export function projectStatusOf(fields) {
	switch (fields.statusType) {
		case 'started': return 'active';
		case 'completed': return 'completed';
		case 'canceled': return 'cancelled';
		case 'planned': return 'planning';
		default: return fields.status === 'Icebox' ? 'paused' : 'planning';
	}
}

/**
 * One archived project to one `projects.json` entry. A finished project (completed or cancelled) that still has open
 * tasks is kept as `active` (plan point 4): maintenance moves finished projects out of `projects.json`, and the open
 * tasks would then point at nothing.
 */
export function projectOf(fields, { body = '', hasOpenTasks }) {
	let status = projectStatusOf(fields);
	if (hasOpenTasks && (status === 'completed' || status === 'cancelled')) status = 'active';
	const first = body.split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('#')) ?? '';
	const short = first.length > DESCRIPTION_LIMIT ? `${first.slice(0, DESCRIPTION_LIMIT - 1)}…` : first;
	const pointer = `Copied from Linear; full text: board/projects/${fields.code}.md`;
	const project = { code: fields.code, name: String(fields.name ?? fields.code), description: short ? `${short} (${pointer})` : pointer, status };
	if (fields.targetDate) project.targetDate = fields.targetDate;
	return project;
}
