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

// skipAsk (plan point 4): the row leaves the list, the asker gets one FYI, a person's card skip is a dismissal.

test('skipAsk on a card by a person: row gone, card dismissed for everyone, one FYI to the asker', () =>
	withAdapter(async (adapter, dir) => {
		const ask = await cardAsk(adapter, { to: ['van', 'nate'] });
		const res = await adapter.skipAsk('van', ask.id, 'q1');
		assert.equal(res.skipped, true);
		assert.deepEqual(brief(await adapter.attention('van')), ['card:Palette:q2']);
		assert.deepEqual(brief(await adapter.attention('nate')), ['card:Palette:q2'], 'dismissed clears q1 for nate too');
		const fyi = await adapter._readRawMessage(res.messageId);
		assert.deepEqual(fyi.to, ['ivy']);
		assert.equal(fyi.from, 'van');
		assert.equal(fyi.replyTo, ask.id);
		assert.equal(fyi.fyi, true);
		assert.match(fyi.body, /van passed on this[^\n]*\n\n> [^\n]*Meadow or Sky\?/);
		assert.deepEqual(fyi.answers, [{ ask: ask.id, q: 'q1', dismissed: true }]);
		assert.ok(`${ask.id}#q1` in readInboxState(inboxStatePath(dir, 'van')).skipped);
	}));

test('skipAsk on a card by an agent: no dismissal, the skip is its own', () =>
	withAdapter(async (adapter) => {
		const ask = await adapter.sendMessage({
			from: 'van',
			to: ['cy', 'ivy'],
			subject: 'Which host?',
			body: '1. Which host?',
			questions: [{ text: 'Which host?', options: ['A', 'B'], recommend: 1 }],
		});
		const res = await adapter.skipAsk('cy', ask.id, 'q1');
		assert.equal(res.skipped, true);
		assert.deepEqual(brief(await adapter.attention('cy')), []);
		assert.deepEqual(brief(await adapter.attention('ivy')), ['card:Which host?:q1'], 'still open for ivy');
	}));

test('an agent\'s skipped card leaves its question list and Needs you, not the others\'; a partly skipped message stays', () =>
	withAdapter(async (adapter) => {
		const one = await adapter.sendMessage({
			from: 'van',
			to: ['cy', 'ivy'],
			subject: 'Which host?',
			body: '1. Which host?',
			questions: [{ text: 'Which host?', options: ['A', 'B'], recommend: 1 }],
		});
		await tick();
		const two = await adapter.sendMessage({
			from: 'van',
			to: ['cy'],
			subject: 'Two',
			body: '1. First?\n2. Second?',
			questions: [
				{ text: 'First?', options: ['A', 'B'], recommend: 1 },
				{ text: 'Second?', options: ['A', 'B'], recommend: 1 },
			],
		});
		await adapter.skipAsk('cy', one.id, 'q1');
		await adapter.skipAsk('cy', two.id, 'q1');
		const mine = (await adapter.listQuestions('cy')).waitingOnMe.map((w) => `${w.askId === one.id ? 'one' : 'two'}:${w.q}`);
		assert.deepEqual(mine, ['two:q2']);
		assert.equal((await adapter.listQuestions('ivy')).waitingOnMe.length, 1, 'still open for ivy');
		const needs = (await adapter.inboxSections('cy')).needs;
		assert.ok(!(one.id in needs), 'fully skipped card leaves Needs you');
		assert.ok(two.id in needs, 'a message with an unskipped question stays');
		assert.ok(one.id in (await adapter.inboxSections('ivy')).needs);
	}));

test('skipAsk on a reply-wanted message and on a tag: key without a question id, no answers', () =>
	withAdapter(async (adapter, dir) => {
		const reply = await send(adapter, { subject: 'Reply please', body: 'Can you look?', expectsReply: true });
		await tick();
		const tag = await send(adapter, { to: ['cy'], subject: 'Tagged', body: 'see @van here' });
		const a = await adapter.skipAsk('van', reply.id);
		const b = await adapter.skipAsk('van', tag.id, null);
		assert.deepEqual(brief(await adapter.attention('van')), []);
		const state = readInboxState(inboxStatePath(dir, 'van')).skipped;
		assert.deepEqual(Object.keys(state).sort(), [`${reply.id}#`, `${tag.id}#`].sort());
		for (const r of [a, b]) {
			const fyi = await adapter._readRawMessage(r.messageId);
			assert.equal(fyi.answers, undefined);
			assert.deepEqual(fyi.to, ['ivy']);
		}
	}));

