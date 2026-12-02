/**
 * The Monday sprint view (read-only): one row per person and per agent, with what is active, what is waiting and
 * what was finished recently, and the items that look stuck. Pure functions: the caller reads the board index and
 * the members' todo files and passes plain objects in; nothing here touches a file, the clock or the network.
 *
 * Sources:
 * - board issues (the `fields` of each index entry, `store.index.entries()`): `statusType` started = active, a
 *   started issue with an open `relations.blockedBy` = waiting, `completed` inside the window = done;
 * - members' open todos (`team/members/<name>/todo.json` items): `status: "blocked"` = waiting, anything else =
 *   active. A finished todo leaves its file, so todos never show as done (known limit).
 *
 * Stuck: active and unchanged for `stuckDays` (default 7), or waiting for longer than `blockedDays` (default 14).
 * "Unchanged" is `updated` (issue) or `updatedAt` (todo). Todos have no `updatedAt` today: their age is counted
 * from the creation time in their id (`ageFrom: 'created'`) and they are never marked stuck, because an old todo
 * may have changed yesterday. Once the task tools store `updatedAt`, todos are judged like issues.
 */

const DAY = 86_400_000;

/**
 * Row key of the issues nobody is assigned to. It starts with a colon, which no member name and no board name can
 * (both start with a letter or digit), so a person or board name `unassigned` keeps its own row. The page shows it
 * as "unassigned".
 */
export const UNASSIGNED = ':unassigned';

export const SPRINT_DEFAULTS = Object.freeze({ days: 14, stuckDays: 7, blockedDays: 14 });

const PRIORITY_RANK = { pressing: 0, urgent: 0, high: 1, today: 1, medium: 2, thisWeek: 2, low: 3, later: 3 };
const OPEN_TYPES = new Set(['started', 'unstarted', 'backlog', 'triage']);
const NOTE_MAX = 160;
// Board issues keep Linear's number: 0 none, 1 urgent, 2 high, 3 medium, 4 low.
const ISSUE_PRIORITY = { 1: 'urgent', 2: 'high', 3: 'medium', 4: 'low' };

/** Milliseconds of an ISO time, or null. */
function timeOf(value) {
	if (typeof value !== 'string' || value === '') return null;
	const t = Date.parse(value);
	return Number.isFinite(t) ? t : null;
}

