import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { FileMessagingAdapter } from './file.mjs';
import { inboxStatePath, readInboxState, updateInboxState } from './inbox-state.mjs';

// The away switch (PollenSense, plan point 6b; Van inma q4 = the server holds): asks to a person who is away are kept
// out of their inbox and delivered with one summary when the switch goes off.

const MEMBERS = [
	{ name: 'ivy', type: 'ai' },
	{ name: 'cy', type: 'ai' },
	{ name: 'van', type: 'human' },
	{ name: 'nate', type: 'human' },
];

async function withAdapter(fn) {
	const dir = await mkdtemp(join(tmpdir(), 'teamos-away-'));
	try {
		await writeFile(join(dir, 'members.json'), JSON.stringify({ members: MEMBERS }), 'utf-8');
		await fn(new FileMessagingAdapter(dir), dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

const tick = () => new Promise((r) => setTimeout(r, 3));
const send = (adapter, extra) => adapter.sendMessage({ from: 'ivy', to: ['van'], subject: 'S', body: 'b', ...extra });
const card = (adapter, extra = {}) =>
	send(adapter, { subject: 'Palette', body: '1. Meadow or Sky?', questions: [{ text: 'Meadow or Sky?', options: ['Meadow', 'Sky'], recommend: 1 }], ...extra });
const inboxIds = async (adapter, member) => (await adapter.listInbox(member)).map((m) => m.id);
const state = (dir, member) => readInboxState(inboxStatePath(dir, member));

test('while away, every kind of ask is held and the send says so; FYI and agent mail are delivered', () =>
	withAdapter(async (adapter, dir) => {
		await adapter.setAway('van', true);
		const c = await card(adapter);
		await tick();
		const want = await send(adapter, { subject: 'Reply please', expectsReply: true });
		await tick();
		const tag = await send(adapter, { to: ['cy'], subject: 'Tagged', body: 'see @van here' });
		await tick();
		const info = await send(adapter, { subject: 'Info', fyi: true });
		await tick();
		const toCy = await adapter.sendMessage({ from: 'ivy', to: ['cy'], subject: 'Agents', body: 'x' });

		for (const m of [c, want, tag]) assert.deepEqual(m.held, ['van'], 'the send result names who it was held for');
		assert.equal(info.held, undefined);
		assert.deepEqual(await inboxIds(adapter, 'van'), [info.id], 'only the FYI reached the inbox');
		assert.deepEqual((await inboxIds(adapter, 'cy')).sort(), [tag.id, toCy.id].sort(), 'cy (To on the tag) still gets it');
		assert.deepEqual(Object.keys(state(dir, 'van').held).sort(), [c.id, want.id, tag.id].sort());
		assert.deepEqual(await adapter.attention('van'), [], 'held asks are not on the attention list');
		assert.equal((await adapter.inboxSections('van')).needsCount, 0, 'nor in Needs you (the card would count anywhere)');
		assert.deepEqual(await adapter.awayState('van'), { away: state(dir, 'van').away, held: 3 });
	}));

test('urgent goes through; a card waiting on someone else is not held for an away Cc', () =>
	withAdapter(async (adapter) => {
		await adapter.setAway('van', true);
		const urgent = await send(adapter, { subject: 'Outage', expectsReply: true, urgent: true });
		const other = await card(adapter, { to: ['nate'], cc: ['van'] });
		assert.equal(urgent.held, undefined);
		assert.equal((await adapter.readMessage(urgent.id)).urgent, true, 'the mark reads back from the file');
		assert.equal(other.held, undefined);
		assert.deepEqual((await inboxIds(adapter, 'van')).sort(), [urgent.id, other.id].sort());
		assert.equal((await adapter.attention('van')).length, 1, 'the urgent ask is on the list');
		await assert.rejects(send(adapter, { expectsReply: true, urgent: 'yes' }), /urgent must be true or false/);
	}));

test('turning the switch off delivers everything held at once, with one summary, and ages start at delivery', () =>
	withAdapter(async (adapterArg, dir) => {
		let adapter = adapterArg;
		await adapter.setAway('van', true);
		const c = await card(adapter);
		await tick();
		const want = await send(adapter, { subject: 'Reply please', expectsReply: true });
		// Make the held asks look old: sent five days ago (rewrite sentAt; a fresh adapter reads the files again).
		const longAgo = '2026-11-28T00:00:00.000Z';
		for (const id of [c.id, want.id]) {
			const path = join(dir, 'messages', `${id}.md`);
			await writeFile(path, (await readFile(path, 'utf-8')).replace(/^sentAt: .*$/m, `sentAt: ${longAgo}`), 'utf-8');
		}
		adapter = new FileMessagingAdapter(dir);
		const stale = await adapter.attention('van'); // not yet released: nothing (held)
		assert.deepEqual(stale, []);
		const before = Date.now();
		const out = await adapter.setAway('van', false);
		assert.equal(out.away, null);
		assert.deepEqual(out.released.sort(), [c.id, want.id].sort());
		const inbox = await adapter.listInbox('van');
		assert.deepEqual(inbox.map((m) => m.id).filter((id) => id !== out.summaryId).sort(), [c.id, want.id].sort());
		const summary = inbox.find((m) => m.id === out.summaryId);
		assert.equal(summary.subject, 'Held while you were away: 2 asks');
		assert.equal(summary.fyi, true);
		const s = state(dir, 'van');
		assert.equal(s.away, null);
		assert.deepEqual(s.held, {});
		assert.ok(Date.parse(s.released[c.id]) >= before - 5, 'release time recorded');

		const rows = await adapter.attention('van', { now: Date.now() + 47 * 3_600_000 });
		assert.equal(rows.length, 2);
		assert.ok(rows.every((r) => r.overdue === false), 'not overdue 47 h after delivery, however old the message');
		const later = await adapter.attention('van', { now: Date.now() + 49 * 3_600_000 });
		assert.ok(later.every((r) => r.overdue === true));

		const again = await adapter.setAway('van', false);
		assert.deepEqual(again, { away: null, released: [] }, 'off twice: nothing more, no second summary');
		assert.equal((await adapter.listInbox('van')).length, 3);
	}));

test('on twice keeps the first since; a superseded held ask is replaced, not delivered twice; agents have no switch', () =>
	withAdapter(async (adapter, dir) => {
		const first = await adapter.setAway('van', true);
		await tick();
		const second = await adapter.setAway('van', true);
		assert.equal(second.away.since, first.away.since);

		const old = await send(adapter, { subject: 'Reply please', expectsReply: true });
		await tick();
		const neu = await adapter.supersedeMessage({ from: 'ivy', supersedes: [old.id], to: ['van'], subject: 'Reply please v2', body: 'b2', expectsReply: true });
		assert.deepEqual(neu.held, ['van']);
		assert.deepEqual(Object.keys(state(dir, 'van').held), [neu.id], 'the predecessor left the held list');

		const out = await adapter.setAway('van', false);
		assert.deepEqual(out.released, [neu.id]);
		assert.equal((await adapter.listInbox('van')).filter((m) => m.id !== out.summaryId).length, 1);
		await assert.rejects(adapter.setAway('cy', true), /not a human member/);
		await assert.rejects(adapter.setAway('nobody', true));
	}));

test('the state file keeps other keys; a file without away keys reads as not away', () =>
	withAdapter(async (adapter, dir) => {
		assert.deepEqual(await adapter.awayState('van'), { away: null, held: 0 });
		await mkdir(join(dir, 'members', 'van'), { recursive: true });
		await writeFile(inboxStatePath(dir, 'van'), JSON.stringify({ pinned: {}, extra: 1, away: 'garbage' }), 'utf-8');
		assert.equal(state(dir, 'van').away, null, 'a malformed away reads as off');
		const m = await send(adapter, { expectsReply: true });
		assert.equal(m.held, undefined);
		await adapter.setAway('van', true);
		const raw = JSON.parse(await readFile(inboxStatePath(dir, 'van'), 'utf-8'));
		assert.equal(raw.extra, 1, 'unknown keys survive');
		assert.equal(typeof raw.away.since, 'string');
	}));

test('a held subject that tags someone does not break the release summary (lines are quoted)', () =>
	withAdapter(async (adapter) => {
		await adapter.setAway('van', true);
		const held = await send(adapter, { to: ['van', 'nate'], subject: 'ping @nate about x', expectsReply: true });
		const out = await adapter.setAway('van', false);
		assert.deepEqual(out.released, [held.id]);
		const summary = await adapter._readRawMessage(out.summaryId);
		assert.equal(summary.mentions, undefined);
		assert.match(summary.body, /^> - ivy: ping @nate about x \(held /m);
	}));

// Review finding 5 (crash-safe release): each id leaves `held` only after it is in the inbox, so a crash or a failed
// read part-way keeps the rest held, and the release command run again delivers them.

test('release: an unreadable held message stays held and a rerun delivers it; a deleted one is dropped', () =>
	withAdapter(async (adapter, dir) => {
		await adapter.setAway('van', true);
		const a = await card(adapter, { subject: 'A' });
		await tick();
		const b = await card(adapter, { subject: 'B' });
		await tick();
		const gone = await card(adapter, { subject: 'Gone' });
		const path = adapter._messagePath(b.id);
		const saved = await readFile(path, 'utf-8');
		await rm(path);
		await mkdir(path); // reading it now fails with EISDIR, not "missing"
		await rm(adapter._messagePath(gone.id));

		const out = await adapter.setAway('van', false);
		assert.deepEqual(out.released, [a.id]);
		assert.deepEqual(out.kept, [b.id], 'the unreadable one is reported as kept');
		assert.equal(state(dir, 'van').away, null, 'the switch is off even so');
		assert.deepEqual(Object.keys(state(dir, 'van').held), [b.id], 'only the unreadable one is still held; the deleted one is dropped');
		assert.ok(!(await inboxIds(adapter, 'van')).includes(b.id));

		await rm(path, { recursive: true });
		await writeFile(path, saved, 'utf-8');
		const again = await adapter.setAway('van', false);
		assert.deepEqual(again.released, [b.id], 'the rerun (release command) delivers it');
		assert.equal(again.kept, undefined);
		assert.deepEqual(state(dir, 'van').held, {});
		assert.ok((await inboxIds(adapter, 'van')).includes(b.id));
	}));

test('release: a failure part-way leaves every undelivered id held; delivered ones are not held twice', () =>
	withAdapter(async (adapter, dir) => {
		await adapter.setAway('van', true);
		const ids = [];
		for (const s of ['One', 'Two', 'Three']) {
			ids.push((await card(adapter, { subject: s })).id);
			await tick();
		}
		const append = adapter._appendToMailbox.bind(adapter);
		let calls = 0;
		adapter._appendToMailbox = async (member, kind, id) => {
			if (kind === 'inbox' && ++calls === 2) throw new Error('disk full');
			return append(member, kind, id);
		};
		await assert.rejects(adapter.setAway('van', false), /disk full/);
		const mid = state(dir, 'van');
		assert.deepEqual(Object.keys(mid.held).sort(), ids.slice(1).sort(), 'the first is delivered and no longer held; the rest are still held');
		assert.deepEqual(Object.keys(mid.released), [ids[0]]);
		assert.deepEqual(await inboxIds(adapter, 'van'), [ids[0]]);

		adapter._appendToMailbox = append;
		const again = await adapter.setAway('van', false);
		assert.deepEqual(again.released, ids.slice(1));
		assert.deepEqual(state(dir, 'van').held, {});
		assert.deepEqual((await inboxIds(adapter, 'van')).filter((id) => id === ids[0]).length, 1);
	}));

test('release: two releases at once deliver each held ask once and list it in exactly one summary', () =>
	withAdapter(async (adapter, dir) => {
		await adapter.setAway('van', true);
		const a = await card(adapter);
		await tick();
		const b = await send(adapter, { subject: 'Reply please', expectsReply: true });
		const [r1, r2] = await Promise.all([adapter.setAway('van', false), adapter.setAway('van', false)]);
		const all = [...r1.released, ...r2.released].sort();
		assert.deepEqual(all, [a.id, b.id].sort(), 'each id reported by exactly one release');
		const inbox = await adapter.listInbox('van');
		assert.equal(inbox.filter((m) => m.id === a.id).length, 1);
		assert.equal(inbox.filter((m) => m.id === b.id).length, 1);
		const summaries = inbox.filter((m) => /^Held while you were away/.test(m.subject));
		const listed = summaries.reduce((n, m) => n + Number(m.subject.match(/: (\d+) ask/)[1]), 0);
		assert.equal(listed, 2, 'the summaries together list the two asks once');
		assert.deepEqual(state(dir, 'van').held, {});
	}));