test('skipAsk twice changes nothing and sends nothing the second time', () =>
	withAdapter(async (adapter) => {
		const reply = await send(adapter, { subject: 'Reply please', expectsReply: true });
		await adapter.skipAsk('van', reply.id);
		const again = await adapter.skipAsk('van', reply.id);
		assert.deepEqual(again, { skipped: false });
		const ivyInbox = await adapter.listInbox('ivy');
		assert.equal(ivyInbox.length, 1, 'one FYI only');
	}));

test('skipAsk refuses an ask that is not on the member\'s list (404) and writes nothing', () =>
	withAdapter(async (adapter, dir) => {
		const info = await send(adapter, { subject: 'Info', fyi: true });
		const ask = await cardAsk(adapter);
		await assert.rejects(adapter.skipAsk('van', info.id), (e) => e.status === 404);
		await assert.rejects(adapter.skipAsk('van', ask.id, 'q9'), (e) => e.status === 404);
		await assert.rejects(adapter.skipAsk('nate', ask.id, 'q1'), (e) => e.status === 404, 'nate is not asked');
		assert.deepEqual(readInboxState(inboxStatePath(dir, 'van')).skipped, {});
		assert.deepEqual(await adapter.listInbox('ivy'), []);
	}));

test('skipAsk works when the ask\'s first line tags someone else: the text is quoted, so the FYI tags nobody', () =>
	withAdapter(async (adapter) => {
		const ask = await send(adapter, { to: ['van', 'nate'], subject: 'Both', body: '@van @nate please check', expectsReply: true });
		const out = await adapter.skipAsk('nate', ask.id);
		const fyi = await adapter._readRawMessage(out.messageId);
		assert.equal(fyi.fyi, true);
		assert.equal(fyi.mentions, undefined);
		assert.match(fyi.body, /^> @van @nate please check$/m);
		assert.deepEqual(brief(await adapter.attention('nate')), []);
	}));

// Review findings 2 and 3 (2026-12-03): a skip is not a reply. It must not close the asks above it in the thread,
// and it must not resolve an `ask: decide` message for the others asked.

test('skipAsk of a reply in a chain leaves the earlier ask above it open', () =>
	withAdapter(async (adapter) => {
		const first = await send(adapter, { subject: 'First', body: 'Can you look?', expectsReply: true });
		await tick();
		const second = await adapter.sendMessage({ from: 'cy', to: ['van'], replyTo: first.id, body: 'And this part?', expectsReply: true });
		await tick();
		await adapter.skipAsk('van', second.id);
		const rows = await adapter.attention('van');
		assert.deepEqual(rows.map((r) => r.askId), [first.id], 'the earlier ask stays; only the skipped one leaves');
		const skipMsg = (await adapter.listInbox('cy'))[0];
		assert.equal((await adapter._readRawMessage(skipMsg.id)).skipOf, second.id, 'the skip reply carries skipOf');
	}));

test('skipAsk of a reply-wanted message by one person does not resolve it for the others asked', () =>
	withAdapter(async (adapter) => {
		const ask = await send(adapter, { to: ['van', 'nate'], subject: 'Both', body: 'Who can look?', ask: 'decide', expectsReply: true });
		assert.equal((await adapter._readRawMessage(ask.id)).ask, 'decide', 'fixture: an explicit decide');
		await adapter.skipAsk('van', ask.id);
		const raw = await adapter._readRawMessage(ask.id);
		assert.equal(raw.resolvedBy, undefined, 'a skip is not an answer');
		assert.deepEqual(brief(await adapter.attention('nate')), ['reply:Both:'], 'still open for nate');
		assert.ok((await adapter.listInbox('nate')).some((m) => m.id === ask.id), 'still in nate\'s inbox');
	}));