/** Creation time of a todo from its id (`2026-11-23T20-50-20.637Z-spff`), or null. */
export function todoCreatedAt(id) {
	const m = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})(\.\d{1,3})?Z(?:-|$)/.exec(typeof id === 'string' ? id : '');
	if (!m) return null;
	const t = Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}${m[5] ?? ''}Z`);
	return Number.isFinite(t) ? t : null;
}

function firstLine(text) {
	if (typeof text !== 'string') return undefined;
	const line = text.split(/\r?\n/).map((l) => l.trim()).find((l) => l !== '');
	if (!line) return undefined;
	return line.length > NOTE_MAX ? `${line.slice(0, NOTE_MAX - 1)}…` : line;
}

function positiveInt(value, fallback) {
	return Number.isInteger(value) && value > 0 ? value : fallback;
}

/** Whole days between two times (never negative). */
function daysBetween(from, now) {
	return from === null ? null : Math.max(0, Math.floor((now - from) / DAY));
}

/** The ids of issues that are still open, for the waiting test. */
function openIssueIds(issues) {
	const open = new Set();
	for (const f of issues) {
		if (f && typeof f.id === 'string' && OPEN_TYPES.has(f.statusType) && !f.archived && !f.deleted) open.add(f.id);
	}
	return open;
}

function issueItem(f, now, opts, open) {
	if (!f || typeof f.id !== 'string' || f.archived || f.deleted) return null;
	const changed = timeOf(f.updated) ?? timeOf(f.created);
	const base = {
		kind: 'issue',
		id: f.id,
		title: typeof f.title === 'string' ? f.title : f.id,
		status: typeof f.status === 'string' ? f.status : undefined,
		priority: ISSUE_PRIORITY[f.priority],
		project: typeof f.project === 'string' ? f.project : undefined,
		changedAt: changed === null ? undefined : new Date(changed).toISOString(),
		ageDays: daysBetween(changed, now),
	};
	if (f.statusType === 'completed') {
		const done = timeOf(f.completed);
		if (done === null || now - done > opts.days * DAY) return null;
		return { section: 'done', item: { ...base, doneAt: new Date(done).toISOString() } };
	}
	if (f.statusType !== 'started') return null;
	const blockedBy = Array.isArray(f.relations?.blockedBy) ? f.relations.blockedBy.filter((id) => open.has(id)) : [];
	if (blockedBy.length > 0) {
		const stuck = base.ageDays !== null && base.ageDays > opts.blockedDays;
		return { section: 'waiting', item: { ...base, waitingOn: blockedBy, stuck, ...(stuck ? { stuckReason: `waiting ${base.ageDays} days` } : {}) } };
	}
	const stuck = base.ageDays !== null && base.ageDays >= opts.stuckDays;
	return { section: 'active', item: { ...base, stuck, ...(stuck ? { stuckReason: `unchanged ${base.ageDays} days` } : {}) } };
}

function todoItem(t, now, opts) {
	if (!t || typeof t.id !== 'string') return null;
	const touched = timeOf(t.updatedAt);
	const changed = touched ?? todoCreatedAt(t.id);
	const blocked = t.status === 'blocked';
	const ageDays = daysBetween(changed, now);
	const limit = blocked ? opts.blockedDays : opts.stuckDays;
	// Without `updatedAt` the age runs from creation, and an old todo may have been worked on yesterday: show the
	// age, never the stuck mark.
	const stuck = touched !== null && ageDays !== null && (blocked ? ageDays > limit : ageDays >= limit);
	const item = {
		kind: 'todo',
		id: t.id,
		title: typeof t.title === 'string' ? t.title : t.id,
		priority: typeof t.priority === 'string' ? t.priority : undefined,
		project: typeof t.projectCode === 'string' ? t.projectCode : undefined,
		changedAt: changed === null ? undefined : new Date(changed).toISOString(),
		ageDays,
		ageFrom: touched !== null ? 'updated' : changed !== null ? 'created' : undefined,
		stuck,
		...(stuck ? { stuckReason: `${blocked ? 'waiting' : 'open'} ${ageDays} days` } : {}),
		...(blocked ? { note: firstLine(t.notes) } : {}),
	};
	return { section: blocked ? 'waiting' : 'active', item };
}

function compareItems(a, b) {
	if (a.stuck !== b.stuck) return a.stuck ? -1 : 1;
	const pa = PRIORITY_RANK[a.priority] ?? 9;
	const pb = PRIORITY_RANK[b.priority] ?? 9;
	if (pa !== pb) return pa - pb;
	const ta = a.doneAt ?? a.changedAt ?? '';
	const tb = b.doneAt ?? b.changedAt ?? '';
	if (ta !== tb) return a.doneAt ? (ta < tb ? 1 : -1) : ta < tb ? -1 : 1;
	return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Build the sprint view.
 * @param {object} input
 * @param {object[]} input.issues   issue front-matter objects (index entries' `fields`)
 * @param {Record<string, object[]>} input.todos  member name -> open todo items
 * @param {{name: string, type?: string, active?: boolean, title?: string}[]} input.members
 * @param {number} input.now        milliseconds
 * @param {object} [input.options]  { days, stuckDays, blockedDays, people: string[] }
 */
export function buildSprint({ issues = [], todos = {}, members = [], now, options = {} } = {}) {
	if (!Number.isFinite(now)) throw new TypeError('buildSprint needs `now` in milliseconds');
	const opts = {
		days: positiveInt(options.days, SPRINT_DEFAULTS.days),
		stuckDays: positiveInt(options.stuckDays, SPRINT_DEFAULTS.stuckDays),
		blockedDays: positiveInt(options.blockedDays, SPRINT_DEFAULTS.blockedDays),
	};
	const rows = new Map();
	const memberByName = new Map();
	for (const m of members) {
		if (!m || typeof m.name !== 'string' || m.active === false) continue;
		memberByName.set(m.name, m);
	}
	const row = (person) => {
		let r = rows.get(person);
		if (!r) {
			const m = memberByName.get(person);
			r = {
				person,
				...(person === UNASSIGNED ? { unassigned: true } : {}),
				member: Boolean(m),
				type: m?.type === 'ai' ? 'ai' : m ? 'human' : 'other',
				...(m?.title ? { title: m.title } : {}),
				keepsTodos: Object.prototype.hasOwnProperty.call(todos, person),
				active: [],
				waiting: [],
				done: [],
			};
			rows.set(person, r);
		}
		return r;
	};
	for (const name of memberByName.keys()) row(name);

	const list = Array.isArray(issues) ? issues : [];
	const open = openIssueIds(list);
	for (const f of list) {
		const placed = issueItem(f, now, opts, open);
		if (!placed) continue;
		const who = typeof f.assignee === 'string' && f.assignee !== '' ? f.assignee : UNASSIGNED;
		row(who)[placed.section].push(placed.item);
	}
	for (const [name, items] of Object.entries(todos)) {
		if (!memberByName.has(name) || !Array.isArray(items)) continue;
		for (const t of items) {
			const placed = todoItem(t, now, opts);
			if (placed) row(name)[placed.section].push(placed.item);
		}
	}

	const wanted = Array.isArray(options.people) && options.people.length > 0 ? new Set(options.people) : null;
	const out = [];
	for (const r of rows.values()) {
		if (wanted && !wanted.has(r.person)) continue;
		r.active.sort(compareItems);
		r.waiting.sort(compareItems);
		r.done.sort(compareItems);
		const stuck = r.active.filter((i) => i.stuck).length + r.waiting.filter((i) => i.stuck).length;
		const counts = { active: r.active.length, waiting: r.waiting.length, done: r.done.length, stuck };
		out.push({ ...r, counts });
	}
	// Members first (people, then agents), then everyone else (former people, unassigned), each by name.
	const rank = (r) => (r.member ? (r.type === 'human' ? 0 : 1) : r.unassigned ? 3 : 2);
	out.sort((a, b) => rank(a) - rank(b) || (a.person < b.person ? -1 : a.person > b.person ? 1 : 0));
	const totals = { active: 0, waiting: 0, done: 0, stuck: 0 };
	for (const r of out) for (const k of Object.keys(totals)) totals[k] += r.counts[k];
	return { generatedAt: new Date(now).toISOString(), ...opts, rows: out, totals };
}
