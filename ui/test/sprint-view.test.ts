import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
	ageLabel,
	parseSprintFilter,
	personLabel,
	shortDate,
	UNASSIGNED,
	sprintApiQuery,
	sprintHash,
	visibleRows,
	type SprintItem,
	type SprintRow,
	type SprintView,
} from '../src/lib/sprint.js';

const item = (id: string, extra: Partial<SprintItem> = {}): SprintItem => ({ kind: 'todo', id, title: id, ageDays: 1, ...extra });

function row(person: string, parts: Partial<Pick<SprintRow, 'active' | 'waiting' | 'done'>> = {}): SprintRow {
	const active = parts.active ?? [];
	const waiting = parts.waiting ?? [];
	const done = parts.done ?? [];
	const stuck = [...active, ...waiting].filter((i) => i.stuck).length;
	return {
		person,
		member: true,
		type: 'human',
		keepsTodos: true,
		active,
		waiting,
		done,
		counts: { active: active.length, waiting: waiting.length, done: done.length, stuck },
	};
}

const view = (rows: SprintRow[]): SprintView => ({
	generatedAt: '2026-12-07T08:00:00.000Z',
	days: 14,
	stuckDays: 7,
	blockedDays: 14,
	rows,
	totals: { active: 0, waiting: 0, done: 0, stuck: 0 },
});

describe('sprint view page helpers', () => {
	it('reads the filter from the link: comma-separated people, days, stuck only', () => {
		assert.deepEqual(parseSprintFilter({ person: 'van, devon,van', days: '28', stuck: '1' }), {
			people: ['van', 'devon'],
			days: 28,
			stuckOnly: true,
		});
		assert.deepEqual(parseSprintFilter({}), { people: [], stuckOnly: false });
	});

	it('drops what the server would refuse, so a hand-edited link never shows an error', () => {
		const f = parseSprintFilter({ person: 'ok,<b>,-x,user:abc', days: '0', stuck: 'yes' });
		assert.deepEqual(f, { people: ['ok', 'user:abc'], stuckOnly: false });
		assert.deepEqual(parseSprintFilter({ person: ':unassigned,unassigned,:x' }).people, [UNASSIGNED, 'unassigned'], 'the unassigned key passes; other colon names do not');
		assert.equal(personLabel(UNASSIGNED), 'unassigned');
		const back = parseSprintFilter(Object.fromEntries(new URLSearchParams(sprintHash({ people: [UNASSIGNED, 'unassigned'], stuckOnly: false }).split('?')[1])));
		assert.deepEqual(back.people, [UNASSIGNED, 'unassigned'], 'the bucket key survives the link');
		assert.equal(sprintApiQuery({ people: [UNASSIGNED], stuckOnly: false }), '?person=%3Aunassigned');
		assert.equal(personLabel('unassigned'), 'unassigned');
		assert.equal(personLabel('linear:Pat'), 'linear:Pat');
		assert.equal(parseSprintFilter({ days: '91' }).days, undefined);
		assert.equal(parseSprintFilter({ days: '90' }).days, 90);
		assert.equal(parseSprintFilter({ days: '1' }).days, 1);
		assert.equal(parseSprintFilter({ days: '7.5' }).days, undefined);
		assert.equal(parseSprintFilter({ days: '030' }).days, 30, 'the server accepts up to three digits too');
		assert.equal(parseSprintFilter({ days: '0090' }).days, undefined);
		const many = Array.from({ length: 60 }, (_, i) => `p${i}`).join(',');
		assert.equal(parseSprintFilter({ person: many }).people.length, 50);
		const long = `a${'b'.repeat(63)}`;
		assert.deepEqual(parseSprintFilter({ person: `${long},${long}c` }).people, [long], 'names up to 64 characters, as the server');
	});

	it('the page link and the filter round-trip; an empty filter is the bare page', () => {
		const f = { people: ['van', 'user:abc'], days: 7, stuckOnly: true };
		const hash = sprintHash(f);
		assert.equal(hash, '/sprint?person=van,user%3Aabc&days=7&stuck=1');
		const qs = hash.split('?')[1];
		assert.deepEqual(parseSprintFilter(Object.fromEntries(new URLSearchParams(qs))), f);
		assert.equal(sprintHash({ people: [], stuckOnly: false }), '/sprint');
		// a board name with the importer's `#n` and a non-ASCII letter survives the link
		const g = { people: ['linear:José#2'], stuckOnly: false };
		const back = parseSprintFilter(Object.fromEntries(new URLSearchParams(sprintHash(g).split('?')[1])));
		assert.deepEqual(back, g);
		assert.equal(sprintApiQuery(g), '?person=linear%3AJos%C3%A9%232');
	});

	it('the API query repeats person and leaves stuck-only to the page', () => {
		assert.equal(sprintApiQuery({ people: ['a', 'b'], days: 14, stuckOnly: true }), '?person=a&person=b&days=14');
		assert.equal(sprintApiQuery({ people: [], stuckOnly: true }), '');
	});

	it('the full view hides empty rows unless the person was asked for by name', () => {
		const v = view([row('van', { active: [item('t1')] }), row('idle'), row('named')]);
		assert.deepEqual(
			visibleRows(v, { people: [], stuckOnly: false }).map((r) => r.person),
			['van'],
		);
		assert.deepEqual(
			visibleRows(v, { people: ['named'], stuckOnly: false }).map((r) => r.person),
			['van', 'named'],
		);
		const doneOnly = view([row('d', { done: [item('x')] }), row('w', { waiting: [item('y')] })]);
		assert.deepEqual(
			visibleRows(doneOnly, { people: [], stuckOnly: false }).map((r) => r.person),
			['d', 'w'],
		);
	});

	it('stuck only keeps the stuck items and the rows that have one, and drops done', () => {
		const v = view([
			row('a', { active: [item('s1', { stuck: true }), item('ok')], waiting: [item('s2', { stuck: true }), item('w')], done: [item('d')] }),
			row('b', { active: [item('ok2')] }),
		]);
		const out = visibleRows(v, { people: [], stuckOnly: true });
		assert.equal(out.length, 1);
		assert.deepEqual(out[0].active.map((i) => i.id), ['s1']);
		assert.deepEqual(out[0].waiting.map((i) => i.id), ['s2']);
		assert.deepEqual(out[0].done, []);
		assert.equal(v.rows[0].active.length, 2, 'the fetched view is not changed');
	});

	it('ages: days, today, a dash when unknown, "open" when counted from creation', () => {
		assert.equal(ageLabel(item('a', { ageDays: 3, ageFrom: 'updated' })), '3 d');
		assert.equal(ageLabel(item('a', { ageDays: 0 })), 'today');
		assert.equal(ageLabel(item('a', { ageDays: null })), '–');
		assert.equal(ageLabel(item('a', { ageDays: 12, ageFrom: 'created' })), 'open 12 d');
		assert.equal(shortDate('2026-11-30T21:48:00.000Z'), '2026-11-30');
		assert.equal(shortDate(undefined), '');
		assert.equal(shortDate('soon'), '');
		assert.equal(shortDate('x2026-11-30'), '', 'the date must start the text');
	});
});