test('a skipOf field cannot be set by a caller of sendMessage', () =>
	withAdapter(async (adapter) => {
		const first = await send(adapter, { subject: 'First', expectsReply: true });
		const out = await adapter.sendMessage({ from: 'van', to: ['ivy'], replyTo: first.id, body: 'done', skipOf: first.id });
		assert.equal((await adapter._readRawMessage(out.id)).skipOf, undefined);
		assert.deepEqual(await adapter.attention('van'), [], 'a plain reply still counts as a reply');
	}));

test('inboxSections: a skipped reply-wanted message or tag leaves Needs you, the ask above it stays', () =>
	withAdapter(async (adapter) => {
		const first = await send(adapter, { subject: 'First', expectsReply: true });
		await tick();
		const second = await adapter.sendMessage({ from: 'cy', to: ['van'], replyTo: first.id, body: 'And this?', expectsReply: true });
		await tick();
		const tag = await send(adapter, { to: ['cy'], subject: 'Tagged', body: 'see @van here' });
		await adapter.skipAsk('van', second.id);
		await adapter.skipAsk('van', tag.id);
		const { needs } = await adapter.inboxSections('van');
		assert.deepEqual(Object.keys(needs), [first.id]);
	}));

// CodeRabbit review of PR #29 (2026-12-04).

test('a card-less expectsReply ask clears per person: one recipient\'s reply does not close it for another', () =>
	withAdapter(async (adapter) => {
		const ask = await send(adapter, { to: ['van', 'nate'], subject: 'Reply please', expectsReply: true });
		await tick();
		await adapter.sendMessage({ from: 'nate', to: ['ivy'], replyTo: ask.id, subject: 'Re', body: 'done' });
		assert.equal((await adapter._readRawMessage(ask.id)).resolvedBy, undefined);
		assert.deepEqual(brief(await adapter.attention('nate')), []);
		assert.deepEqual(brief(await adapter.attention('van')), ['reply:Reply please:']);
	}));

test('a closed decide is not listed and cannot be skipped by the recipient who did not reply', () =>
	withAdapter(async (adapter) => {
		const ask = await send(adapter, { to: ['van', 'nate'], subject: 'Decide', ask: 'decide', body: 'Which one?' });
		await tick();
		await adapter.sendMessage({ from: 'nate', to: ['ivy'], replyTo: ask.id, subject: 'Re', body: 'A' });
		assert.deepEqual(brief(await adapter.attention('van')), []);
		await assert.rejects(adapter.skipAsk('van', ask.id), (err) => err.status === 404);
	}));

test('a closed decide still lists a tag of a member who was not asked to reply', () =>
	withAdapter(async (adapter) => {
		const ask = await send(adapter, { to: ['van'], subject: 'Decide', ask: 'decide', body: 'Which one? cc @nate' });
		await tick();
		await adapter.sendMessage({ from: 'van', to: ['ivy'], replyTo: ask.id, subject: 'Re', body: 'A' });
		assert.ok((await adapter._readRawMessage(ask.id)).resolvedBy);
		assert.deepEqual(brief(await adapter.attention('van')), []);
		assert.deepEqual(brief(await adapter.attention('nate')), ['mention:Decide:']);
	}));

test('a closed decide lists a tag of a To recipient as a mention, not a reply', () =>
	withAdapter(async (adapter) => {
		const ask = await send(adapter, { to: ['van', 'nate'], subject: 'Decide', ask: 'decide', body: 'Which one? @van' });
		await tick();
		await adapter.sendMessage({ from: 'nate', to: ['ivy'], replyTo: ask.id, subject: 'Re', body: 'A' });
		assert.ok((await adapter._readRawMessage(ask.id)).resolvedBy);
		assert.deepEqual(brief(await adapter.attention('van')), ['mention:Decide:']);
	}));

