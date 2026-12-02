import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { BoardStore } from './store.mjs';
import { createSprintReader, MAX_DAYS, parseSprintQuery } from './sprint-source.mjs';

// Spec: sprint view plan (pollen-bot docs/teamos-sprint-view-plan-2026-11-30.md), step (b): the API reads the board,
// members.json and the members' todo files, read-only, and is off (null -> 501) when the board section is missing.

const NOW = Date.parse('2026-12-07T15:00:00.000Z');
const daysAgo = (n) => new Date(NOW - n * 86_400_000).toISOString();
const roots = [];
after(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

async function fixture() {
	const root = mkdtempSync(join(tmpdir(), 'sprint-source-'));
	roots.push(root);
	const teamDir = join(root, 'team');
	mkdirSync(join(teamDir, 'members', 'ana'), { recursive: true });
	mkdirSync(join(teamDir, 'members', 'bot'), { recursive: true });
	mkdirSync(join(teamDir, 'members', 'gone'), { recursive: true });
	writeFileSync(join(teamDir, 'members.json'), JSON.stringify({ members: [
		{ name: 'ana', type: 'human', active: true },
		{ name: 'bot', type: 'ai', active: true },
		{ name: 'gone', type: 'human', active: false },
	] }));
	writeFileSync(join(teamDir, 'members', 'bot', 'todo.json'), JSON.stringify({ items: [
		{ id: '2026-12-01T10-00-00.000Z-aaaa', title: 'Build it', priority: 'today' },
		{ id: '2026-12-01T10-00-00.000Z-bbbb', title: 'Wait for it', priority: 'later', status: 'blocked', notes: 'WAKES ON a reply\nmore' },
	] }));
	writeFileSync(join(teamDir, 'members', 'gone', 'todo.json'), JSON.stringify({ items: [{ id: '2026-12-01T10-00-00.000Z-cccc', title: 'Old', priority: 'today' }] }));
	const config = { board: {} };
	const store = new BoardStore({ dir: join(teamDir, 'board'), lockDir: join(teamDir, '.logs', 'board') });
	await store.writeIssue({ fields: { id: 'PSE-1', title: 'Started work', status: 'In Progress', statusType: 'started', assignee: 'ana', updated: daysAgo(1) }, body: '' }, { expect: 'new' });
	await store.writeIssue({ fields: { id: 'PSE-2', title: 'Old work', status: 'In Progress', statusType: 'started', assignee: 'ana', updated: daysAgo(10) }, body: '' }, { expect: 'new' });
	await store.writeIssue({ fields: { id: 'PSE-3', title: 'Finished long ago', status: 'Done', statusType: 'completed', assignee: 'ana', completed: daysAgo(30) }, body: '' }, { expect: 'new' });
	return { root, teamDir, config };
}

const params = (text) => new URLSearchParams(text);

test('off when the board section is missing: null, so the API answers 501', async () => {
	const { root, teamDir } = await fixture();
	assert.equal(createSprintReader({ config: {}, repoRoot: root, teamDir }), null);
	assert.equal(createSprintReader({ config: { board: { enabled: false } }, repoRoot: root, teamDir }), null);
});

test('reads issues, active members and their todo files; inactive members and their todos stay out', async () => {
	const { root, teamDir, config } = await fixture();
	const reader = createSprintReader({ config, repoRoot: root, teamDir, now: () => NOW });
	const view = await reader.read(params(''));
	assert.deepEqual(view.rows.map((r) => r.person), ['ana', 'bot']);
	const [ana, bot] = view.rows;
	assert.deepEqual(ana.active.map((i) => i.id).sort(), ['PSE-1', 'PSE-2']);
	assert.equal(ana.active.find((i) => i.id === 'PSE-2').stuck, true);
	assert.ok(!ana.active.find((i) => i.id === 'PSE-1').stuck);
	assert.equal(ana.counts.active, 2);
	assert.equal(ana.counts.stuck, 1, 'PSE-2 unchanged 10 days');
	assert.equal(ana.counts.done, 0, 'PSE-3 finished outside the 14-day window');
	assert.equal(bot.counts.active, 1);
	assert.equal(bot.counts.waiting, 1);
	assert.equal(bot.keepsTodos, true);
	assert.equal(ana.keepsTodos, false, 'no todo file for ana');
	assert.equal(view.generatedAt, new Date(NOW).toISOString());
});

test('days widens the done window; person filters rows', async () => {
	const { root, teamDir, config } = await fixture();
	const reader = createSprintReader({ config, repoRoot: root, teamDir, now: () => NOW });
	const wide = await reader.read(params('days=31'));
	assert.equal(wide.days, 31);
	assert.equal(wide.rows.find((r) => r.person === 'ana').counts.done, 1);
	const one = await reader.read(params('person=bot'));
	assert.deepEqual(one.rows.map((r) => r.person), ['bot']);
	const two = await reader.read(params('person=bot,ana&person=ana'));
	assert.deepEqual(two.rows.map((r) => r.person), ['ana', 'bot']);
});

test('never writes a todo file: todo files keep their bytes and mtime', async () => {
	const { root, teamDir, config } = await fixture();
	const file = join(teamDir, 'members', 'bot', 'todo.json');
	const before = { text: readFileSync(file, 'utf-8'), m: statSync(file).mtimeMs };
	await createSprintReader({ config, repoRoot: root, teamDir, now: () => NOW }).read(params(''));
	assert.equal(readFileSync(file, 'utf-8'), before.text);
	assert.equal(statSync(file).mtimeMs, before.m);
});

test('a damaged todo file hides that member\'s todos, not the page', async () => {
	const { root, teamDir, config } = await fixture();
	writeFileSync(join(teamDir, 'members', 'bot', 'todo.json'), '{ not json');
	const view = await createSprintReader({ config, repoRoot: root, teamDir, now: () => NOW }).read(params(''));
	const bot = view.rows.find((r) => r.person === 'bot');
	assert.equal(bot.counts.active, 0);
	assert.equal(bot.keepsTodos, false);
});

test('a damaged members.json shows the issues without member rows; no error, no file text', async () => {
	const { root, teamDir, config } = await fixture();
	writeFileSync(join(teamDir, 'members.json'), '{ "members": [ jo@example.org ');
	const view = await createSprintReader({ config, repoRoot: root, teamDir, now: () => NOW }).read(params(''));
	assert.equal(view.rows.find((r) => r.person === 'bot'), undefined, 'no members, so no todo rows');
	assert.equal(view.rows.find((r) => r.person === 'ana').counts.active, 2);
});

test('query: bad person names and days answer 400; good ones parse', () => {
	const bad = (q) => assert.throws(() => parseSprintQuery(params(q)), (e) => e.status === 400, q);
	for (const q of ['person=../x', 'person=a%2Fb', 'person=%20-x', 'days=0', `days=${MAX_DAYS + 1}`, 'days=1.5', 'days=abc', 'days=', 'days=-3']) bad(q);
	bad(`person=${Array.from({ length: 51 }, (_, i) => `p${i}`).join(',')}`);
	assert.deepEqual(parseSprintQuery(params(`person=${Array(51).fill('ana').join(',')}`)), { people: ['ana'], days: undefined }, 'repeats count once toward the cap');
	assert.deepEqual(parseSprintQuery(params('')), { people: [], days: undefined });
	assert.deepEqual(parseSprintQuery(params('person=:unassigned,unassigned')), { people: [':unassigned', 'unassigned'], days: undefined }, 'the unassigned key and a name spelled the same are two people');
	assert.deepEqual(parseSprintQuery(params('person=%3Aunassigned')).people, [':unassigned'], 'as the page sends it');
	assert.throws(() => parseSprintQuery(params('person=:other')), (e) => e.status === 400, 'only the one colon key passes');
	assert.deepEqual(parseSprintQuery(params('person=linear:jo,ana,&days=90')), { people: ['linear:jo', 'ana'], days: 90 });
	assert.deepEqual(parseSprintQuery(params('days=7&days=21')), { people: [], days: 21 });
	// board names keep letters of any script and the importer's `#n` suffix
	assert.deepEqual(parseSprintQuery(params('person=linear:Jos%C3%A9%232,linear:Jo%232')), { people: ['linear:José#2', 'linear:Jo#2'], days: undefined });
	for (const q of ['person=%23x', 'person=a%20b', 'person=a%3Cb']) bad(q);
	assert.deepEqual(parseSprintQuery(undefined), { people: [], days: undefined });
});
