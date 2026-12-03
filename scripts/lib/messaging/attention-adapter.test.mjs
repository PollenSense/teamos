import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { FileMessagingAdapter } from './file.mjs';
import { inboxStatePath, readInboxState, updateInboxState } from './inbox-state.mjs';

// The file adapter's `attention(member)` (PollenSense): the facts it reads for attention.mjs `attentionRows`.

const MEMBERS = [
	{ name: 'ivy', type: 'ai' },
	{ name: 'cy', type: 'ai' },
	{ name: 'van', type: 'human' },
	{ name: 'nate', type: 'human' },
];

async function withAdapter(fn) {
	const dir = await mkdtemp(join(tmpdir(), 'teamos-attention-'));
	try {
		await writeFile(join(dir, 'members.json'), JSON.stringify({ members: MEMBERS }), 'utf-8');
		await fn(new FileMessagingAdapter(dir), dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

const tick = () => new Promise((r) => setTimeout(r, 3)); // message ids and times need to differ
const send = (adapter, extra) => adapter.sendMessage({ from: 'ivy', to: ['van'], subject: 'S', body: 'b', ...extra });
const cardAsk = (adapter, extra = {}) =>
	send(adapter, {
		subject: 'Palette',
		body: '1. Meadow or Sky?\n2. Ship Friday?',
		questions: [
			{ text: 'Meadow or Sky?', options: ['Meadow', 'Sky'], recommend: 1 },
			{ text: 'Ship Friday?', options: ['Yes', 'No'], recommend: 2 },
		],
		...extra,
	});
const skip = (dir, member, key) =>
	updateInboxState(inboxStatePath(dir, member), (state) => {
		state.skipped[key] = '2026-12-03T00:00:00.000Z';
		return true;
	});
const brief = (rows) => rows.map((r) => `${r.kind}:${r.subject}:${r.q ?? ''}`);

test('one row per open card question, one per reply-wanted message, one per tag', () =>
	withAdapter(async (adapter) => {
		await cardAsk(adapter);
		await tick();
		await send(adapter, { subject: 'Reply please', body: 'Can you look?\nmore', expectsReply: true });
		await tick();
		await send(adapter, { to: ['cy'], subject: 'Tagged', body: 'see @van here' });
		await tick();
		await send(adapter, { subject: 'Info', fyi: true });
		const rows = await adapter.attention('van');
		assert.deepEqual(brief(rows), ['card:Palette:q1', 'card:Palette:q2', 'reply:Reply please:', 'mention:Tagged:']);
		const reply = rows.find((r) => r.kind === 'reply');
		assert.equal(reply.text, 'Can you look?', 'first line of the body');
		assert.equal(reply.from, 'ivy');
		assert.equal(reply.overdue, false);
		assert.deepEqual(rows[0].options.map((o) => o.label ?? o), ['Meadow', 'Sky']);
		assert.deepEqual(brief(await adapter.attention('ivy')), [], 'the sender owes nothing');
		assert.deepEqual(brief(await adapter.attention('nate')), [], 'not on the messages');
	}));

test('archiving does not hide an ask; answering, replying and skipping do', () =>
	withAdapter(async (adapter, dir) => {
		const card = await cardAsk(adapter);
		await tick();
		const want = await send(adapter, { subject: 'Reply please', expectsReply: true });
		await tick();
		const tag = await send(adapter, { to: ['cy'], subject: 'Tagged', body: 'see @van here' });
		for (const m of [card, want, tag]) await adapter.archiveMessage('van', m.id);
		assert.equal((await adapter.attention('van')).length, 4, 'all four asks survive the archive');

		await tick();
		await adapter.sendMessage({ from: 'van', to: ['ivy'], replyTo: card.id, body: 'Meadow', answers: [{ ask: card.id, q: 'q1', option: 1 }] });
		assert.deepEqual(brief(await adapter.attention('van')), ['card:Palette:q2', 'reply:Reply please:', 'mention:Tagged:']);

		await tick();
		await adapter.sendMessage({ from: 'van', to: ['ivy'], replyTo: want.id, body: 'done', fyi: true });
		assert.deepEqual(brief(await adapter.attention('van')), ['card:Palette:q2', 'mention:Tagged:']);

		skip(dir, 'van', `${card.id}#q2`);
		skip(dir, 'van', `${tag.id}#`);
		assert.deepEqual(await adapter.attention('van'), []);
		assert.equal(Object.keys(readInboxState(inboxStatePath(dir, 'van')).pinned).length, 0, 'skips leave pins alone');
	}));

test('a message with cards adds no reply or tag row, even after its cards are answered', () =>
	withAdapter(async (adapter) => {
		const card = await cardAsk(adapter, { expectsReply: true, body: '1. Meadow or Sky?\n2. Ship Friday?\n@van' });
		assert.deepEqual(brief(await adapter.attention('van')), ['card:Palette:q1', 'card:Palette:q2']);
		await tick();
		await adapter.sendMessage({
			from: 'van',
			to: ['ivy'],
			replyTo: card.id,
			body: 'both',
			answers: [
				{ ask: card.id, q: 'q1', option: 1 },
				{ ask: card.id, q: 'q2', option: 2 },
			],
		});
		assert.deepEqual(await adapter.attention('van'), []);
	}));

test('a superseded ask leaves; its replacement counts once', () =>
	withAdapter(async (adapter) => {
		const first = await send(adapter, { subject: 'Old', expectsReply: true });
		await tick();
		await adapter.supersedeMessage({ from: 'ivy', supersedes: [first.id], to: ['van'], subject: 'New', body: 'better', expectsReply: true });
		assert.deepEqual(brief(await adapter.attention('van')), ['reply:New:']);
	}));

test('overdue after 48 hours sorts first; the clock is a parameter', () =>
	withAdapter(async (adapter) => {
		const old = await send(adapter, { subject: 'Old', expectsReply: true });
		await tick();
		await send(adapter, { subject: 'New', expectsReply: true });
		const later = Date.parse(old.sentAt) + 48 * 3_600_000 + 2;
		const rows = await adapter.attention('van', { now: later });
		assert.deepEqual(rows.map((r) => [r.subject, r.overdue]), [
			['Old', true],
			['New', false],
		]);
	}));

test('a member not on the roster is refused; a damaged state file reads as no skips', () =>
	withAdapter(async (adapter, dir) => {
		await assert.rejects(adapter.attention('nobody'), /attention\.member/);
		const m = await send(adapter, { subject: 'Reply please', expectsReply: true });
		await writeFile(inboxStatePath(dir, 'van'), '{"skipped": [1, 2]', 'utf-8');
		assert.equal((await adapter.attention('van')).length, 1, 'truncated file');
		await writeFile(inboxStatePath(dir, 'van'), JSON.stringify({ skipped: { [`${m.id}#`]: 5 } }), 'utf-8');
		assert.equal((await adapter.attention('van')).length, 1, 'a skip without a time string is not a skip');
	}));

test('the state file keeps pins and unknown keys when a skip is written, and writes no skipped key until one exists', () =>
	withAdapter(async (adapter, dir) => {
		const m = await send(adapter, { subject: 'Pin me', fyi: true });
		await adapter.pinMessage('van', m.id);
		const path = inboxStatePath(dir, 'van');
		assert.ok(!('skipped' in JSON.parse(await readFile(path, 'utf-8'))), 'a pin alone does not add the key');
		const raw = JSON.parse(await readFile(path, 'utf-8'));
		await writeFile(path, JSON.stringify({ ...raw, other: 1 }), 'utf-8');
		skip(dir, 'van', 'x#');
		const after = JSON.parse(await readFile(path, 'utf-8'));
		assert.deepEqual(Object.keys(after.pinned), [m.id]);
		assert.equal(after.other, 1);
		assert.deepEqual(Object.keys(after.skipped), ['x#']);
	}));