test('a card held while the member is away is not in their question list or waiting count until released', () =>
	withAdapter(async (adapter) => {
		await adapter.setAway('van', true);
		const ask = await cardAsk(adapter, { to: ['van', 'nate'] });
		assert.deepEqual((await adapter.listQuestions('van')).waitingOnMe, []);
		assert.equal((await adapter.listQuestions('nate')).waitingOnMe.length, 2);
		const held = await adapter.waitingCounts();
		assert.equal(held.van, undefined);
		assert.equal(held.nate, 2);
		await adapter.setAway('van', false);
		assert.deepEqual((await adapter.listQuestions('van')).waitingOnMe.map((w) => `${w.askId === ask.id}:${w.q}`), ['true:q1', 'true:q2']);
		assert.equal((await adapter.waitingCounts()).van, 2);
	}));

test('a skipped card does not count in waitingCounts for the member who skipped it', () =>
	withAdapter(async (adapter) => {
		const ask = await adapter.sendMessage({
			from: 'van',
			to: ['cy', 'ivy'],
			subject: 'Which host?',
			body: '1. Which host?',
			questions: [{ text: 'Which host?', options: ['A', 'B'], recommend: 1 }],
		});
		await adapter.skipAsk('cy', ask.id, 'q1');
		const counts = await adapter.waitingCounts();
		assert.equal(counts.cy, undefined);
		assert.equal(counts.ivy, 1);
	}));

test('two skips of one ask at the same time send one FYI', () =>
	withAdapter(async (adapter) => {
		const reply = await send(adapter, { subject: 'Reply please', expectsReply: true });
		const [a, b] = await Promise.all([adapter.skipAsk('van', reply.id), adapter.skipAsk('van', reply.id)]);
		assert.deepEqual([a.skipped, b.skipped].sort(), [false, true]);
		const fyis = (await adapter.listInbox('ivy')).filter((m) => m.subject?.startsWith('Re') || m.hasParent);
		assert.equal(fyis.length, 1);
	}));

test('two skips that both found the row still send one FYI: the skip is reserved under the lock before sending', () =>
	withAdapter(async (adapter) => {
		const reply = await send(adapter, { subject: 'Reply please', expectsReply: true });
		const real = adapter.attention.bind(adapter);
		const rows = await real('van');
		let arrived = 0;
		let open;
		const gate = new Promise((r) => (open = r));
		adapter.attention = async () => {
			if (++arrived === 2) open();
			await gate; // both calls hold the row before either reserves
			return rows;
		};
		const [a, b] = await Promise.all([adapter.skipAsk('van', reply.id), adapter.skipAsk('van', reply.id)]);
		assert.deepEqual([a.skipped, b.skipped].sort(), [false, true]);
		assert.equal((await adapter.listInbox('ivy')).filter((m) => m.hasParent).length, 1);
	}));

test('a failed FYI send rolls the skip back, so the ask stays open and can be skipped again', () =>
	withAdapter(async (adapter, dir) => {
		const reply = await send(adapter, { subject: 'Reply please', expectsReply: true });
		const real = adapter.sendMessage.bind(adapter);
		adapter.sendMessage = async () => {
			throw new Error('disk full');
		};
		await assert.rejects(adapter.skipAsk('van', reply.id), /disk full/);
		assert.deepEqual(Object.keys(readInboxState(inboxStatePath(dir, 'van')).skipped), []);
		assert.deepEqual(brief(await adapter.attention('van')), ['reply:Reply please:']);
		adapter.sendMessage = real;
		assert.equal((await adapter.skipAsk('van', reply.id)).skipped, true);
	}));

test('skipAsk quotes every line of a multi-line card question, so a tag on a later line is not re-sent', () =>
	withAdapter(async (adapter) => {
		const ask = await send(adapter, {
			subject: 'Lines',
			body: '1. Meadow or Sky?',
			questions: [{ text: 'Meadow or Sky?\n\nask @nate if unsure', options: ['Meadow', 'Sky'], recommend: 1 }],
		});
		const res = await adapter.skipAsk('van', ask.id, 'q1');
		const fyi = await adapter._readRawMessage(res.messageId);
		assert.match(fyi.body, /\n> Meadow or Sky\?\n> \n> ask @nate if unsure/);
		assert.deepEqual(fyi.mentions ?? [], []);
	}));
