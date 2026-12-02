/**
 * The Monday sprint view in the dashboard: the shapes `GET /api/board/sprint` returns
 * (`scripts/lib/board/sprint.mjs`) and the small pure helpers the page uses. Nothing here fetches or writes.
 */

export type SprintSection = 'active' | 'waiting' | 'done';

export interface SprintItem {
	kind: 'issue' | 'todo';
	id: string;
	title: string;
	status?: string;
	priority?: string;
	project?: string;
	changedAt?: string;
	doneAt?: string;
	ageDays: number | null;
	/** Todos only: 'created' when the age runs from the creation time (no change date is stored yet). */
	ageFrom?: 'updated' | 'created';
	stuck?: boolean;
	stuckReason?: string;
	waitingOn?: string[];
	note?: string;
}

export interface SprintCounts {
	active: number;
	waiting: number;
	done: number;
	stuck: number;
}

export interface SprintRow {
	person: string;
	/** The row of issues nobody is assigned to (`person` is `UNASSIGNED`). */
	unassigned?: boolean;
	member: boolean;
	type: 'human' | 'ai' | 'other';
	title?: string;
	keepsTodos: boolean;
	active: SprintItem[];
	waiting: SprintItem[];
	done: SprintItem[];
	counts: SprintCounts;
}

export interface SprintView {
	generatedAt: string;
	days: number;
	stuckDays: number;
	blockedDays: number;
	rows: SprintRow[];
	totals: SprintCounts;
}

export interface SprintFilter {
	people: string[];
	days?: number;
	stuckOnly: boolean;
}

/** Row key of the unassigned issues, as the server sends it; no member or board name can start with a colon. */
export const UNASSIGNED = ':unassigned';

/** The name to show for a row key. */
export function personLabel(person: string): string {
	return person === UNASSIGNED ? 'unassigned' : person;
}

export const SPRINT_DAY_CHOICES = [7, 14, 28] as const;
// Same pattern as the server (`sprint-source.mjs`): member names and board names such as `linear:José#2`.
const NAME = /^[\p{L}\p{N}][\p{L}\p{N}:_.#-]{0,63}$/u;

/**
 * The page's filter from the hash query (`#/sprint?person=a,b&days=14&stuck=1`). Names that the server would
 * refuse are dropped here, so a hand-edited link never shows an error page; a bad `days` falls back to the default.
 */
export function parseSprintFilter(query: Record<string, string>): SprintFilter {
	const people: string[] = [];
	for (const part of (query.person ?? '').split(',')) {
		const name = part.trim();
		if ((name === UNASSIGNED || NAME.test(name)) && !people.includes(name)) people.push(name);
	}
	const text = query.days ?? '';
	const n = /^\d{1,3}$/.test(text) ? Number(text) : NaN;
	const days = n >= 1 && n <= 90 ? n : undefined;
	return { people: people.slice(0, 50), ...(days ? { days } : {}), stuckOnly: query.stuck === '1' };
}

/** The hash path for a filter (the inverse of `parseSprintFilter`). */
export function sprintHash(filter: SprintFilter): string {
	const q = new URLSearchParams();
	if (filter.people.length > 0) q.set('person', filter.people.join(','));
	if (filter.days) q.set('days', String(filter.days));
	if (filter.stuckOnly) q.set('stuck', '1');
	const qs = q.toString().replace(/%2C/g, ',');
	return qs ? `/sprint?${qs}` : '/sprint';
}

/** The API query string for a filter (`person` repeated, as the server reads it). Stuck-only is a page filter. */
export function sprintApiQuery(filter: SprintFilter): string {
	const q = new URLSearchParams();
	for (const p of filter.people) q.append('person', p);
	if (filter.days) q.set('days', String(filter.days));
	const qs = q.toString();
	return qs ? `?${qs}` : '';
}

/**
 * The rows to draw. Stuck-only keeps the stuck items and the rows that have one. Otherwise a row with nothing in
 * it is kept only when the person was asked for by name, so the full view does not fill with empty agents.
 */
export function visibleRows(view: SprintView, filter: SprintFilter): SprintRow[] {
	if (filter.stuckOnly) {
		const out: SprintRow[] = [];
		for (const r of view.rows) {
			if (r.counts.stuck === 0) continue;
			out.push({ ...r, active: r.active.filter((i) => i.stuck), waiting: r.waiting.filter((i) => i.stuck), done: [] });
		}
		return out;
	}
	const named = new Set(filter.people);
	return view.rows.filter((r) => named.has(r.person) || r.counts.active + r.counts.waiting + r.counts.done > 0);
}

/** "3 d", "today", or a dash; a todo whose age runs from creation says "open 3 d". */
export function ageLabel(item: SprintItem): string {
	if (item.ageDays === null || item.ageDays === undefined) return '–';
	const span = item.ageDays === 0 ? 'today' : `${item.ageDays} d`;
	return item.ageFrom === 'created' ? `open ${span}` : span;
}

/** The date part of an ISO time, or ''. */
export function shortDate(iso: string | undefined): string {
	return typeof iso === 'string' && /^\d{4}-\d{2}-\d{2}/.test(iso) ? iso.slice(0, 10) : '';
}
