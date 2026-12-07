// Spec: pollen-bot docs/teamos-inbox-rework-plan-2026-11-25.md, design points 3 (one row per ask), 4 (skip),
// 5 (archive hides no row), 6a (overdue first), 7 (answered card + reply wanted = no row).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { attentionRows, askKey, firstLine, OVERDUE_MS } from './attention.mjs';

const NOW = Date.parse('2026-12-03T12:00:00Z');
const iso = (msAgo) => new Date(NOW - msAgo).toISOString();
const H = 3_600_000;

const card = (askId, q, sinceAgo, extra = {}) => ({ askId, q, text: `question ${q}`, asker: 'cy', subject: 'S', since: iso(sinceAgo), options: [{ label: 'a' }, { label: 'b' }], recommend: 1, ...extra });
const msg = (id, extra = {}) => ({ id, from: 'cy', to: ['van'], subject: `subj ${id}`, body: `\n  Need from you: ${id}\nmore`, sentAt: iso(H), ...extra });

test('point 3: one row per open card question, not per message', () => {
	const rows = attentionRows('van', { waiting: [card('m1', 'q1', H), card('m1', 'q2', H)], now: NOW });
	assert.deepEqual(rows.map((r) => [r.kind, r.askId, r.q]), [['card', 'm1', 'q1'], ['card', 'm1', 'q2']]);
	assert.equal(rows[0].from, 'cy');
	assert.equal(rows[0].messageId, 'm1');
	assert.equal(rows[0].recommend, 1);
});

test('point 3: expectsReply to the member in To is a reply row with the first body line as text', () => {
	const rows = attentionRows('van', { messages: [msg('m2', { expectsReply: true })], now: NOW });
	assert.equal(rows.length, 1);
	assert.equal(rows[0].kind, 'reply');
	assert.equal(rows[0].q, null);
	assert.equal(rows[0].text, 'Need from you: m2');
});

test('point 3: expectsReply with the member only in Cc is no row', () => {
	const rows = attentionRows('van', { messages: [msg('m3', { to: ['devon'], cc: ['van'], expectsReply: true })], now: NOW });
	assert.deepEqual(rows, []);
});

test('point 3: a tag of the member is a mention row, in To or Cc', () => {
	const rows = attentionRows('van', { messages: [msg('m4', { to: ['devon'], mentions: ['van'] })], now: NOW });
	assert.deepEqual(rows.map((r) => r.kind), ['mention']);
});

test('point 3: a message both expectsReply and tagging is one row (reply)', () => {
	const rows = attentionRows('van', { messages: [msg('m5', { expectsReply: true, mentions: ['van'] })], now: NOW });
	assert.deepEqual(rows.map((r) => r.kind), ['reply']);
});

test('point 3: a reply by the member in the thread closes reply and mention rows', () => {
	const messages = [msg('m6', { expectsReply: true }), msg('m7', { mentions: ['van'] })];
	assert.deepEqual(attentionRows('van', { messages, replied: new Set(['m6', 'm7']), now: NOW }), []);
});

test('point 3: own messages, superseded messages and plain FYI mail are no rows', () => {
	const messages = [
		msg('m8', { from: 'van', expectsReply: true }),
		msg('m9', { expectsReply: true, supersededBy: 'm10' }),
		msg('m11', { fyi: true }),
		msg('m12'),
	];
	assert.deepEqual(attentionRows('van', { messages, now: NOW }), []);
});

test('point 7: a message with cards adds no reply or mention row (answered card + reply wanted = nothing)', () => {
	const rows = attentionRows('van', { messages: [msg('m13', { expectsReply: true, mentions: ['van'] })], withCards: new Set(['m13']), now: NOW });
	assert.deepEqual(rows, []);
});

test('point 5: the same message listed twice (inbox and archives) gives one row', () => {
	const m = msg('m14', { expectsReply: true });
	assert.equal(attentionRows('van', { messages: [m, { ...m }], now: NOW }).length, 1);
});

test('point 4: a skipped card question or message is left out, others stay', () => {
	const rows = attentionRows('van', {
		waiting: [card('m15', 'q1', H), card('m15', 'q2', H)],
		messages: [msg('m16', { expectsReply: true }), msg('m17', { expectsReply: true })],
		skipped: new Set([askKey('m15', 'q1'), askKey('m16')]),
		now: NOW,
	});
	assert.deepEqual(rows.map((r) => askKey(r.askId, r.q)), ['m15#q2', 'm17#']);
});

test('point 6a: overdue only after 48 hours, overdue rows first, then oldest first', () => {
	const rows = attentionRows('van', {
		waiting: [card('a', 'q1', 10 * H), card('b', 'q1', OVERDUE_MS + 1)],
		messages: [msg('c', { expectsReply: true, sentAt: iso(OVERDUE_MS) }), msg('d', { expectsReply: true, sentAt: iso(100 * H) }), msg('e', { expectsReply: true, sentAt: iso(20 * H) })],
		now: NOW,
	});
	assert.deepEqual(rows.map((r) => [r.askId, r.overdue]), [['d', true], ['b', true], ['c', false], ['e', false], ['a', false]]);
});

test('point 6a: a missing or bad date is never overdue', () => {
	const rows = attentionRows('van', { messages: [msg('f', { expectsReply: true, sentAt: undefined }), msg('g', { expectsReply: true, sentAt: 'x' })], now: NOW });
	assert.deepEqual(rows.map((r) => r.overdue), [false, false]);
});

test('firstLine: skips blank lines, trims, cuts long lines; empty body falls back to the subject', () => {
	assert.equal(firstLine('\n\n  hello  \nworld'), 'hello');
	assert.equal(firstLine('x'.repeat(300)).length, 200);
	assert.equal(firstLine(undefined), '');
	const rows = attentionRows('van', { messages: [msg('h', { expectsReply: true, body: '' })], now: NOW });
	assert.equal(rows[0].text, 'subj h');
});

test('point 6a: an overdue row sorts above a row with no date (which is never overdue)', () => {
	const rows = attentionRows('van', { messages: [msg('i', { expectsReply: true, sentAt: undefined }), msg('j', { expectsReply: true, sentAt: iso(50 * H) })], now: NOW });
	assert.deepEqual(rows.map((r) => r.askId), ['j', 'i']);
});
