import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { openBoard } from './index.mjs';
import { buildSprint, UNASSIGNED } from './sprint.mjs';

/**
 * Reads what the sprint view needs (board issues, `members.json`, each member's `todo.json`) and hands it to
 * `buildSprint`. Read-only: it never writes a board or todo file (refreshing the index may save the index cache under
 * `.logs/`) (the tasks adapter's `listTodos` may rewrite one while it
 * normalizes, so this reads the files itself) and never touches Linear. Returns null when the board is off, so the
 * API answers 501 exactly as for chat and logs.
 *
 * `read(query)` takes the URL's search parameters as strings: `person` (comma-separated names, repeatable; `:unassigned` is the row of issues nobody is assigned to) and
 * `days` (1 to 90). Bad values throw an error carrying `status: 400`.
 */

// Member names and board names (`linear:Jo`, `linear:José#2`: the importer keeps letters of any script and adds `#n`).
const NAME = /^[\p{L}\p{N}][\p{L}\p{N}:_.#-]{0,63}$/u;
const MEMBER_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export const MAX_DAYS = 90;
const MAX_PEOPLE = 50;

function badRequest(message) {
	const err = new Error(message);
	err.status = 400;
	return err;
}

/** `{ people, days }` from URLSearchParams-like input; throws a 400 error on anything else. */
export function parseSprintQuery(params) {
	const get = (key) => (typeof params?.getAll === 'function' ? params.getAll(key) : []);
	const people = [];
	for (const raw of get('person')) {
		for (const part of raw.split(',')) {
			const name = part.trim();
			if (name === '') continue;
			if (name !== UNASSIGNED && !NAME.test(name)) throw badRequest('person must be member or board names separated by commas');
			if (!people.includes(name)) people.push(name);
		}
	}
	if (people.length > MAX_PEOPLE) throw badRequest(`at most ${MAX_PEOPLE} people`);
	const daysRaw = get('days');
	let days;
	if (daysRaw.length > 0) {
		const text = daysRaw[daysRaw.length - 1];
		if (!/^\d{1,3}$/.test(text) || Number(text) < 1 || Number(text) > MAX_DAYS) throw badRequest(`days must be a whole number from 1 to ${MAX_DAYS}`);
		days = Number(text);
	}
	return { people, days };
}

async function readJson(path) {
	try {
		return JSON.parse(await readFile(path, 'utf-8'));
	} catch (err) {
		if (err.code === 'ENOENT') return null;
		throw err;
	}
}

/**
 * @param {{config: object, repoRoot: string, teamDir: string, now?: () => number}} input
 * @returns {{ read(params): Promise<object> } | null}
 */
export function createSprintReader({ config, repoRoot, teamDir, now = Date.now }) {
	const board = openBoard(config, repoRoot);
	if (!board) return null;
	const { store } = board;
	return {
		async read(params) {
			const { people, days } = parseSprintQuery(params);
			await store.index.refresh();
			const issues = store.index.entries().map((e) => e.fields);
			let manifest = null;
			try {
				manifest = await readJson(join(teamDir, 'members.json'));
			} catch {
				// a damaged members.json shows the board issues without member rows; the parse error is not passed on,
				// because it can quote the file
			}
			const members = Array.isArray(manifest?.members) ? manifest.members : [];
			const todos = {};
			for (const m of members) {
				if (!m || m.active === false || typeof m.name !== 'string' || !MEMBER_NAME.test(m.name)) continue;
				let file;
				try {
					file = await readJson(join(teamDir, 'members', m.name, 'todo.json'));
				} catch {
					continue; // a damaged todo file hides that member's todos, not the page
				}
				if (Array.isArray(file?.items)) todos[m.name] = file.items;
			}
			return buildSprint({ issues, todos, members, now: now(), options: { days, people } });
		},
	};
}
